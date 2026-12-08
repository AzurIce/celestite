import { createMemo, createSignal, For, Show } from "solid-js";
import { ContextMenu, type ContextMenuItem } from "../components/ContextMenu";
import { CloseIcon } from "../components/Icons";
import type { WorkspaceState } from "../store/workspace";
import { formatShortcut, withShortcutHint } from "./shortcuts";
import type { TabManager } from "./tabs";

interface TabBarProps {
  tabs: TabManager;
  workspace: WorkspaceState;
  onRequestCloseTabs: (tabIds: string[], afterClose: () => void) => void;
}

interface TabContextMenuState {
  x: number;
  y: number;
  tabId: string;
}

export function TabBar(props: TabBarProps) {
  const [menu, setMenu] = createSignal<TabContextMenuState | null>(null);

  const menuItems = createMemo<ContextMenuItem[]>(() => {
    const state = menu();
    if (!state) return [];

    const allTabs = props.tabs.tabs();
    const idx = allTabs.findIndex((t) => t.id === state.tabId);
    const target = idx === -1 ? undefined : allTabs[idx];
    if (!target) return [];

    const hasOthers = allTabs.length > 1;
    const hasRight = idx < allTabs.length - 1;
    const hasSaved = allTabs.some((t) => !props.tabs.isTabDirty(t));

    const items: ContextMenuItem[] = [];
    if (target.preview) {
      items.push({
        id: "keep-open",
        label: "Keep open",
        onSelect: () => props.tabs.pinTab(target.id),
      });
    }

    items.push(
      {
        id: "close",
        label: "Close",
        shortcut:
          formatShortcut(props.workspace.settings().shortcuts.closeTab) ||
          undefined,
        separatorBefore: target.preview,
        onSelect: () =>
          props.onRequestCloseTabs([target.id], () =>
            props.tabs.closeTab(target.id),
          ),
      },
      {
        id: "close-others",
        label: "Close others",
        disabled: !hasOthers,
        onSelect: () => {
          const closing = allTabs
            .filter((t) => t.id !== target.id)
            .map((t) => t.id);
          props.onRequestCloseTabs(closing, () =>
            props.tabs.closeOtherTabs(target.id),
          );
        },
      },
      {
        id: "close-right",
        label: "Close to the right",
        disabled: !hasRight,
        onSelect: () => {
          const closing = allTabs.slice(idx + 1).map((t) => t.id);
          props.onRequestCloseTabs(closing, () =>
            props.tabs.closeTabsToRight(target.id),
          );
        },
      },
      {
        id: "close-saved",
        label: "Close saved",
        separatorBefore: true,
        disabled: !hasSaved,
        onSelect: () => props.tabs.closeSavedTabs(),
      },
      {
        id: "close-all",
        label: "Close all",
        onSelect: () => {
          const closing = allTabs.map((t) => t.id);
          props.onRequestCloseTabs(closing, () => props.tabs.closeAllTabs());
        },
      },
    );

    return items;
  });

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
                    class={{
                      "tab-item": true,
                      "is-active": isActive(),
                      "is-preview": tab.preview,
                    }}
                    onClick={() => props.tabs.activateTab(tab.id)}
                    onDblClick={() => props.tabs.pinTab(tab.id)}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      setMenu({ x: e.clientX, y: e.clientY, tabId: tab.id });
                    }}
                    onMouseDown={(e) => {
                      if (e.button === 1) {
                        e.preventDefault();
                        props.onRequestCloseTabs([tab.id], () =>
                          props.tabs.closeTab(tab.id),
                        );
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
                        title={withShortcutHint(
                          "Close tab",
                          props.workspace.settings().shortcuts.closeTab,
                        )}
                        aria-label={`Close ${d().name}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          props.onRequestCloseTabs([tab.id], () =>
                            props.tabs.closeTab(tab.id),
                          );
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

      <Show when={menu()}>
        {(state) => (
          <ContextMenu
            x={state().x}
            y={state().y}
            items={menuItems()}
            onClose={() => setMenu(null)}
          />
        )}
      </Show>
    </header>
  );
}
