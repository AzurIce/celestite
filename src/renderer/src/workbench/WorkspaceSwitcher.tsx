import { createEffect, createSignal, For, Show } from "solid-js";
import {
  CheckIcon,
  ChevronDownIcon,
  CloseIcon,
  FolderIcon,
} from "../components/Icons";
import type { WorkspaceState } from "../store/workspace";
import type { DockSide } from "./types";

interface WorkspaceSwitcherProps {
  workspace: WorkspaceState;
  side: DockSide;
  onRequestOpenFolder: () => void;
  onRequestSwitchWorkspace: (dirPath: string) => void;
}

export function WorkspaceSwitcher(props: WorkspaceSwitcherProps) {
  const [open, setOpen] = createSignal(false);
  let containerEl: HTMLDivElement | undefined;

  createEffect(
    () => open(),
    (isOpen) => {
      if (!isOpen) return;
      const onMouseDown = (e: MouseEvent) => {
        if (containerEl && !containerEl.contains(e.target as Node)) {
          setOpen(false);
        }
      };
      const onKeyDown = (e: KeyboardEvent) => {
        if (e.key === "Escape") {
          e.preventDefault();
          setOpen(false);
        }
      };
      window.addEventListener("mousedown", onMouseDown);
      window.addEventListener("keydown", onKeyDown);
      return () => {
        window.removeEventListener("mousedown", onMouseDown);
        window.removeEventListener("keydown", onKeyDown);
      };
    },
  );

  const label = () =>
    props.workspace.rootPath()
      ? props.workspace.workspaceName()
      : "Open folder";

  const handleOpenFolder = () => {
    setOpen(false);
    props.onRequestOpenFolder();
  };

  const handleSelectRecent = (path: string) => {
    setOpen(false);
    if (path === props.workspace.rootPath()) return;
    props.onRequestSwitchWorkspace(path);
  };

  return (
    <div
      ref={(el) => {
        containerEl = el;
      }}
      class="workspace-switcher"
    >
      <button
        type="button"
        class={{ "workspace-trigger": true, "is-open": open() }}
        title={props.workspace.workspaceDisplayPath() || "Open local folder"}
        aria-haspopup="menu"
        aria-expanded={open() ? "true" : "false"}
        onClick={() => setOpen((v) => !v)}
      >
        <span class="workspace-mark" />
        <span class="workspace-name">{label()}</span>
        <span class="workspace-chevron">
          <ChevronDownIcon size={12} />
        </span>
      </button>

      <Show when={open()}>
        <div
          class={{
            "workspace-menu": true,
            [`is-${props.side}`]: true,
          }}
          role="menu"
          aria-label="Workspaces"
        >
          <Show when={props.workspace.recentWorkspaces().length > 0}>
            <div class="workspace-menu-section">Recent</div>
            <div class="workspace-menu-list">
              <For each={props.workspace.recentWorkspaces()}>
                {(item) => {
                  const isCurrent = () =>
                    item.path === props.workspace.rootPath();
                  return (
                    <div
                      role="menuitem"
                      tabindex={0}
                      class={{
                        "workspace-menu-item": true,
                        "is-current": isCurrent(),
                      }}
                      onClick={() => handleSelectRecent(item.path)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          handleSelectRecent(item.path);
                        }
                      }}
                    >
                      <div class="workspace-menu-info">
                        <span class="workspace-menu-name">{item.name}</span>
                        <span class="workspace-menu-path">
                          {item.displayPath}
                        </span>
                      </div>

                      <Show
                        when={isCurrent()}
                        fallback={
                          <button
                            type="button"
                            class="workspace-menu-remove"
                            title="Remove from recent"
                            aria-label={`Remove ${item.name} from recent`}
                            onClick={(e) => {
                              e.stopPropagation();
                              void props.workspace.removeRecentWorkspace(
                                item.path,
                              );
                            }}
                          >
                            <CloseIcon size={11} />
                          </button>
                        }
                      >
                        <span class="workspace-menu-check">
                          <CheckIcon size={13} />
                        </span>
                      </Show>
                    </div>
                  );
                }}
              </For>
            </div>
            <div class="workspace-menu-sep" role="separator" />
          </Show>

          <button
            type="button"
            role="menuitem"
            class="workspace-menu-action"
            onClick={handleOpenFolder}
          >
            <FolderIcon size={14} />
            <span>Open folder…</span>
          </button>
        </div>
      </Show>
    </div>
  );
}
