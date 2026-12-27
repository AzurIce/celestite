import { createMemo, createSignal, For, onSettled, Show } from "solid-js";
import { ContextMenu, type ContextMenuItem } from "../components/ContextMenu";
import { CloseIcon, SplitRightIcon } from "../components/Icons";
import { getDocPath, type WorkspaceState } from "../store/workspace";
import { createFilePathMenuItems } from "./fileActions";
import { formatShortcut, withShortcutHint } from "./shortcuts";
import { TAB_DRAG_MIME, type TabManager } from "./tabs";

interface TabBarProps {
  paneId: string;
  isTopEdge: boolean;
  tabs: TabManager;
  workspace: WorkspaceState;
  onRequestCloseTabs: (tabIds: string[], afterClose: () => void) => void;
}

interface TabContextMenuState {
  x: number;
  y: number;
  tabId: string;
}

const EDGE_SCROLL_ZONE = 28;
const EDGE_SCROLL_MAX_SPEED = 10;

export function TabBar(props: TabBarProps) {
  const [menu, setMenu] = createSignal<TabContextMenuState | null>(null);

  let scrollEl: HTMLDivElement | undefined;
  let scrollRaf: number | null = null;
  let scrollVelocity = 0;

  const stopEdgeScroll = () => {
    scrollVelocity = 0;
    if (scrollRaf !== null) {
      cancelAnimationFrame(scrollRaf);
      scrollRaf = null;
    }
  };

  const runEdgeScroll = () => {
    if (!scrollEl || scrollVelocity === 0) {
      scrollRaf = null;
      return;
    }
    scrollEl.scrollLeft += scrollVelocity;
    scrollRaf = requestAnimationFrame(runEdgeScroll);
  };

  const updateEdgeScroll = (clientX: number) => {
    if (!scrollEl || scrollEl.scrollWidth <= scrollEl.clientWidth) {
      stopEdgeScroll();
      return;
    }
    const rect = scrollEl.getBoundingClientRect();
    const distLeft = clientX - rect.left;
    const distRight = rect.right - clientX;

    if (distLeft >= 0 && distLeft < EDGE_SCROLL_ZONE) {
      const ratio = 1 - distLeft / EDGE_SCROLL_ZONE;
      scrollVelocity = -Math.max(2, Math.round(ratio * EDGE_SCROLL_MAX_SPEED));
      if (scrollRaf === null) scrollRaf = requestAnimationFrame(runEdgeScroll);
    } else if (distRight >= 0 && distRight < EDGE_SCROLL_ZONE) {
      const ratio = 1 - distRight / EDGE_SCROLL_ZONE;
      scrollVelocity = Math.max(2, Math.round(ratio * EDGE_SCROLL_MAX_SPEED));
      if (scrollRaf === null) scrollRaf = requestAnimationFrame(runEdgeScroll);
    } else {
      stopEdgeScroll();
    }
  };

  onSettled(() => () => stopEdgeScroll());

  const pane = () => props.tabs.getPane(props.paneId);
  const paneTabs = () => pane()?.tabs ?? [];
  const paneActiveTabId = () => pane()?.activeTabId ?? null;
  const isPaneActive = () => props.tabs.activePaneId() === props.paneId;

  const activeDropInsertIndex = (): number | null => {
    const target = props.tabs.dropTarget();
    if (target?.kind === "tabbar" && target.paneId === props.paneId) {
      return target.insertIndex;
    }
    return null;
  };

  /** Returns true if inserting at `insertIndex` is a no-op reorder in the same pane. */
  const isNoOpSamePaneIndex = (insertIndex: number): boolean => {
    const dragged = props.tabs.draggingTab();
    if (!dragged || dragged.sourcePaneId !== props.paneId) return false;
    const fromIdx = paneTabs().findIndex((t) => t.id === dragged.tabId);
    if (fromIdx === -1) return false;
    return insertIndex === fromIdx || insertIndex === fromIdx + 1;
  };

  const setTabBarDropTarget = (insertIndex: number) => {
    if (isNoOpSamePaneIndex(insertIndex)) {
      const current = props.tabs.dropTarget();
      if (current?.kind === "tabbar" && current.paneId === props.paneId) {
        props.tabs.setDropTarget(null);
      }
      return;
    }
    const current = props.tabs.dropTarget();
    if (
      current?.kind !== "tabbar" ||
      current.paneId !== props.paneId ||
      current.insertIndex !== insertIndex
    ) {
      props.tabs.setDropTarget({
        kind: "tabbar",
        paneId: props.paneId,
        insertIndex,
      });
    }
  };

  const handleTabScrollDragOver = (e: DragEvent) => {
    if (!props.tabs.isDraggingAnything()) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
    updateEdgeScroll(e.clientX);
    setTabBarDropTarget(paneTabs().length);
  };

  const handleTabScrollDragLeave = (e: DragEvent) => {
    const related = e.relatedTarget as Node | null;
    if (related && (e.currentTarget as HTMLElement).contains(related)) {
      return;
    }
    stopEdgeScroll();
    const current = props.tabs.dropTarget();
    if (current?.kind === "tabbar" && current.paneId === props.paneId) {
      props.tabs.setDropTarget(null);
    }
  };

  const handleTabScrollDrop = (e: DragEvent) => {
    if (!props.tabs.isDraggingAnything()) return;
    e.preventDefault();
    e.stopPropagation();
    stopEdgeScroll();
    props.tabs.commitDrop({
      kind: "tabbar",
      paneId: props.paneId,
      insertIndex: paneTabs().length,
    });
  };

  const menuItems = createMemo<ContextMenuItem[]>(() => {
    const state = menu();
    if (!state) return [];

    const allPaneTabs = paneTabs();
    const idx = allPaneTabs.findIndex((t) => t.id === state.tabId);
    const target = idx === -1 ? undefined : allPaneTabs[idx];
    if (!target) return [];

    const hasOthers = allPaneTabs.length > 1;
    const hasRight = idx < allPaneTabs.length - 1;
    const hasSaved = allPaneTabs.some((t) => !props.tabs.isTabDirty(t));

    const items: ContextMenuItem[] = [];
    if (target.preview) {
      items.push({
        id: "keep-open",
        label: "Keep open",
        onSelect: () => props.tabs.pinTab(target.id),
      });
    }

    const targetDoc = props.workspace.getDocument(target.target.docId);
    const targetRelPath =
      targetDoc && !targetDoc.virtualUri ? getDocPath(targetDoc) : "";
    const filePathItems = targetRelPath
      ? createFilePathMenuItems({
          rootPath: props.workspace.rootPath(),
          relPath: targetRelPath,
          kind: "file",
          separatorBefore: true,
        })
      : [];

    items.push(
      {
        id: "split-right",
        label: "Split right",
        separatorBefore: target.preview,
        onSelect: () => props.tabs.splitTab(props.paneId, target.id, "right"),
      },
      {
        id: "split-down",
        label: "Split down",
        onSelect: () => props.tabs.splitTab(props.paneId, target.id, "bottom"),
      },
      ...filePathItems,
      {
        id: "close",
        label: "Close",
        shortcut:
          formatShortcut(props.workspace.settings().shortcuts.closeTab) ||
          undefined,
        separatorBefore: true,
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
          const closing = allPaneTabs
            .filter((t) => t.id !== target.id)
            .map((t) => t.id);
          props.onRequestCloseTabs(closing, () =>
            props.tabs.closeOtherTabs(target.id, props.paneId),
          );
        },
      },
      {
        id: "close-right",
        label: "Close to the right",
        disabled: !hasRight,
        onSelect: () => {
          const closing = allPaneTabs.slice(idx + 1).map((t) => t.id);
          props.onRequestCloseTabs(closing, () =>
            props.tabs.closeTabsToRight(target.id, props.paneId),
          );
        },
      },
      {
        id: "close-saved",
        label: "Close saved",
        separatorBefore: true,
        disabled: !hasSaved,
        onSelect: () => props.tabs.closeSavedTabs(props.paneId),
      },
      {
        id: "close-all",
        label: "Close all",
        onSelect: () => {
          const closing = allPaneTabs.map((t) => t.id);
          props.onRequestCloseTabs(closing, () =>
            props.tabs.closeAllTabs(props.paneId),
          );
        },
      },
    );

    return items;
  });

  const handleQuickSplit = (e: MouseEvent) => {
    const activeId = paneActiveTabId();
    if (!activeId) return;
    props.tabs.splitTab(props.paneId, activeId, e.altKey ? "bottom" : "right");
  };

  return (
    <header
      class={{
        tabbar: true,
        "is-top-edge": props.isTopEdge,
        "is-pane-active": isPaneActive(),
      }}
      data-tabbar-pane-id={props.paneId}
      role="tablist"
      aria-label="Open tabs"
    >
      <div
        ref={(el) => {
          scrollEl = el;
        }}
        class="tabs-scroll"
        onDragOver={handleTabScrollDragOver}
        onDragLeave={handleTabScrollDragLeave}
        onDrop={handleTabScrollDrop}
      >
        <For each={paneTabs()}>
          {(tab, index) => {
            const doc = () => props.workspace.getDocument(tab.target.docId);
            const isActive = () => paneActiveTabId() === tab.id;
            const dirty = () => props.tabs.isTabDirty(tab);
            const isDragging = () => props.tabs.draggingTab()?.tabId === tab.id;
            const dropBefore = () => activeDropInsertIndex() === index();
            const dropAfter = () =>
              index() === paneTabs().length - 1 &&
              activeDropInsertIndex() === paneTabs().length;
            const viewLabel = () => props.tabs.getProviderLabel(tab.editorId);
            const showViewBadge = () =>
              Boolean(
                viewLabel() &&
                props.tabs.multiViewDocIds().has(tab.target.docId),
              );

            return (
              <Show when={doc()}>
                {(d) => {
                  const tabTooltip = () => {
                    const label = showViewBadge() ? viewLabel() : undefined;
                    if (d().deletedOnDisk) {
                      return label
                        ? `${getDocPath(d())} · ${label} (deleted on disk)`
                        : `${getDocPath(d())} (deleted on disk)`;
                    }
                    return label ? `${getDocPath(d())} · ${label}` : undefined;
                  };

                  return (
                    <div
                      role="tab"
                      tabindex={isActive() ? 0 : -1}
                      aria-selected={isActive() ? "true" : "false"}
                      draggable="true"
                      data-editor-id={tab.editorId}
                      class={{
                        "tab-item": true,
                        "is-active": isActive(),
                        "is-dirty": dirty(),
                        "is-deleted": Boolean(d().deletedOnDisk),
                        "is-preview": tab.preview,
                        "is-dragging": isDragging(),
                        "is-drop-before": dropBefore(),
                        "is-drop-after": dropAfter(),
                        "has-view-badge": showViewBadge(),
                      }}
                      title={tabTooltip()}
                      onClick={() =>
                        props.tabs.activateTab(tab.id, props.paneId)
                      }
                      onDblClick={() => props.tabs.pinTab(tab.id)}
                      onContextMenu={(e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        props.tabs.focusPane(props.paneId);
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
                      onDragStart={(e) => {
                        const targetEl = e.target as HTMLElement | null;
                        if (targetEl?.closest(".tab-close")) {
                          e.preventDefault();
                          return;
                        }
                        e.stopPropagation();
                        // Only set custom MIME — never text/plain so CodeMirror won't accept it as text drop
                        e.dataTransfer?.setData(
                          TAB_DRAG_MIME,
                          JSON.stringify({
                            sourcePaneId: props.paneId,
                            tabId: tab.id,
                          }),
                        );
                        if (e.dataTransfer) {
                          e.dataTransfer.effectAllowed = "move";
                        }
                        props.tabs.startDragTab(props.paneId, tab.id);
                      }}
                      onDragOver={(e) => {
                        if (!props.tabs.isDraggingAnything()) return;
                        e.preventDefault();
                        e.stopPropagation();
                        if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
                        updateEdgeScroll(e.clientX);
                        const rect = (
                          e.currentTarget as HTMLElement
                        ).getBoundingClientRect();
                        const isLeftHalf =
                          e.clientX < rect.left + rect.width / 2;
                        setTabBarDropTarget(isLeftHalf ? index() : index() + 1);
                      }}
                      onDrop={(e) => {
                        if (!props.tabs.isDraggingAnything()) return;
                        e.preventDefault();
                        e.stopPropagation();
                        stopEdgeScroll();
                        const rect = (
                          e.currentTarget as HTMLElement
                        ).getBoundingClientRect();
                        const isLeftHalf =
                          e.clientX < rect.left + rect.width / 2;
                        props.tabs.commitDrop({
                          kind: "tabbar",
                          paneId: props.paneId,
                          insertIndex: isLeftHalf ? index() : index() + 1,
                        });
                      }}
                      onDragEnd={() => {
                        stopEdgeScroll();
                        props.tabs.endAllDrags();
                      }}
                    >
                      <span class="tab-title">{d().name}</span>
                      <Show when={showViewBadge()}>
                        <span class="tab-view-badge">{viewLabel()}</span>
                      </Show>
                      <span class="tab-slot">
                        <Show when={dirty()}>
                          <span class="tab-dirty-dot" />
                        </Show>
                        <button
                          type="button"
                          class="tab-close"
                          draggable="false"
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
                  );
                }}
              </Show>
            );
          }}
        </For>
      </div>

      <Show when={paneTabs().length > 0}>
        <div class="tabbar-actions">
          <button
            type="button"
            class="icon-btn tabbar-action-btn"
            title="Split editor right (Alt+Click to split down)"
            aria-label="Split editor right"
            onClick={handleQuickSplit}
          >
            <SplitRightIcon size={14} />
          </button>
        </div>
      </Show>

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
