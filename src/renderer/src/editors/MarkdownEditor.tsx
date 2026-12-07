import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { indentUnit } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { createMemo, onSettled, Show } from "solid-js";
import type { EditorContext } from "../workbench/types";
import { CodeMirrorSurface } from "./cm/CodeMirrorSurface";
import type { TextMetrics } from "./cm/extensions";
import { createMarkdownLivePreviewExtension } from "./cm/markdownPreview";
import { markdownEditorTheme } from "./cm/theme";

interface MarkdownEditorProps {
  ctx: EditorContext;
}

const baseMarkdownExtensions = [
  markdown({ base: markdownLanguage }),
  createMarkdownLivePreviewExtension(),
  EditorView.lineWrapping,
  markdownEditorTheme,
];

export function MarkdownEditor(props: MarkdownEditorProps) {
  onSettled(() => {
    return () => {
      props.ctx.setStatusItems([]);
    };
  });

  const extensions = createMemo(() => {
    const tabSize = props.ctx.workspace.settings().tabSize;
    return [
      ...baseMarkdownExtensions,
      EditorState.tabSize.of(tabSize),
      indentUnit.of(" ".repeat(tabSize)),
    ];
  });

  const handleMetrics = (m: TextMetrics) => {
    const sel = m.selectionChars > 0 ? ` (${m.selectionChars} selected)` : "";
    props.ctx.setStatusItems([
      { id: "cursor", label: `Ln ${m.line}, Col ${m.column}${sel}` },
      { id: "counts", label: `${m.totalChars} chars · ${m.totalLines} lines` },
    ]);
  };

  const loadedDoc = () => {
    const d = props.ctx.doc();
    return d && d.loaded ? d : undefined;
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
