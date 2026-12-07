import { createEffect, createSignal, For, Show } from "solid-js";
import { getDocPath } from "../store/workspace";
import type { EditorContext } from "../workbench/types";

interface MarkdownEditorProps {
  ctx: EditorContext;
}

function computeCursorPosition(text: string, offset: number) {
  const before = text.slice(0, offset);
  const lines = before.split("\n");
  return {
    line: lines.length,
    column: lines[lines.length - 1].length + 1,
  };
}

export function MarkdownEditor(props: MarkdownEditorProps) {
  const [cursor, setCursor] = createSignal({ line: 1, column: 1 });

  const syncCursor = (el: HTMLTextAreaElement) => {
    setCursor(computeCursorPosition(el.value, el.selectionStart ?? 0));
  };

  createEffect(
    () => {
      const doc = props.ctx.doc();
      const pos = cursor();
      if (!doc) return null;
      const text = doc.content;
      const chars = text.length;
      const lines = text.length === 0 ? 0 : text.split("\n").length;
      return { line: pos.line, column: pos.column, chars, lines };
    },
    (stats) => {
      if (!stats) {
        props.ctx.setStatusItems([]);
        return;
      }
      props.ctx.setStatusItems([
        { id: "cursor", label: `Ln ${stats.line}, Col ${stats.column}` },
        {
          id: "counts",
          label: `${stats.chars} chars · ${stats.lines} lines`,
        },
      ]);
      return () => {
        props.ctx.setStatusItems([]);
      };
    },
  );

  return (
    <Show when={props.ctx.doc()}>
      {(doc) => {
        const pathSegments = () => getDocPath(doc()).split("/");

        return (
          <div class="editor-surface">
            <div class="editor-meta">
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

            <input
              type="text"
              class="editor-title-input"
              placeholder="Untitled"
              value={doc().title}
              onInput={(e) =>
                props.ctx.workspace.updateTitle(doc().id, e.currentTarget.value)
              }
            />

            <textarea
              class="editor-textarea"
              placeholder="Start writing..."
              spellcheck={false}
              value={doc().content}
              onInput={(e) => {
                props.ctx.workspace.updateContent(
                  doc().id,
                  e.currentTarget.value,
                );
                syncCursor(e.currentTarget);
              }}
              onClick={(e) => syncCursor(e.currentTarget)}
              onKeyUp={(e) => syncCursor(e.currentTarget)}
              onSelect={(e) => syncCursor(e.currentTarget)}
            />
          </div>
        );
      }}
    </Show>
  );
}
