import { For, Show } from "solid-js";
import type { JSX } from "@solidjs/web";
import { SidebarLeftIcon, SidebarRightIcon } from "../components/Icons";
import type { WorkspaceState } from "../store/workspace";
import { VIEW_DRAG_MIME, type WorkbenchLayout } from "./layout";
import { withShortcutHint } from "./shortcuts";
import type { DockSide } from "./types";

interface DockRailProps {
  side: DockSide;
  layout: WorkbenchLayout;
  workspace?: WorkspaceState;
  toggleShortcut?: string;
  footer?: JSX.Element;
}

export function DockRail(props: DockRailProps) {
  const slot = () => props.layout.docks[props.side];
  const isDropActive = () =>
    props.layout.draggingViewId() !== null &&
    props.layout.dropSide() === props.side;
  const showEmptyDropHint = () =>
    slot().viewIds.length === 0 && props.layout.draggingViewId() !== null;

  const resolveDraggedViewId = (e: DragEvent): string | null => {
    const fromState = props.layout.draggingViewId();
    if (fromState) return fromState;
    const fromData = e.dataTransfer?.getData(VIEW_DRAG_MIME);
    return fromData || null;
  };

  const handleRailDragOver = (e: DragEvent) => {
    const viewId = props.layout.draggingViewId();
    if (!viewId) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
    props.layout.setDropSide(props.side);
  };

  const handleRailDragLeave = (e: DragEvent) => {
    const related = e.relatedTarget as Node | null;
    if (related && (e.currentTarget as HTMLElement).contains(related)) return;
    if (props.layout.dropSide() === props.side) {
      props.layout.setDropSide(null);
    }
  };

  const handleRailDrop = (e: DragEvent) => {
    const viewId = resolveDraggedViewId(e);
    if (!viewId) return;
    e.preventDefault();
    e.stopPropagation();
    props.layout.moveView(viewId, props.side);
    props.layout.endDragView();
  };

  return (
    <nav
      class={{
        "dock-rail": true,
        [`is-${props.side}`]: true,
        "is-drop-active": isDropActive(),
      }}
      aria-label={`${props.side} dock navigation`}
      onDragOver={handleRailDragOver}
      onDragLeave={handleRailDragLeave}
      onDrop={handleRailDrop}
    >
      <div class="dock-rail-header">
        <Show when={slot().viewIds.length > 0}>
          <button
            type="button"
            class="icon-btn"
            title={withShortcutHint(
              slot().open
                ? `Hide ${props.side} panel`
                : `Show ${props.side} panel`,
              props.toggleShortcut ?? "",
            )}
            aria-label={`Toggle ${props.side} panel`}
            aria-pressed={slot().open ? "true" : "false"}
            onClick={() => props.layout.toggleDock(props.side)}
          >
            <Show
              when={props.side === "left"}
              fallback={<SidebarRightIcon size={15} />}
            >
              <SidebarLeftIcon size={15} />
            </Show>
          </button>
        </Show>
      </div>

      <div class="dock-rail-items">
        <For each={slot().viewIds}>
          {(viewId, index) => {
            const view = () => props.layout.getView(viewId);
            const isActive = () =>
              slot().open && slot().activeViewId === viewId;
            const isDragging = () => props.layout.draggingViewId() === viewId;

            return (
              <Show when={view()}>
                {(v) => (
                  <button
                    type="button"
                    class={{
                      "dock-rail-btn": true,
                      "is-active": isActive(),
                      "is-dragging": isDragging(),
                    }}
                    title={v().title}
                    aria-label={v().title}
                    aria-pressed={isActive() ? "true" : "false"}
                    draggable="true"
                    onClick={() => props.layout.selectView(props.side, viewId)}
                    onDragStart={(e) => {
                      e.stopPropagation();
                      e.dataTransfer?.setData(VIEW_DRAG_MIME, viewId);
                      e.dataTransfer?.setData("text/plain", viewId);
                      if (e.dataTransfer) e.dataTransfer.effectAllowed = "move";
                      props.layout.startDragView(viewId);
                    }}
                    onDragOver={(e) => {
                      const dragged = props.layout.draggingViewId();
                      if (!dragged) return;
                      e.preventDefault();
                      e.stopPropagation();
                      if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
                      props.layout.setDropSide(props.side);
                    }}
                    onDrop={(e) => {
                      const dragged = resolveDraggedViewId(e);
                      if (!dragged) return;
                      e.preventDefault();
                      e.stopPropagation();
                      props.layout.moveView(dragged, props.side, index());
                      props.layout.endDragView();
                    }}
                    onDragEnd={() => props.layout.endDragView()}
                  >
                    {v().icon()}
                    <Show
                      when={props.workspace && v().badge?.(props.workspace)}
                    >
                      {(badge) => (
                        <span
                          class={{
                            "dock-rail-badge": true,
                            "is-error": badge().tone === "error",
                            "is-warn": badge().tone === "warn",
                            "is-pulse": Boolean(badge().pulse),
                          }}
                          aria-label={badge().pulse ? "Working" : undefined}
                        >
                          <Show when={!badge().pulse}>
                            {badge().count > 99 ? "99+" : badge().count}
                          </Show>
                        </span>
                      )}
                    </Show>
                  </button>
                )}
              </Show>
            );
          }}
        </For>

        <Show when={showEmptyDropHint()}>
          <div class="dock-rail-drop-hint" aria-hidden="true" />
        </Show>
      </div>

      {props.footer}
    </nav>
  );
}
