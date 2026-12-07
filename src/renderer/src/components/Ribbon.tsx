import type { WorkspaceState } from "../store/workspace";
import { FilesRailIcon, SidebarToggleIcon } from "./Icons";

interface RibbonProps {
  workspace: WorkspaceState;
}

export function Ribbon(props: RibbonProps) {
  return (
    <nav class="ribbon" aria-label="Workspace navigation">
      <div class="ribbon-header">
        <button
          type="button"
          class="icon-btn"
          title={
            props.workspace.sidebarOpen()
              ? "Hide sidebar (Ctrl/Cmd+B)"
              : "Show sidebar (Ctrl/Cmd+B)"
          }
          aria-label="Toggle sidebar"
          aria-pressed={props.workspace.sidebarOpen() ? "true" : "false"}
          onClick={() => props.workspace.toggleSidebar()}
        >
          <SidebarToggleIcon size={15} />
        </button>
      </div>

      <div class="ribbon-items">
        <button
          type="button"
          class={{
            "ribbon-btn": true,
            "is-active": props.workspace.sidebarOpen(),
          }}
          title="Files"
          aria-label="Files"
          aria-pressed={props.workspace.sidebarOpen() ? "true" : "false"}
          onClick={() => props.workspace.toggleSidebar()}
        >
          <FilesRailIcon size={16} />
        </button>
      </div>
    </nav>
  );
}
