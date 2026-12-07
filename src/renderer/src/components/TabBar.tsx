import { For, Show } from "solid-js";
import { isDocDirty, type WorkspaceState } from "../store/workspace";
import { CloseIcon } from "./Icons";

interface TabBarProps {
  workspace: WorkspaceState;
}

export function TabBar(props: TabBarProps) {
  return (
    <header class="tabbar" role="tablist" aria-label="Open documents">
      <div class="tabs-scroll">
        <For each={props.workspace.openTabs()}>
          {(tabId) => {
            const doc = () =>
              props.workspace.documents.find((d) => d.id === tabId);
            const isActive = () => props.workspace.activeTabId() === tabId;
            const dirty = () => {
              const d = doc();
              return d ? isDocDirty(d) : false;
            };

            return (
              <Show when={doc()}>
                {(d) => (
                  <div
                    role="tab"
                    tabindex={isActive() ? 0 : -1}
                    aria-selected={isActive() ? "true" : "false"}
                    class={{ "tab-item": true, "is-active": isActive() }}
                    onClick={() => props.workspace.openDocument(tabId)}
                    onMouseDown={(e) => {
                      if (e.button === 1) {
                        e.preventDefault();
                        props.workspace.closeTab(tabId);
                      }
                    }}
                  >
                    <span class="tab-title">{d().name}</span>
                    <span class="tab-slot">
                      <Show when={dirty()}>
                        <span class="tab-dirty-dot" />
                      </Show>
                      <button
                        type="button"
                        class="tab-close"
                        title="Close tab (Ctrl/Cmd+W)"
                        aria-label={`Close ${d().name}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          props.workspace.closeTab(tabId);
                        }}
                      >
                        <CloseIcon />
                      </button>
                    </span>
                  </div>
                )}
              </Show>
            );
          }}
        </For>
      </div>
    </header>
  );
}
