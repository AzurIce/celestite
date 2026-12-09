import { indentUnit } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { createMemo, onSettled, Show } from "solid-js";
import { getLspClient } from "../lsp/client";
import { getNotistClient } from "../notist/client";
import { getDocPath } from "../store/workspace";
import type { EditorContext } from "../workbench/types";
import { CodeMirrorSurface } from "./cm/CodeMirrorSurface";
import type { TextMetrics } from "./cm/extensions";
import { createLspExtension } from "./cm/lspExtension";
import { createNotistLivePreviewExtension } from "./cm/notistPreview";
import { markdownEditorTheme } from "./cm/theme";

interface NotistEditorProps {
  ctx: EditorContext;
}

export function NotistEditor(props: NotistEditorProps) {
  const client = getNotistClient();
  const lspClient = getLspClient();

  onSettled(() => {
    return () => {
      props.ctx.setStatusItems([]);
    };
  });

  const loadedDoc = () => {
    const d = props.ctx.doc();
    return d && d.loaded ? d : undefined;
  };

  const docPath = () => {
    const d = loadedDoc();
    return d ? getDocPath(d) : "";
  };

  const extensions = createMemo(() => {
    const s = props.ctx.workspace.settings();
    const tabSize = s.tabSize;
    const rootPath = props.ctx.workspace.rootPath();
    const path = docPath();
    const server =
      rootPath && path ? lspClient.getServerForPath(path, s) : null;
    const lsp =
      rootPath && path && server
        ? [
            createLspExtension({
              rootPath,
              relPath: path,
              server,
              client: lspClient,
              onOpenLocation: (targetRelPath, line, character) => {
                props.ctx.openLocation(targetRelPath, line, character);
              },
            }),
          ]
        : [];
    return [
      createNotistLivePreviewExtension({
        path,
        client,
        onNavigate: (target) => {
          if (/^https?:\/\//i.test(target)) {
            window.open(target, "_blank", "noopener,noreferrer");
          }
        },
      }),
      ...lsp,
      EditorView.lineWrapping,
      markdownEditorTheme,
      EditorState.tabSize.of(tabSize),
      indentUnit.of(" ".repeat(tabSize)),
    ];
  });

  const handleMetrics = (m: TextMetrics) => {
    const sel = m.selectionChars > 0 ? ` (${m.selectionChars} selected)` : "";
    props.ctx.setStatusItems([
      { id: "engine", label: "Notist IR" },
      { id: "cursor", label: `Ln ${m.line}, Col ${m.column}${sel}` },
      { id: "counts", label: `${m.totalChars} chars · ${m.totalLines} lines` },
    ]);
  };

  const targetLocation = () => {
    const d = loadedDoc();
    const pending = props.ctx.pendingLocation();
    if (!d || !pending || pending.docId !== d.id) return null;
    return {
      line: pending.line,
      character: pending.character,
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
            props.ctx.workspace.updateContent(event.docId, event.content, {
              sourceTabId: props.ctx.tabId,
              changes: event.changes,
            });
          }}
          onMetrics={handleMetrics}
          subscribeRemoteChanges={props.ctx.workspace.onDocContentChanged}
          getViewState={props.ctx.getViewState}
          setViewState={props.ctx.setViewState}
        />
      )}
    </Show>
  );
}
