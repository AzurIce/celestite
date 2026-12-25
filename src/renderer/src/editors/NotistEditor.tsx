import { indentUnit } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { createEffect, createMemo, onSettled, Show } from "solid-js";
import { sameLspServerConfig } from "@shared/lsp";
import { getLspClient } from "../lsp/client";
import { applyWorkspaceEdit } from "../lsp/workspaceEdit";
import { getNotistClient } from "../notist/client";
import { getDocPath, isDocDirty } from "../store/workspace";
import { transportCapabilities } from "../transport";
import { formatShortcut } from "../workbench/shortcuts";
import type { EditorContext } from "../workbench/types";
import { syntaxLanguage } from "../highlighting/syntax";
import { semanticMode } from "../highlighting/semantic";
import { CodeMirrorSurface } from "./cm/CodeMirrorSurface";
import { createImagePasteExtension } from "./cm/imagePaste";
import type { TextMetrics } from "./cm/extensions";
import {
  createLspExtension,
  gotoLspDefinitionAtOffset,
} from "./cm/lspExtension";
import {
  openEditorLink,
  type EditorLinkClickContext,
} from "./cm/linkNavigation";
import { listEditing } from "./cm/listEditing";
import { createMarkdownCommentSourceExtension } from "./cm/markdownComments";
import { createMermaidPreviewExtension } from "./cm/mermaidPreview";
import { createNotistLivePreviewExtension } from "./cm/notistPreview";
import { markdownEditorTheme } from "./cm/theme";

const baseNotistMermaidExtension = createMermaidPreviewExtension();
const baseNotistCommentSourceExtension = createMarkdownCommentSourceExtension();
const baseNotistListEditingExtension = listEditing();

interface NotistEditorProps {
  ctx: EditorContext;
}

