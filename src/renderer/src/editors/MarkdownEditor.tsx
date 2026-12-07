import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { EditorView } from "@codemirror/view";
import { For, onSettled, Show } from "solid-js";
import { getDocPath } from "../store/workspace";
import type { EditorContext } from "../workbench/types";
import { CodeMirrorSurface } from "./cm/CodeMirrorSurface";
import type { TextMetrics } from "./cm/extensions";
import { createMarkdownLivePreviewExtension } from "./cm/markdownPreview";
import { markdownEditorTheme } from "./cm/theme";

interface MarkdownEditorProps {
  ctx: EditorContext;
}

const markdownExtensions = [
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

  const handleMetrics = (m: TextMetrics) => {
    const sel = m.selectionChars > 0 ? ` (${m.selectionChars} selected)` : "";
    props.ctx.setStatusItems([
      { id: "cursor", label: `Ln ${m.line}, Col ${m.column}${sel}` },
      { id: "counts", label: `${m.totalChars} chars · ${m.totalLines} lines` },
    ]);
  };

  return (
    <Show when={props.ctx.doc()}>
      {(doc) => {
        const pathSegments = () => getDocPath(doc()).split("/");

        return (
          <div class="editor-shell editor-shell-markdown">
            <div class="editor-breadcrumb-bar editor-breadcrumb-centered">
              <div class="editor-breadcrumb">
                <For each={pathSegments()}>
                  {(segment, index) => (
                    <>
                      <Show when={index() > 0}>
                        <span class="editor-breadcrumb-sep">/</span>
                      </Show>
                      <span>{segment}</span>
                    </>
                  )}
                </For>
              </div>
            </div>

            <CodeMirrorSurface
              docId={doc().id}
              content={doc().content}
              extensions={markdownExtensions}
              class="cm-surface"
              onChange={(event) => {
                props.ctx.workspace.updateContent(event.docId, event.content);
              }}
              onMetrics={handleMetrics}
            />
          </div>
        );
      }}
    </Show>
  );
}
