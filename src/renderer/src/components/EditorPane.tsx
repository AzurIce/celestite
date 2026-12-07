import { For, Show } from "solid-js";
import { getDocPath, type WorkspaceState } from "../store/workspace";

interface EditorPaneProps {
  workspace: WorkspaceState;
}

function computeCursorPosition(text: string, offset: number) {
  const before = text.slice(0, offset);
  const lines = before.split("\n");
  return {
    line: lines.length,
    column: lines[lines.length - 1].length + 1,
  };
}

export function EditorPane(props: EditorPaneProps) {
  const syncCursor = (el: HTMLTextAreaElement) => {
    const pos = computeCursorPosition(el.value, el.selectionStart ?? 0);
    props.workspace.setCursor(pos);
  };

  return (
    <main class="editor-pane">
      <Show
        when={props.workspace.activeDoc()}
        fallback={
          <div class="editor-empty">
            <p class="editor-empty-title">No file open</p>
            <p class="editor-empty-hint">
              Select a file from the explorer or right-click to create one
            </p>
          </div>
        }
      >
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
                  props.workspace.updateTitle(doc().id, e.currentTarget.value)
                }
              />

              <textarea
                class="editor-textarea"
                placeholder="Start writing..."
                spellcheck={false}
                value={doc().content}
                onInput={(e) => {
                  props.workspace.updateContent(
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
    </main>
  );
}
