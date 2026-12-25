import { createSignal, Show } from "solid-js";
import type { RemoteVaultProfile } from "@shared/ipc";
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
  remoteVaults?: readonly RemoteVaultProfile[];
  activeRemoteVaultId?: string | null;
  onRequestAddVault: () => void;
  onRequestConnectRemote?: () => void;
  onRequestSwitchVault: (dirPath: string) => void;
  onRequestSwitchRemoteVault?: (vault: RemoteVaultProfile) => void;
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
                  remoteVaults={props.remoteVaults}
                  activeRemoteVaultId={props.activeRemoteVaultId}
                  onRequestAddVault={props.onRequestAddVault}
                  onRequestConnectRemote={props.onRequestConnectRemote}
                  onRequestSwitchVault={props.onRequestSwitchVault}
                  onRequestSwitchRemoteVault={props.onRequestSwitchRemoteVault}
                />
              </Show>
            </div>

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