export function NotistEditor(props: NotistEditorProps) {
  const client = getNotistClient();
  const lspClient = getLspClient();
  let lastMetrics: TextMetrics | null = null;

  onSettled(() => {
    return () => {
      props.ctx.setStatusItems([]);
    };
  });

  const loadedDoc = () => {
    const d = props.ctx.doc();
    return d && d.loaded ? d : undefined;
  };

  const docPath = createMemo(() => {
    const d = loadedDoc();
    return d ? getDocPath(d) : "";
  });

  const lspServer = createMemo(
    () => {
      const s = props.ctx.workspace.settings();
      const rootPath = props.ctx.workspace.rootPath();
      const path = docPath();
      return rootPath && path ? lspClient.getServerForPath(path, s) : null;
    },
    { equals: sameLspServerConfig },
  );

  // Memoize LSP extension independently so activating Live Preview once
  // `notist lsp` becomes ready preserves the active LSP ViewPlugin without closing the doc.
  const lspExtensions = createMemo(() => {
    const rootPath = props.ctx.workspace.rootPath();
    const path = docPath();
    const server = lspServer();
    if (!rootPath || !path || !server) return [];
    return [
      createLspExtension({
        rootPath,
        relPath: path,
        server,
        client: lspClient,
        onOpenLocation: (targetRelPath, line, character) => {
          props.ctx.openLocation(targetRelPath, line, character);
        },
        onOpenVirtualLocation: (targetUri, line, character) => {
          props.ctx.openVirtualLocation?.(targetUri, line, character);
        },
        onShowReferences: () => {
          props.ctx.openReferencesView?.();
        },
        onApplyWorkspaceEdit: async (edit, label) => {
          const res = await applyWorkspaceEdit(
            edit,
            props.ctx.workspace.rootPath(),
            props.ctx.workspace,
          );
          if (res.filesChanged > 0) {
            lspClient.flashStatusNotice(
              label
                ? `${label} (${res.filesChanged} file${res.filesChanged > 1 ? "s" : ""})`
                : `Updated ${res.filesChanged} file${res.filesChanged > 1 ? "s" : ""}`,
            );
          }
        },
      }),
    ];
  });

  const hasNotistLivePreview = createMemo(() => client.supportsLivePreview());

  const previewExtensions = createMemo(() => {
    const rootPath = props.ctx.workspace.rootPath();
    const path = docPath();
    if (!rootPath || !path || !hasNotistLivePreview()) {
      return [baseNotistCommentSourceExtension];
    }
    return [
      createNotistLivePreviewExtension({
        rootPath,
        path,
        client,
        onNavigate: (target: string, clickCtx?: EditorLinkClickContext) => {
          const server = lspServer();
          void openEditorLink({
            target,
            docPath: path,
            workspace: props.ctx.workspace,
            openLocation: (relPath, line, character) =>
              props.ctx.openLocation(relPath, line, character),
            currentContent: loadedDoc()?.content,
            tryLspDefinition:
              server && clickCtx?.view && clickCtx.pos != null
                ? () =>
                    gotoLspDefinitionAtOffset({
                      client: lspClient,
                      serverId: server.id,
                      rootPath,
                      relPath: path,
                      doc: clickCtx.view!.state.doc,
                      offset: clickCtx.pos!,
                      view: clickCtx.view,
                      onOpenLocation: (targetRelPath, line, character) => {
                        props.ctx.openLocation(targetRelPath, line, character);
                      },
                      onOpenVirtualLocation: (targetUri, line, character) => {
                        props.ctx.openVirtualLocation?.(
                          targetUri,
                          line,
                          character,
                        );
                      },
                    })
                : undefined,
            onError: (message) => lspClient.flashStatusNotice(message),
          }).catch((err) => {
            console.error("Failed to open link:", target, err);
            lspClient.flashStatusNotice("Failed to open link");
          });
        },
      }),
    ];
  });

  const imagePaste = createImagePasteExtension(
    props.ctx.workspace,
    docPath,
    (message) => lspClient.flashStatusNotice(message),
  );
  const mode = createMemo(
    () => props.ctx.workspace.settings().semanticHighlighting,
  );
  const tabSize = createMemo(() => props.ctx.workspace.settings().tabSize);

  const isReadOnly = createMemo(() =>
    Boolean(
      props.ctx.doc()?.readOnly ||
      props.ctx.doc()?.virtualUri ||
      transportCapabilities().readOnly,
    ),
  );

  const extensions = createMemo(() => {
    const size = tabSize();
    const readOnlyExt = isReadOnly() ? [EditorState.readOnly.of(true)] : [];
    return [
      semanticMode.of(mode()),
      imagePaste,
      ...lspExtensions(),
      ...previewExtensions(),
      ...readOnlyExt,
      syntaxLanguage.of("notist_markdown"),
      baseNotistMermaidExtension,
      baseNotistListEditingExtension,
      EditorView.lineWrapping,
      markdownEditorTheme,
      EditorState.tabSize.of(size),
      indentUnit.of(" ".repeat(size)),
    ];
  });

  const publishStatus = (m: TextMetrics) => {
    const sel = m.selectionChars > 0 ? ` (${m.selectionChars} selected)` : "";
    const livePreview = hasNotistLivePreview();
    props.ctx.setStatusItems([
      {
        id: "engine",
        label: livePreview ? "Notist LSP" : "Notist (no preview)",
        title: livePreview
          ? "Live Preview powered by external notist lsp"
          : "notist lsp does not advertise notist/editorDecor + notist/evalWidgets (switch to Markdown view or update notist CLI)",
      },
      { id: "cursor", label: `Ln ${m.line}, Col ${m.column}${sel}` },
      { id: "counts", label: `${m.totalChars} chars · ${m.totalLines} lines` },
    ]);
  };

  createEffect(
    () => hasNotistLivePreview(),
    () => {
      if (lastMetrics) {
        publishStatus(lastMetrics);
      }
    },
    { defer: true },
  );

  const handleMetrics = (m: TextMetrics) => {
    lastMetrics = m;
    publishStatus(m);
  };

  const targetLocation = () => {
    const d = loadedDoc();
    const pending = props.ctx.pendingLocation();
    if (!d || !pending || pending.docId !== d.id) return null;
    return {
      line: pending.line,
      character: pending.character,
      ...(pending.endLine !== undefined ? { endLine: pending.endLine } : {}),
      ...(pending.endCharacter !== undefined
        ? { endCharacter: pending.endCharacter }
        : {}),
      ...(pending.highlightFlash ? { highlightFlash: true } : {}),
      seq: pending.seq,
    };
  };

  return (
    <Show when={loadedDoc()}>
      {(doc) => (
        <CodeMirrorSurface
          tabId={props.ctx.tabId}
          slidePath={docPath}
          docId={doc().id}
          content={doc().content}
          extensions={extensions()}
          class="cm-surface"
          targetLocation={targetLocation()}
          onLocationConsumed={(seq) => props.ctx.clearPendingLocation(seq)}
          onChange={(event) => {
            props.ctx.workspace.updateContent(event.docId, event.content, {
              sourceTabId: props.ctx.tabId,
              changes: event.changes,
            });
          }}
          onMetrics={handleMetrics}
          subscribeRemoteChanges={props.ctx.workspace.onDocContentChanged}
          isDirty={() => isDocDirty(doc())}
          registerExternalReloadGuard={
            props.ctx.workspace.registerExternalReloadGuard
          }
          onAutomaticReloadBlocked={
            props.ctx.workspace.markExternalReloadConflict
          }
          getViewState={props.ctx.getViewState}
          setViewState={props.ctx.setViewState}
          snapshotMeta={() => ({
            relPath: docPath(),
            virtualUri: doc().virtualUri ?? null,
            language: "notist_markdown",
            dirty: isDocDirty(doc()),
            readOnly: isReadOnly(),
          })}
          onAskBot={props.ctx.askBot}
          askBotShortcut={formatShortcut(
            props.ctx.workspace.settings().shortcuts.askBot,
          )}
        />
      )}
    </Show>
  );
}
