import { indentUnit } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { createMemo, onSettled, Show } from "solid-js";
import { sameLspServerConfig } from "@shared/lsp";
import { getLspClient } from "../lsp/client";
import { applyWorkspaceEdit } from "../lsp/workspaceEdit";
import { getDocPath, isDocDirty } from "../store/workspace";
import { transportCapabilities } from "../transport";
import { formatShortcut } from "../workbench/shortcuts";
import type { EditorContext } from "../workbench/types";
import { semanticMode } from "../highlighting/semantic";
import { CodeMirrorSurface } from "./cm/CodeMirrorSurface";
import {
  createCodeEditorExtensions,
  fileEditorExtensions,
  plainTextLanguageForFile,
  type TextMetrics,
} from "./cm/extensions";
import { createLspExtension } from "./cm/lspExtension";
import { createMinimapExtension } from "./cm/minimap/minimapExtension";
import { codeEditorTheme } from "./cm/theme";

interface PlainTextEditorProps {
  ctx: EditorContext;
}

const baseCodeExtensions = [...createCodeEditorExtensions(), codeEditorTheme];

export function PlainTextEditor(props: PlainTextEditorProps) {
  onSettled(() => {
    return () => {
      props.ctx.setStatusItems([]);
    };
  });

  const lspClient = getLspClient();

  const docPath = createMemo(() => {
    const doc = props.ctx.doc();
    return doc ? getDocPath(doc) : "";
  });

  const docVirtualUri = createMemo(() => props.ctx.doc()?.virtualUri);
  const isReadOnly = createMemo(() =>
    Boolean(
      props.ctx.doc()?.readOnly ||
      props.ctx.doc()?.virtualUri ||
      transportCapabilities().readOnly,
    ),
  );

  const language = createMemo(() =>
    plainTextLanguageForFile(docPath(), props.ctx.doc()?.content),
  );
  const langExtensions = createMemo(() => fileEditorExtensions(language()));

  const lspServer = createMemo(
    () => {
      const s = props.ctx.workspace.settings();
      const rootPath = props.ctx.workspace.rootPath();
      const relPath = docPath();
      return rootPath && relPath
        ? lspClient.getServerForPath(relPath, s)
        : null;
    },
    { equals: sameLspServerConfig },
  );

  const lspExtensions = createMemo(() => {
    const rootPath = props.ctx.workspace.rootPath();
    const relPath = docPath();
    const server = lspServer();
    if (!rootPath || !relPath || !server) return [];
    const virtualUri = docVirtualUri();
    const readOnly = isReadOnly();
    return [
      createLspExtension({
        rootPath,
        relPath,
        ...(virtualUri ? { uriOverride: virtualUri } : {}),
        ...(readOnly ? { readOnly: true } : {}),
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

  const wordWrap = createMemo(() => props.ctx.workspace.settings().wordWrap);
  const minimapMode = createMemo(() => props.ctx.workspace.settings().minimap);
  const mode = createMemo(
    () => props.ctx.workspace.settings().semanticHighlighting,
  );
  const tabSize = createMemo(() => props.ctx.workspace.settings().tabSize);

  const extensions = createMemo(() => {
    const wrap = wordWrap() ? [EditorView.lineWrapping] : [];
    const minimapExt =
      minimapMode() !== "never"
        ? [createMinimapExtension({ mode: minimapMode() })]
        : [];
    const readOnlyExt = isReadOnly() ? [EditorState.readOnly.of(true)] : [];
    const size = tabSize();
    return [
      semanticMode.of(mode()),
      ...baseCodeExtensions,
      ...langExtensions(),
      ...wrap,
      ...minimapExt,
      ...readOnlyExt,
      ...lspExtensions(),
      EditorState.tabSize.of(size),
      indentUnit.of(" ".repeat(size)),
    ];
  });

  const handleMetrics = (m: TextMetrics) => {
    const tabSize = props.ctx.workspace.settings().tabSize;
    const sel =
      m.selectionCount > 1
        ? ` (${m.selectionCount} selections)`
        : m.selectionChars > 0
          ? ` (${m.selectionChars} selected)`
          : "";
    props.ctx.setStatusItems([
      ...(isReadOnly()
        ? [
            {
              id: "readonly",
              label: "Read-only",
              title: docVirtualUri() || "Read-only virtual document",
            },
          ]
        : []),
      { id: "cursor", label: `Ln ${m.line}, Col ${m.column}${sel}` },
      { id: "lines", label: `${m.totalLines} lines` },
      { id: "indent", label: `Spaces: ${tabSize}` },
      { id: "encoding", label: "UTF-8" },
    ]);
  };

  const loadedDoc = () => {
    const d = props.ctx.doc();
    return d && d.loaded ? d : undefined;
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
          docId={doc().id}
          content={doc().content}
          extensions={extensions()}
          class="cm-surface"
          targetLocation={targetLocation()}
          onLocationConsumed={(seq) => props.ctx.clearPendingLocation(seq)}
          onChange={(event) => {
            if (isReadOnly()) return;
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
            language: language() ?? null,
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
