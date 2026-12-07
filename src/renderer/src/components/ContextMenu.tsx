import { For, onSettled, Show } from "solid-js";

export interface ContextMenuItem {
  id: string;
  label: string;
  shortcut?: string;
  disabled?: boolean;
  separatorBefore?: boolean;
  onSelect: () => void;
}

interface ContextMenuProps {
  x: number;
  y: number;
  items: ContextMenuItem[];
  onClose: () => void;
}

export function ContextMenu(props: ContextMenuProps) {
  let menuEl: HTMLDivElement | undefined;

  onSettled(() => {
    if (menuEl) {
      const rect = menuEl.getBoundingClientRect();
      const pad = 8;
      if (rect.right > window.innerWidth - pad) {
        menuEl.style.left = `${Math.max(pad, window.innerWidth - rect.width - pad)}px`;
      }
      if (rect.bottom > window.innerHeight - pad) {
        menuEl.style.top = `${Math.max(pad, window.innerHeight - rect.height - pad)}px`;
      }
    }

    const handlePointerDown = (e: MouseEvent) => {
      if (menuEl && !menuEl.contains(e.target as Node)) {
        props.onClose();
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        props.onClose();
      }
    };
    const handleBlur = () => props.onClose();

    window.addEventListener("mousedown", handlePointerDown);
    window.addEventListener("keydown", handleKeyDown);
    window.addEventListener("blur", handleBlur);
    return () => {
      window.removeEventListener("mousedown", handlePointerDown);
      window.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("blur", handleBlur);
    };
  });

  return (
    <div
      ref={(el) => {
        menuEl = el;
      }}
      class="context-menu"
      role="menu"
      style={{ left: `${props.x}px`, top: `${props.y}px` }}
      onContextMenu={(e) => e.preventDefault()}
    >
      <For each={props.items}>
        {(item) => (
          <>
            <Show when={item.separatorBefore}>
              <div class="context-menu-sep" role="separator" />
            </Show>
            <button
              type="button"
              role="menuitem"
              class="context-menu-item"
              disabled={item.disabled}
              onClick={() => {
                if (item.disabled) return;
                props.onClose();
                item.onSelect();
              }}
            >
              <span>{item.label}</span>
              <Show when={item.shortcut}>
                <span class="context-menu-shortcut">{item.shortcut}</span>
              </Show>
            </button>
          </>
        )}
      </For>
    </div>
  );
}
