import { createEffect, createMemo, createSignal, For, Show } from "solid-js";
import { getDocPath } from "../store/workspace";
import type { EditorContext } from "../workbench/types";

interface PlainTextEditorProps {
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

export function PlainTextEditor(props: PlainTextEditorProps) {
  const [cursor, setCursor] = createSignal({ line: 1, column: 1 });

  const lineNumbers = createMemo(() => {
    const doc = props.ctx.doc();
    if (!doc) return [1];
    const count = Math.max(1, doc.content.split("\n").length);
    return Array.from({ length: count }, (_, idx) => idx + 1);
  });

  const syncCursor = (el: HTMLTextAreaElement) => {
    setCursor(computeCursorPosition(el.value, el.selectionStart ?? 0));
  };

  createEffect(
    () => {
      const doc = props.ctx.doc();
      const pos = cursor();
      if (!doc) return null;
      const lines =
        doc.content.length === 0 ? 0 : doc.content.split("\n").length;
      return { line: pos.line, column: pos.column, lines };
    },
    (stats) => {
      if (!stats) {
        props.ctx.setStatusItems([]);
        return;
      }
      props.ctx.setStatusItems([
        { id: "cursor", label: `Ln ${stats.line}, Col ${stats.column}` },
        { id: "lines", label: `${stats.lines} lines` },
        { id: "encoding", label: "UTF-8" },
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
          <div class="plaintext-surface">
            <div class="plaintext-meta">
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

            <div class="plaintext-body">
              <div class="plaintext-gutter" aria-hidden="true">
                <For each={lineNumbers()}>
                  {(num) => (
                    <span
                      class={{
                        "plaintext-line-num": true,
                        "is-current": cursor().line === num,
                      }}
                    >
                      {num}
                    </span>
                  )}
                </For>
              </div>

              <textarea
                class="plaintext-textarea"
                placeholder="Empty file"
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
          </div>
        );
      }}
    </Show>
  );
}
