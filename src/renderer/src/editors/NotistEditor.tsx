import { indentUnit } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { createMemo, onSettled, Show } from "solid-js";
import { getNotistClient } from "../notist/client";
import { getDocPath } from "../store/workspace";
import type { EditorContext } from "../workbench/types";
import { CodeMirrorSurface } from "./cm/CodeMirrorSurface";
import type { TextMetrics } from "./cm/extensions";
import { createNotistLivePreviewExtension } from "./cm/notistPreview";
import { markdownEditorTheme } from "./cm/theme";

interface NotistEditorProps {
  ctx: EditorContext;
}

export function NotistEditor(props: NotistEditorProps) {
  const client = getNotistClient();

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
    const tabSize = props.ctx.workspace.settings().tabSize;
    const path = docPath();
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

  return (
    <Show when={loadedDoc()}>
      {(doc) => (
        <CodeMirrorSurface
          docId={doc().id}
          content={doc().content}
          extensions={extensions()}
          class="cm-surface"
          onChange={(event) => {
            props.ctx.workspace.updateContent(event.docId, event.content);
          }}
          onMetrics={handleMetrics}
        />
      )}
    </Show>
  );
}
