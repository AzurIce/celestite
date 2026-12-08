import {
  createEffect,
  createMemo,
  createSignal,
  For,
  onSettled,
  Show,
} from "solid-js";
import {
  getBaseName,
  type ResolvedScope,
  type ScopeTreeNode,
  type WorkspaceState,
} from "../store/workspace";
import { ContextMenu, type ContextMenuItem } from "./ContextMenu";
import {
  ChevronDownIcon,
  ChevronRightIcon,
  FolderIcon,
  PlusIcon,
  ScopePillsIcon,
  ScopeTreeIcon,
} from "./Icons";

const SCOPE_DRAG_MIME = "application/x-celestite-scope";

interface ScopeBarProps {
  workspace: WorkspaceState;
}

interface ScopeContextMenuState {
  x: number;
  y: number;
  scope: ResolvedScope;
}

interface DraggedScopeInfo {
  id: string;
  parentId: string | null;
}

interface ScopeDropIndicator {
  targetId: string;
  position: "before" | "after";
}

function ScopeRenameInput(props: {
  initialValue: string;
  className?: string;
  onCommit: (name: string) => void;
  onCancel: () => void;
}) {
  let inputEl: HTMLInputElement | undefined;
  let settled = false;

  onSettled(() => {
    inputEl?.focus();
    inputEl?.select();
  });

  const commit = () => {
    if (settled) return;
    settled = true;
    const value = (inputEl?.value ?? "").trim();
    if (!value) {
      props.onCancel();
      return;
    }
    props.onCommit(value);
  };

  const cancel = () => {
    if (settled) return;
    settled = true;
    props.onCancel();
  };

  return (
    <input
      ref={(el) => {
        inputEl = el;
      }}
      type="text"
      class={props.className ?? "scope-rename-input"}
      value={props.initialValue}
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Enter") {
          e.preventDefault();
          commit();
        } else if (e.key === "Escape") {
          e.preventDefault();
          cancel();
        }
      }}
      onBlur={() => commit()}
    />
  );
}

function ScopeTreeLabel(props: { scope: ResolvedScope; relativePath: string }) {
  const isCustomAlias = () =>
    !props.scope.isRoot && props.scope.name !== getBaseName(props.scope.path);

  const pathParts = createMemo(() => {
    const rel = props.relativePath;
    const slash = rel.lastIndexOf("/");
    return {
      prefix: slash >= 0 ? rel.slice(0, slash + 1) : "",
      leaf: slash >= 0 ? rel.slice(slash + 1) : rel,
    };
  });

  return (
    <span class="scope-tree-label">
      <Show when={!props.scope.isRoot} fallback={props.scope.name}>
        <Show
          when={!isCustomAlias()}
          fallback={
            <>
              <span class="scope-tree-path-leaf">{props.scope.name}</span>
              <span class="scope-tree-path-hint">{props.relativePath}</span>
            </>
          }
        >
          <Show when={pathParts().prefix}>
            <span class="scope-tree-path-prefix">{pathParts().prefix}</span>
          </Show>
          <span class="scope-tree-path-leaf">{pathParts().leaf}</span>
        </Show>
      </Show>
    </span>
  );
}

interface ScopeTreeBranchProps {
  nodes: readonly ScopeTreeNode[];
  depth: number;
  workspace: WorkspaceState;
  collapsedNodes: ReadonlySet<string>;
  renamingId: string | null;
  dragging: DraggedScopeInfo | null;
  dropIndicator: ScopeDropIndicator | null;
  onToggleCollapse: (scopeId: string) => void;
  onStartRename: (scopeId: string) => void;
  onCommitRename: (scopeId: string, name: string) => void;
  onCancelRename: () => void;
  onContextMenu: (scope: ResolvedScope, e: MouseEvent) => void;
  onDragStartNode: (info: DraggedScopeInfo, e: DragEvent) => void;
  onDragOverNode: (node: ScopeTreeNode, e: DragEvent) => void;
  onDropNode: (node: ScopeTreeNode, e: DragEvent) => void;
  onDragEndNode: () => void;
}

