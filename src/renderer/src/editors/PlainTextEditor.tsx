import { createMemo, For, onSettled, Show } from "solid-js";
import { getDocPath } from "../store/workspace";
import type { EditorContext } from "../workbench/types";
import { CodeMirrorSurface } from "./cm/CodeMirrorSurface";
import {
  createCodeEditorExtensions,
  resolveLanguageExtension,
  type TextMetrics,
} from "./cm/extensions";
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

  const extensions = createMemo(() => {
    const doc = props.ctx.doc();
    const lang = doc ? resolveLanguageExtension(doc.name) : [];
    return [...baseCodeExtensions, ...lang];
  });

  const handleMetrics = (m: TextMetrics) => {
    const sel =
      m.selectionCount > 1
        ? ` (${m.selectionCount} selections)`
        : m.selectionChars > 0
          ? ` (${m.selectionChars} selected)`
          : "";
    props.ctx.setStatusItems([
      { id: "cursor", label: `Ln ${m.line}, Col ${m.column}${sel}` },
      { id: "lines", label: `${m.totalLines} lines` },
      { id: "indent", label: "Spaces: 2" },
      { id: "encoding", label: "UTF-8" },
    ]);
  };

  return (
    <Show when={props.ctx.doc()}>
      {(doc) => {
        const pathSegments = () => getDocPath(doc()).split("/");

        return (
          <div class="editor-shell editor-shell-code">
            <div class="editor-breadcrumb-bar">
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
              extensions={extensions()}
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
