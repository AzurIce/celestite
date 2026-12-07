import { createMemo, For, Show } from "solid-js";
import { isDocDirty, type WorkspaceState } from "../store/workspace";
import type { TabManager } from "./tabs";

interface StatusBarProps {
  tabs: TabManager;
  workspace: WorkspaceState;
}

export function StatusBar(props: StatusBarProps) {
  const activeDirty = createMemo<boolean | null>(() => {
    const doc = props.tabs.activeDoc();
    const provider = props.tabs.activeProvider();
    if (!doc || !provider) return null;
    if (provider.loadsText === false) return null;
    return isDocDirty(doc);
  });

  const isReadOnlyTab = createMemo(() => {
    const provider = props.tabs.activeProvider();
    return Boolean(provider && provider.loadsText === false);
  });

  const canSwitchEditor = createMemo(
    () => props.tabs.activeAvailableEditors().length > 1,
  );

  const themeLabel = () => {
    const mode = props.workspace.themeMode();
    if (mode === "system") return "System";
    if (mode === "light") return "Light";
    return "Dark";
  };

  return (
    <footer class="statusbar" aria-label="Editor status">
      <div class="statusbar-group">
        <Show
          when={activeDirty() !== null}
          fallback={
            <span class="status-item">
              {isReadOnlyTab() ? "Preview" : "Ready"}
            </span>
          }
        >
          <button
            type="button"
            class="status-btn"
            title="Save file (Ctrl/Cmd+S)"
            onClick={() => props.tabs.saveActiveTab()}
          >
            <span
              class={{
                "status-dot": true,
                "is-dirty": Boolean(activeDirty()),
              }}
            />
            <span>{activeDirty() ? "Unsaved" : "Saved"}</span>
          </button>
        </Show>
      </div>

      <div class="statusbar-group">
        <For each={props.tabs.statusItems()}>
          {(item) => (
            <Show
              when={item.onClick}
              fallback={
                <span class="status-item" title={item.title}>
                  {item.label}
                </span>
              }
            >
              {(handler) => (
                <button
                  type="button"
                  class="status-btn"
                  title={item.title}
                  onClick={() => handler()()}
                >
                  {item.label}
                </button>
              )}
            </Show>
          )}
        </For>

        <Show when={props.tabs.activeProvider()}>
          {(provider) => (
            <Show
              when={canSwitchEditor()}
              fallback={<span class="status-item">{provider().label}</span>}
            >
              <button
                type="button"
                class="status-btn"
                title="Switch editor view for this file"
                onClick={() => props.tabs.cycleActiveTabEditor()}
              >
                {provider().label}
              </button>
            </Show>
          )}
        </Show>

        <button
          type="button"
          class="status-btn"
          title="Switch theme (System / Light / Dark)"
          onClick={() => props.workspace.cycleTheme()}
        >
          {themeLabel()}
        </button>
      </div>
    </footer>
  );
}