function ScopeTreeBranch(props: ScopeTreeBranchProps) {
  return (
    <div class="scope-tree-group" role={props.depth === 0 ? "tree" : "group"}>
      <For each={props.nodes}>
        {(node) => {
          const scope = () => node.scope;
          const hasChildren = () => node.children.length > 0;
          const isCollapsed = () => props.collapsedNodes.has(scope().id);
          const isActive = () =>
            scope().path === props.workspace.activeScopePath();
          const isRenaming = () => props.renamingId === scope().id;
          const isDragging = () => props.dragging?.id === scope().id;
          const dropPos = () =>
            props.dropIndicator?.targetId === scope().id
              ? props.dropIndicator.position
              : null;

          return (
            <div class="scope-tree-node">
              <div
                class={{
                  "scope-tree-row": true,
                  "is-active": isActive(),
                  "is-root": scope().isRoot,
                  "is-dragging": isDragging(),
                  "is-drop-before": dropPos() === "before",
                  "is-drop-after": dropPos() === "after",
                }}
                style={{ "padding-left": `${6 + props.depth * 14}px` }}
                role="treeitem"
                aria-selected={isActive() ? "true" : "false"}
                aria-expanded={
                  hasChildren() ? (isCollapsed() ? "false" : "true") : undefined
                }
                title={
                  scope().isRoot
                    ? `${props.workspace.workspaceName()} (Vault root)`
                    : `${scope().name} (${scope().path})`
                }
                draggable={!scope().isRoot && !isRenaming() ? "true" : "false"}
                onClick={() => props.workspace.setActiveScope(scope().path)}
                onDblClick={() => {
                  if (!scope().isRoot) props.onStartRename(scope().id);
                }}
                onContextMenu={(e) => {
                  if (scope().isRoot) return;
                  e.preventDefault();
                  e.stopPropagation();
                  props.onContextMenu(scope(), e);
                }}
                onDragStart={(e) => {
                  if (scope().isRoot) return;
                  props.onDragStartNode(
                    { id: scope().id, parentId: node.parentId },
                    e,
                  );
                }}
                onDragOver={(e) => props.onDragOverNode(node, e)}
                onDrop={(e) => props.onDropNode(node, e)}
                onDragEnd={() => props.onDragEndNode()}
              >
                <span class="scope-tree-chevron-slot">
                  <Show when={hasChildren()}>
                    <button
                      type="button"
                      class="scope-tree-chevron-btn"
                      aria-label={
                        isCollapsed() ? "Expand scope" : "Collapse scope"
                      }
                      onClick={(e) => {
                        e.stopPropagation();
                        props.onToggleCollapse(scope().id);
                      }}
                    >
                      <Show
                        when={!isCollapsed()}
                        fallback={<ChevronRightIcon size={11} />}
                      >
                        <ChevronDownIcon size={11} />
                      </Show>
                    </button>
                  </Show>
                </span>

                <span
                  class={{
                    "scope-tree-dot": true,
                    "is-active": isActive(),
                    "is-root": scope().isRoot,
                  }}
                />

                <Show
                  when={!isRenaming()}
                  fallback={
                    <ScopeRenameInput
                      initialValue={scope().name}
                      className="scope-tree-rename-input"
                      onCommit={(name) =>
                        props.onCommitRename(scope().id, name)
                      }
                      onCancel={props.onCancelRename}
                    />
                  }
                >
                  <ScopeTreeLabel
                    scope={scope()}
                    relativePath={node.relativePath}
                  />
                </Show>
              </div>

              <Show when={hasChildren() && !isCollapsed()}>
                <div class="scope-tree-children">
                  <span
                    class="scope-tree-guide"
                    style={{ left: `${12 + props.depth * 14}px` }}
                  />
                  <ScopeTreeBranch
                    nodes={node.children}
                    depth={props.depth + 1}
                    workspace={props.workspace}
                    collapsedNodes={props.collapsedNodes}
                    renamingId={props.renamingId}
                    dragging={props.dragging}
                    dropIndicator={props.dropIndicator}
                    onToggleCollapse={props.onToggleCollapse}
                    onStartRename={props.onStartRename}
                    onCommitRename={props.onCommitRename}
                    onCancelRename={props.onCancelRename}
                    onContextMenu={props.onContextMenu}
                    onDragStartNode={props.onDragStartNode}
                    onDragOverNode={props.onDragOverNode}
                    onDropNode={props.onDropNode}
                    onDragEndNode={props.onDragEndNode}
                  />
                </div>
              </Show>
            </div>
          );
        }}
      </For>
    </div>
  );
}

