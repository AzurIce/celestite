import { For, onSettled, Show } from "solid-js";

interface UnsavedDialogProps {
  paths: string[];
  onSave: () => void;
  onDiscard: () => void;
  onCancel: () => void;
}

/**
 * Zed-style compact confirmation modal when closing dirty tabs,
 * switching workspaces, or closing the window with unsaved edits.
 */
export function UnsavedDialog(props: UnsavedDialogProps) {
  let saveBtnEl: HTMLButtonElement | undefined;

  onSettled(() => {
    saveBtnEl?.focus();
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        props.onCancel();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  });

  const isSingle = () => props.paths.length === 1;
  const visiblePaths = () => props.paths.slice(0, 4);
  const overflowCount = () => Math.max(0, props.paths.length - 4);

  return (
    <div
      class="modal-backdrop"
      role="alertdialog"
      aria-modal="true"
      aria-label="Unsaved changes"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) props.onCancel();
      }}
    >
      <div class="unsaved-dialog">
        <Show
          when={isSingle()}
          fallback={
            <>
              <p class="unsaved-message">
                {props.paths.length} files contain unsaved edits. Do you want to
                save them?
              </p>
              <ul class="unsaved-file-list">
                <For each={visiblePaths()}>
                  {(filePath) => <li class="unsaved-file-item">{filePath}</li>}
                </For>
                <Show when={overflowCount() > 0}>
                  <li class="unsaved-file-more">and {overflowCount()} more</li>
                </Show>
              </ul>
            </>
          }
        >
          <p class="unsaved-message">
            <span class="unsaved-path">{props.paths[0]}</span> contains unsaved
            edits. Do you want to save it?
          </p>
        </Show>

        <div class="unsaved-actions">
          <button
            ref={(el) => {
              saveBtnEl = el;
            }}
            type="button"
            class="unsaved-btn is-primary"
            onClick={() => props.onSave()}
          >
            Save
          </button>
          <button
            type="button"
            class="unsaved-btn"
            onClick={() => props.onDiscard()}
          >
            Don&apos;t Save
          </button>
          <button
            type="button"
            class="unsaved-btn"
            onClick={() => props.onCancel()}
          >
            Cancel
          </button>
        </div>
      </div>
    </div>
  );
}
