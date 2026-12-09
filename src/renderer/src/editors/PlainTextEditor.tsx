import { indentUnit } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { createMemo, onSettled, Show } from "solid-js";
import { getLspClient } from "../lsp/client";
import { getDocPath } from "../store/workspace";
import type { EditorContext } from "../workbench/types";
import { CodeMirrorSurface } from "./cm/CodeMirrorSurface";
import {
  createCodeEditorExtensions,
  resolveLanguageExtension,
  type TextMetrics,
} from "./cm/extensions";
import { createLspExtension } from "./cm/lspExtension";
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

  const extensions = createMemo(() => {
    const doc = props.ctx.doc();
    const s = props.ctx.workspace.settings();
    const rootPath = props.ctx.workspace.rootPath();
    const lang = doc ? resolveLanguageExtension(doc.name) : [];
    const wrap = s.wordWrap ? [EditorView.lineWrapping] : [];
    const relPath = doc ? getDocPath(doc) : "";
    const server =
      rootPath && relPath ? lspClient.getServerForPath(relPath, s) : null;
    const lsp =
      rootPath && relPath && server
        ? [
            createLspExtension({
              rootPath,
              relPath,
              server,
              client: lspClient,
              onOpenLocation: (targetRelPath, line, character) => {
                props.ctx.openLocation(targetRelPath, line, character);
              },
            }),
          ]
        : [];
    return [
      ...baseCodeExtensions,
      ...lang,
      ...wrap,
      ...lsp,
      EditorState.tabSize.of(s.tabSize),
      indentUnit.of(" ".repeat(s.tabSize)),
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
