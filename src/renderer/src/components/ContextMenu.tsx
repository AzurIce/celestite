import { createSignal, For, onSettled, Show } from "solid-js";
import { Portal } from "@solidjs/web";
import { ChevronRightIcon } from "./Icons";

export interface ContextMenuItem {
  id: string;
  label: string;
  shortcut?: string;
  disabled?: boolean;
  separatorBefore?: boolean;
  submenu?: ContextMenuItem[];
  onSelect?: () => void;
}

interface ContextMenuProps {
  x: number;
  y: number;
  items: ContextMenuItem[];
  onClose: () => void;
}

interface ActiveSubmenuState {
  id: string;
  x: number;
  y: number;
  items: ContextMenuItem[];
}

export function ContextMenu(props: ContextMenuProps) {
  let menuEl: HTMLDivElement | undefined;
  let submenuEl: HTMLDivElement | undefined;
  const [activeSubmenu, setActiveSubmenu] =
    createSignal<ActiveSubmenuState | null>(null);

  const clampMenuElement = (el: HTMLDivElement) => {
    const rect = el.getBoundingClientRect();
    const pad = 8;
    if (rect.right > window.innerWidth - pad) {
      el.style.left = `${Math.max(pad, window.innerWidth - rect.width - pad)}px`;
    }
    if (rect.bottom > window.innerHeight - pad) {
      el.style.top = `${Math.max(pad, window.innerHeight - rect.height - pad)}px`;
    }
  };

  onSettled(() => {
    if (menuEl) {
      clampMenuElement(menuEl);
    }

    const handlePointerDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (menuEl?.contains(target) || submenuEl?.contains(target)) {
        return;
      }
      props.onClose();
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

  const openSubmenuForItem = (item: ContextMenuItem, rowEl: HTMLElement) => {
    if (!item.submenu || item.disabled) {
      setActiveSubmenu(null);
      return;
    }
    const rowRect = rowEl.getBoundingClientRect();
    const menuRect = menuEl?.getBoundingClientRect() ?? rowRect;
    const estimatedWidth = 176;
    const pad = 8;
    const openLeft = menuRect.right + estimatedWidth + pad > window.innerWidth;
    const x = openLeft
      ? Math.max(pad, menuRect.left - estimatedWidth - 2)
      : menuRect.right - 2;
    const y = Math.max(pad, rowRect.top - 4);
    setActiveSubmenu({ id: item.id, x, y, items: item.submenu });
    queueMicrotask(() => {
      if (submenuEl) clampMenuElement(submenuEl);
    });
  };

  return (
    <Portal>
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
                aria-haspopup={item.submenu ? "menu" : undefined}
                aria-expanded={
                  item.submenu
                    ? activeSubmenu()?.id === item.id
                      ? "true"
                      : "false"
                    : undefined
                }
                class={{
                  "context-menu-item": true,
                  "is-submenu-open":
                    Boolean(item.submenu) && activeSubmenu()?.id === item.id,
                }}
                disabled={item.disabled}
                onMouseEnter={(e) => {
                  if (item.submenu) {
                    openSubmenuForItem(item, e.currentTarget);
                  } else if (activeSubmenu()) {
                    setActiveSubmenu(null);
                  }
                }}
                onClick={(e) => {
                  if (item.disabled) return;
                  if (item.submenu) {
                    openSubmenuForItem(item, e.currentTarget);
                    return;
                  }
                  props.onClose();
                  item.onSelect?.();
                }}
              >
                <span class="context-menu-label">{item.label}</span>
                <Show
                  when={item.submenu}
                  fallback={
                    <Show when={item.shortcut}>
                      <span class="context-menu-shortcut">{item.shortcut}</span>
                    </Show>
                  }
                >
                  <span class="context-menu-chevron">
                    <ChevronRightIcon size={12} />
                  </span>
                </Show>
              </button>
            </>
          )}
        </For>
      </div>

      <Show when={activeSubmenu()}>
        {(sub) => (
          <div
            ref={(el) => {
              submenuEl = el;
            }}
            class="context-menu context-submenu"
            role="menu"
            style={{ left: `${sub().x}px`, top: `${sub().y}px` }}
            onContextMenu={(e) => e.preventDefault()}
          >
            <For each={sub().items}>
              {(subItem) => (
                <>
                  <Show when={subItem.separatorBefore}>
                    <div class="context-menu-sep" role="separator" />
                  </Show>
                  <button
                    type="button"
                    role="menuitem"
                    class="context-menu-item"
                    disabled={subItem.disabled}
                    onClick={() => {
                      if (subItem.disabled) return;
                      props.onClose();
                      subItem.onSelect?.();
                    }}
                  >
                    <span class="context-menu-label">{subItem.label}</span>
                    <Show when={subItem.shortcut}>
                      <span class="context-menu-shortcut">
                        {subItem.shortcut}
                      </span>
                    </Show>
                  </button>
                </>
              )}
            </For>
          </div>
        )}
      </Show>
    </Portal>
  );
}
