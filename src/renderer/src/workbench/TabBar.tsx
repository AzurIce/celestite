import { For, Show } from "solid-js";
import { CloseIcon } from "../components/Icons";
import type { WorkspaceState } from "../store/workspace";
import type { TabManager } from "./tabs";

interface TabBarProps {
  tabs: TabManager;
  workspace: WorkspaceState;
}

export function TabBar(props: TabBarProps) {
  return (
    <header class="tabbar" role="tablist" aria-label="Open tabs">
      <div class="tabs-scroll">
        <For each={props.tabs.tabs()}>
          {(tab) => {
            const doc = () => props.workspace.getDocument(tab.target.docId);
            const isActive = () => props.tabs.activeTabId() === tab.id;
            const dirty = () => props.tabs.isTabDirty(tab);

            return (
              <Show when={doc()}>
                {(d) => (
                  <div
                    role="tab"
                    tabindex={isActive() ? 0 : -1}
                    aria-selected={isActive() ? "true" : "false"}
                    class={{ "tab-item": true, "is-active": isActive() }}
                    onClick={() => props.tabs.activateTab(tab.id)}
                    onMouseDown={(e) => {
                      if (e.button === 1) {
                        e.preventDefault();
                        props.tabs.closeTab(tab.id);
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
                          props.tabs.closeTab(tab.id);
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
