import { createSignal, For, Show } from "solid-js";
import type { WorkspaceState } from "../store/workspace";
import { VIEW_DRAG_MIME, type WorkbenchLayout } from "./layout";
import type { TabManager } from "./tabs";
import type { DockSide } from "./types";
import { VaultBreadcrumb } from "./VaultBreadcrumb";

interface DockPanelProps {
  side: DockSide;
  layout: WorkbenchLayout;
  workspace: WorkspaceState;
  tabs: TabManager;
  showWorkspaceHeader?: boolean;
  onRequestAddVault: () => void;
  onRequestSwitchVault: (dirPath: string) => void;
}

export function DockPanel(props: DockPanelProps) {
  const [resizing, setResizing] = createSignal(false);

  const slot = () => props.layout.docks[props.side];
  const activeView = () => {
    const id = slot().activeViewId;
    return id ? props.layout.getView(id) : undefined;
  };

  const startResize = (e: MouseEvent) => {
    e.preventDefault();
    const startX = e.clientX;
    const startWidth = slot().width;
    setResizing(true);

    const onMove = (moveEvent: MouseEvent) => {
      const delta =
        props.side === "left"
          ? moveEvent.clientX - startX
          : startX - moveEvent.clientX;
      props.layout.setDockWidth(props.side, startWidth + delta);
    };

    const onUp = () => {
      setResizing(false);
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };

    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  const handlePanelDragOver = (e: DragEvent) => {
    if (!props.layout.draggingViewId()) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
    props.layout.setDropSide(props.side);
  };

  const handlePanelDrop = (e: DragEvent) => {
    const viewId =
      props.layout.draggingViewId() ||
      e.dataTransfer?.getData(VIEW_DRAG_MIME) ||
      null;
    if (!viewId) return;
    e.preventDefault();
    e.stopPropagation();
    props.layout.moveView(viewId, props.side);
    props.layout.endDragView();
  };

  const renderResizer = () => (
    <div
      class={{ "dock-resizer": true, "is-dragging": resizing() }}
      role="separator"
      aria-orientation="vertical"
      aria-label={`Resize ${props.side} panel`}
      onMouseDown={startResize}
    />
  );

  return (
    <Show when={slot().open && activeView()}>
      {(view) => (
        <>
          <Show when={props.side === "right"}>{renderResizer()}</Show>

          <aside
            class={{ "dock-panel": true, [`is-${props.side}`]: true }}
            style={{ width: `${slot().width}px` }}
            aria-label={view().title}
            onDragOver={handlePanelDragOver}
            onDrop={handlePanelDrop}
          >
            <div class="dock-panel-header">
              <Show when={props.showWorkspaceHeader}>
                <VaultBreadcrumb
                  workspace={props.workspace}
                  side={props.side}
                  onRequestAddVault={props.onRequestAddVault}
                  onRequestSwitchVault={props.onRequestSwitchVault}
                />
              </Show>
            </div>

            <Show when={slot().viewIds.length > 1}>
              <div
                class="dock-view-tabs"
                role="tablist"
                aria-label={`${props.side} dock views`}
              >
                <For each={slot().viewIds}>
                  {(viewId, index) => {
                    const v = () => props.layout.getView(viewId);
                    const isActive = () => slot().activeViewId === viewId;
                    const isDragging = () =>
                      props.layout.draggingViewId() === viewId;
                    return (
                      <Show when={v()}>
                        {(def) => (
                          <button
                            type="button"
                            role="tab"
                            aria-selected={isActive() ? "true" : "false"}
                            class={{
                              "dock-view-tab": true,
                              "is-active": isActive(),
                              "is-dragging": isDragging(),
                            }}
                            title={`${def().title} (drag to move)`}
                            draggable="true"
                            onClick={() =>
                              props.layout.selectView(props.side, viewId)
                            }
                            onDragStart={(e) => {
                              e.stopPropagation();
                              e.dataTransfer?.setData(VIEW_DRAG_MIME, viewId);
                              e.dataTransfer?.setData("text/plain", viewId);
                              if (e.dataTransfer) {
                                e.dataTransfer.effectAllowed = "move";
                              }
                              props.layout.startDragView(viewId);
                            }}
                            onDragOver={(e) => {
                              if (!props.layout.draggingViewId()) return;
                              e.preventDefault();
                              e.stopPropagation();
                              if (e.dataTransfer) {
                                e.dataTransfer.dropEffect = "move";
                              }
                              props.layout.setDropSide(props.side);
                            }}
                            onDrop={(e) => {
                              const dragged =
                                props.layout.draggingViewId() ||
                                e.dataTransfer?.getData(VIEW_DRAG_MIME) ||
                                null;
                              if (!dragged) return;
                              e.preventDefault();
                              e.stopPropagation();
                              props.layout.moveView(
                                dragged,
                                props.side,
                                index(),
                              );
                              props.layout.endDragView();
                            }}
                            onDragEnd={() => props.layout.endDragView()}
                          >
                            {def().icon()}
                          </button>
                        )}
                      </Show>
                    );
                  }}
                </For>
              </div>
            </Show>

            <div class="dock-panel-body">
              {view().render({
                workspace: props.workspace,
                tabs: props.tabs,
                side: props.side,
              })}
            </div>
          </aside>

          <Show when={props.side === "left"}>{renderResizer()}</Show>
        </>
      )}
    </Show>
  );
}