export function ScopeBar(props: ScopeBarProps) {
  const [pickerOpen, setPickerOpen] = createSignal(false);
  const [filterText, setFilterText] = createSignal("");
  const [renamingId, setRenamingId] = createSignal<string | null>(null);
  const [contextMenu, setContextMenu] =
    createSignal<ScopeContextMenuState | null>(null);
  const [collapsedNodes, setCollapsedNodes] = createSignal<Set<string>>(
    new Set(),
  );
  const [dragging, setDragging] = createSignal<DraggedScopeInfo | null>(null);
  const [dropIndicator, setDropIndicator] =
    createSignal<ScopeDropIndicator | null>(null);

  let barEl: HTMLDivElement | undefined;
  let listEl: HTMLDivElement | undefined;
  let filterInputEl: HTMLInputElement | undefined;

  const isTreeMode = () => props.workspace.scopeViewMode() === "tree";
  const treeSectionCollapsed = () => props.workspace.scopeTreeCollapsed();

  createEffect(
    () => pickerOpen(),
    (isOpen) => {
      if (!isOpen) {
        setFilterText("");
        return;
      }
      queueMicrotask(() => filterInputEl?.focus());
      const onMouseDown = (e: MouseEvent) => {
        if (barEl && !barEl.contains(e.target as Node)) {
          setPickerOpen(false);
        }
      };
      const onKeyDown = (e: KeyboardEvent) => {
        if (e.key === "Escape") {
          e.preventDefault();
          setPickerOpen(false);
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

  // Reset transient UI when switching vaults
  createEffect(
    () => props.workspace.rootPath(),
    () => {
      setPickerOpen(false);
      setRenamingId(null);
      setContextMenu(null);
      setCollapsedNodes(new Set<string>());
      setDragging(null);
      setDropIndicator(null);
    },
    { defer: true },
  );

  const pinnedPaths = createMemo(
    () => new Set(props.workspace.scopes().map((s) => s.path)),
  );

  const candidateFolders = createMemo(() => {
    const showHidden = props.workspace.settings().showHiddenFiles;
    const pinned = pinnedPaths();
    const q = filterText().trim().toLowerCase();

    return props.workspace
      .folders()
      .filter((folderPath) => {
        if (!folderPath || pinned.has(folderPath)) return false;
        if (
          !showHidden &&
          folderPath.split("/").some((seg) => seg.startsWith("."))
        ) {
          return false;
        }
        if (q && !folderPath.toLowerCase().includes(q)) return false;
        return true;
      })
      .sort((a, b) => a.localeCompare(b));
  });

  const handlePickFolder = (folderPath: string) => {
    setPickerOpen(false);
    void props.workspace.addScope(folderPath, undefined, true);
  };

  const toggleNodeCollapse = (scopeId: string) => {
    setCollapsedNodes((prev) => {
      const next = new Set(prev);
      if (next.has(scopeId)) {
        next.delete(scopeId);
      } else {
        next.add(scopeId);
      }
      return next;
    });
  };

  const clearDrag = () => {
    setDragging(null);
    setDropIndicator(null);
  };

  const handleStartDrag = (info: DraggedScopeInfo, e: DragEvent) => {
    e.stopPropagation();
    e.dataTransfer?.setData(SCOPE_DRAG_MIME, info.id);
    e.dataTransfer?.setData("text/plain", info.id);
    if (e.dataTransfer) e.dataTransfer.effectAllowed = "move";
    setDragging(info);
  };

  const handlePillDragOver = (scope: ResolvedScope, e: DragEvent) => {
    const active = dragging();
    if (!active || scope.isRoot || active.id === scope.id) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const position =
      e.clientX < rect.left + rect.width / 2 ? "before" : "after";
    setDropIndicator({ targetId: scope.id, position });
  };

  const handlePillDrop = (scope: ResolvedScope, e: DragEvent) => {
    const active = dragging();
    if (!active || scope.isRoot || active.id === scope.id) return;
    e.preventDefault();
    e.stopPropagation();
    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const position =
      e.clientX < rect.left + rect.width / 2 ? "before" : "after";
    void props.workspace.reorderScope(active.id, scope.id, position);
    clearDrag();
  };

  const handleTreeDragOver = (node: ScopeTreeNode, e: DragEvent) => {
    const active = dragging();
    if (!active || node.scope.isRoot || active.id === node.scope.id) return;
    // Tree nesting is derived from real folder paths; only siblings can reorder
    if (active.parentId !== node.parentId) {
      if (e.dataTransfer) e.dataTransfer.dropEffect = "none";
      if (dropIndicator()?.targetId === node.scope.id) {
        setDropIndicator(null);
      }
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const position =
      e.clientY < rect.top + rect.height / 2 ? "before" : "after";
    setDropIndicator({ targetId: node.scope.id, position });
  };

  const handleTreeDrop = (node: ScopeTreeNode, e: DragEvent) => {
    const active = dragging();
    if (
      !active ||
      node.scope.isRoot ||
      active.id === node.scope.id ||
      active.parentId !== node.parentId
    ) {
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const position =
      e.clientY < rect.top + rect.height / 2 ? "before" : "after";
    void props.workspace.reorderScope(active.id, node.scope.id, position);
    clearDrag();
  };

  const contextMenuItems = (): ContextMenuItem[] => {
    const menu = contextMenu();
    if (!menu || menu.scope.isRoot) return [];
    const target = menu.scope;
    return [
      {
        id: "rename-scope",
        label: "Rename scope",
        onSelect: () => setRenamingId(target.id),
      },
      {
        id: "remove-scope",
        label: "Remove scope",
        separatorBefore: true,
        onSelect: () => void props.workspace.removeScope(target.id),
      },
    ];
  };

  const renderModeToggleAndAdd = () => (
    <div class="scope-actions">
      <button
        type="button"
        class="scope-action-btn"
        title={isTreeMode() ? "Switch to scope bar" : "Switch to scope tree"}
        aria-label={
          isTreeMode() ? "Switch to scope bar" : "Switch to scope tree"
        }
        onClick={() => props.workspace.toggleScopeViewMode()}
      >
        <Show when={isTreeMode()} fallback={<ScopeTreeIcon size={12} />}>
          <ScopePillsIcon size={12} />
        </Show>
      </button>

      <button
        type="button"
        class={{ "scope-action-btn": true, "is-open": pickerOpen() }}
        title="Add scope"
        aria-label="Add scope"
        aria-haspopup="menu"
        aria-expanded={pickerOpen() ? "true" : "false"}
        onClick={() => setPickerOpen((v) => !v)}
      >
        <PlusIcon size={12} />
      </button>
    </div>
  );

  return (
    <div
      ref={(el) => {
        barEl = el;
      }}
      class={{
        "scope-bar": true,
        "is-tree": isTreeMode(),
      }}
      onDragLeave={(e) => {
        const related = e.relatedTarget as Node | null;
        if (related && barEl?.contains(related)) return;
        setDropIndicator(null);
      }}
    >
      <Show
        when={isTreeMode()}
        fallback={
          <div class="scope-pills-row">
            <div
              ref={(el) => {
                listEl = el;
              }}
              class="scope-bar-list"
              role="tablist"
              aria-label="Vault scopes"
              onWheel={(e) => {
                if (!listEl) return;
                if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
                  listEl.scrollLeft += e.deltaY;
                }
              }}
            >
              <For each={props.workspace.scopes()}>
                {(scope) => {
                  const isActive = () =>
                    scope.path === props.workspace.activeScopePath();
                  const isRenaming = () => renamingId() === scope.id;
                  const isDragging = () => dragging()?.id === scope.id;
                  const dropPos = () =>
                    dropIndicator()?.targetId === scope.id
                      ? dropIndicator()!.position
                      : null;

                  return (
                    <Show
                      when={!isRenaming()}
                      fallback={
                        <div class="scope-pill is-editing">
                          <ScopeRenameInput
                            initialValue={scope.name}
                            onCommit={(name) => {
                              setRenamingId(null);
                              void props.workspace.renameScope(scope.id, name);
                            }}
                            onCancel={() => setRenamingId(null)}
                          />
                        </div>
                      }
                    >
                      <button
                        type="button"
                        role="tab"
                        aria-selected={isActive() ? "true" : "false"}
                        class={{
                          "scope-pill": true,
                          "is-active": isActive(),
                          "is-dragging": isDragging(),
                          "is-drop-before": dropPos() === "before",
                          "is-drop-after": dropPos() === "after",
                        }}
                        title={
                          scope.isRoot
                            ? `${props.workspace.workspaceName()} (Vault root)`
                            : `${scope.name} (${scope.path}) — drag to reorder`
                        }
                        draggable={!scope.isRoot ? "true" : "false"}
                        onClick={() =>
                          props.workspace.setActiveScope(scope.path)
                        }
                        onDblClick={() => {
                          if (!scope.isRoot) setRenamingId(scope.id);
                        }}
                        onContextMenu={(e) => {
                          if (scope.isRoot) return;
                          e.preventDefault();
                          e.stopPropagation();
                          setContextMenu({ x: e.clientX, y: e.clientY, scope });
                        }}
                        onDragStart={(e) => {
                          if (scope.isRoot) return;
                          handleStartDrag({ id: scope.id, parentId: null }, e);
                        }}
                        onDragOver={(e) => handlePillDragOver(scope, e)}
                        onDrop={(e) => handlePillDrop(scope, e)}
                        onDragEnd={() => clearDrag()}
                      >
                        <span class="scope-pill-label">{scope.name}</span>
                      </button>
                    </Show>
                  );
                }}
              </For>
            </div>

            {renderModeToggleAndAdd()}
          </div>
        }
      >
        <div class="scope-tree-section">
          <div class="scope-tree-header">
            <button
              type="button"
              class="scope-tree-toggle"
              aria-expanded={treeSectionCollapsed() ? "false" : "true"}
              onClick={() => props.workspace.toggleScopeTreeCollapsed()}
            >
              <span class="scope-tree-toggle-icon">
                <Show
                  when={!treeSectionCollapsed()}
                  fallback={<ChevronRightIcon size={11} />}
                >
                  <ChevronDownIcon size={11} />
                </Show>
              </span>
              <span class="scope-tree-title">Scopes</span>
              <Show
                when={
                  treeSectionCollapsed() &&
                  props.workspace.activeScopePath() !== ""
                }
              >
                <span class="scope-tree-collapsed-badge">
                  {props.workspace.activeScope().name}
                </span>
              </Show>
            </button>

            {renderModeToggleAndAdd()}
          </div>

          <Show when={!treeSectionCollapsed()}>
            <div class="scope-tree-body">
              <ScopeTreeBranch
                nodes={props.workspace.scopeTree()}
                depth={0}
                workspace={props.workspace}
                collapsedNodes={collapsedNodes()}
                renamingId={renamingId()}
                dragging={dragging()}
                dropIndicator={dropIndicator()}
                onToggleCollapse={toggleNodeCollapse}
                onStartRename={(id) => setRenamingId(id)}
                onCommitRename={(id, name) => {
                  setRenamingId(null);
                  void props.workspace.renameScope(id, name);
                }}
                onCancelRename={() => setRenamingId(null)}
                onContextMenu={(scope, e) =>
                  setContextMenu({ x: e.clientX, y: e.clientY, scope })
                }
                onDragStartNode={handleStartDrag}
                onDragOverNode={handleTreeDragOver}
                onDropNode={handleTreeDrop}
                onDragEndNode={clearDrag}
              />
            </div>
          </Show>
        </div>
      </Show>

      <Show when={pickerOpen()}>
        <div class="scope-picker" role="menu" aria-label="Add scope">
          <input
            ref={(el) => {
              filterInputEl = el;
            }}
            type="text"
            class="scope-picker-input"
            placeholder="Filter folders…"
            value={filterText()}
            onInput={(e) => setFilterText(e.currentTarget.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                const first = candidateFolders()[0];
                if (first) {
                  e.preventDefault();
                  handlePickFolder(first);
                }
              }
            }}
          />

          <div class="scope-picker-list">
            <Show
              when={candidateFolders().length > 0}
              fallback={
                <div class="scope-picker-empty">
                  {filterText().trim()
                    ? "No matching folders"
                    : "No unpinned folders here — expand a folder or right-click any folder to pin as scope"}
                </div>
              }
            >
              <For each={candidateFolders()}>
                {(folderPath) => (
                  <button
                    type="button"
                    role="menuitem"
                    class="scope-picker-item"
                    title={folderPath}
                    onClick={() => handlePickFolder(folderPath)}
                  >
                    <FolderIcon size={13} />
                    <span class="scope-picker-path">{folderPath}</span>
                  </button>
                )}
              </For>
            </Show>
          </div>
        </div>
      </Show>

      <Show when={contextMenu()}>
        {(menu) => (
          <ContextMenu
            x={menu().x}
            y={menu().y}
            items={contextMenuItems()}
            onClose={() => setContextMenu(null)}
          />
        )}
      </Show>
    </div>
  );
}
