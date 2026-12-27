import type { TabInstance } from "./types";

export type SplitDirection = "horizontal" | "vertical";
export type DropPosition = "center" | "left" | "right" | "top" | "bottom";
export type RootDropPosition = Exclude<DropPosition, "center">;

export interface EditorPaneState {
  id: string;
  tabs: TabInstance[];
  activeTabId: string | null;
}

export interface LayoutPaneNode {
  type: "pane";
  paneId: string;
}

export interface LayoutSplitNode {
  type: "split";
  id: string;
  direction: SplitDirection;
  children: LayoutNode[];
  /** Normalized positive weights summing to 1. */
  sizes: number[];
}

export type LayoutNode = LayoutPaneNode | LayoutSplitNode;

export interface EditorLayoutState {
  root: LayoutNode;
  panes: Record<string, EditorPaneState>;
  activePaneId: string;
  /** Most-recently-focused pane IDs first, for graceful focus fallback. */
  focusOrder: string[];
}

export interface PaneRect {
  paneId: string;
  left: number;
  top: number;
  width: number;
  height: number;
  /** True when the pane touches the top edge of the editor grid (y === 0). */
  isTopEdge: boolean;
}

export interface SashRect {
  id: string;
  splitId: string;
  index: number;
  direction: SplitDirection;
  left: number;
  top: number;
  width: number;
  height: number;
  /** Total pixel span of the parent split along its main axis. */
  splitLength: number;
}

export interface LayoutGeometry {
  paneRects: Record<string, PaneRect>;
  paneOrder: string[];
  sashes: SashRect[];
}

export interface TabDragPayload {
  sourcePaneId: string;
  tabId: string;
}

export interface ViewDragPayload {
  sourcePaneId: string;
  sourceTabId: string;
  docId: string;
  editorId: string;
  editorLabel: string;
  docName: string;
}

export interface HorizontalRange {
  left: number;
  right: number;
}

export type TabDropTarget =
  | { kind: "tabbar"; paneId: string; insertIndex: number }
  | { kind: "pane"; paneId: string; position: DropPosition }
  | { kind: "root"; position: RootDropPosition };

export interface LayoutIdGenerator {
  nextPaneId: () => string;
  nextSplitId: () => string;
  nextTabId?: () => string;
}

export const MIN_PANE_WIDTH = 220;
export const MIN_PANE_HEIGHT = 140;
export const PANE_EDGE_RATIO = 0.28;
export const ROOT_SPLIT_NEW_RATIO = 0.35;

export function normalizeSizes(
  sizes: readonly number[],
  count: number,
): number[] {
  if (count <= 0) return [];
  if (count === 1) return [1];

  const cleaned: number[] = [];
  let sum = 0;
  for (let i = 0; i < count; i++) {
    const raw = sizes[i];
    const val =
      typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? raw : 0;
    cleaned.push(val);
    sum += val;
  }

  if (sum <= 0) {
    const equal = 1 / count;
    return Array.from({ length: count }, () => equal);
  }

  return cleaned.map((v) => v / sum);
}

export function createInitialEditorLayout(
  initialPaneId = "pane-1",
): EditorLayoutState {
  return {
    root: { type: "pane", paneId: initialPaneId },
    panes: {
      [initialPaneId]: {
        id: initialPaneId,
        tabs: [],
        activeTabId: null,
      },
    },
    activePaneId: initialPaneId,
    focusOrder: [initialPaneId],
  };
}

export function collectPaneIds(node: LayoutNode, out: string[] = []): string[] {
  if (node.type === "pane") {
    out.push(node.paneId);
    return out;
  }
  for (const child of node.children) {
    collectPaneIds(child, out);
  }
  return out;
}

export function findPaneForTab(
  state: EditorLayoutState,
  tabId: string,
): { pane: EditorPaneState; index: number; tab: TabInstance } | null {
  for (const pane of Object.values(state.panes)) {
    const index = pane.tabs.findIndex((t) => t.id === tabId);
    if (index !== -1) {
      return { pane, index, tab: pane.tabs[index] };
    }
  }
  return null;
}

export function countDocTabRefs(
  state: EditorLayoutState,
  docId: string,
  excludingTabIds?: ReadonlySet<string>,
): number {
  let count = 0;
  for (const pane of Object.values(state.panes)) {
    for (const tab of pane.tabs) {
      if (excludingTabIds?.has(tab.id)) continue;
      if (tab.target.docId === docId) count += 1;
    }
  }
  return count;
}

/**
 * Returns docIds that are open in multiple distinct views across the workspace
 * or in multiple tabs within the same pane, so the TabBar can display subtle
 * view badges only where disambiguation is helpful.
 */
export function getMultiViewDocIds(
  state: EditorLayoutState,
): ReadonlySet<string> {
  const editorsByDoc = new Map<string, Set<string>>();
  const result = new Set<string>();

  for (const pane of Object.values(state.panes)) {
    const seenInPane = new Set<string>();
    for (const tab of pane.tabs) {
      const docId = tab.target.docId;
      if (seenInPane.has(docId)) {
        result.add(docId);
      } else {
        seenInPane.add(docId);
      }
      let editors = editorsByDoc.get(docId);
      if (!editors) {
        editors = new Set<string>();
        editorsByDoc.set(docId, editors);
      }
      editors.add(tab.editorId);
      if (editors.size > 1) {
        result.add(docId);
      }
    }
  }

  return result;
}

function normalizeNode(
  node: LayoutNode,
  panes: Record<string, EditorPaneState>,
  keepEmptyPaneId: string | null,
): LayoutNode | null {
  if (node.type === "pane") {
    const pane = panes[node.paneId];
    if (!pane) return null;
    if (pane.tabs.length === 0 && node.paneId !== keepEmptyPaneId) {
      return null;
    }
    return node;
  }

  const normalizedSizes = normalizeSizes(node.sizes, node.children.length);
  const nextChildren: LayoutNode[] = [];
  const nextSizes: number[] = [];

  for (let i = 0; i < node.children.length; i++) {
    const child = normalizeNode(node.children[i], panes, keepEmptyPaneId);
    if (!child) continue;
    const weight = normalizedSizes[i];

    // Flatten nested splits with the same orientation, scaling weights proportionally
    if (child.type === "split" && child.direction === node.direction) {
      const childSizes = normalizeSizes(child.sizes, child.children.length);
      for (let j = 0; j < child.children.length; j++) {
        nextChildren.push(child.children[j]);
        nextSizes.push(weight * childSizes[j]);
      }
    } else {
      nextChildren.push(child);
      nextSizes.push(weight);
    }
  }

  if (nextChildren.length === 0) return null;
  if (nextChildren.length === 1) return nextChildren[0];

  return {
    type: "split",
    id: node.id,
    direction: node.direction,
    children: nextChildren,
    sizes: normalizeSizes(nextSizes, nextChildren.length),
  };
}

/**
 * Enforces all structural invariants on the editor layout tree:
 * 1. Empty panes collapse automatically unless every pane is empty (single root fallback).
 * 2. Single-child splits promote their sole child.
 * 3. Nested splits with the same orientation flatten into their parent.
 * 4. Active pane, active tab per pane, and MRU focusOrder remain valid.
 */
export function normalizeEditorLayout(
  state: EditorLayoutState,
  nextPaneId: () => string,
): EditorLayoutState {
  const leafIds = collectPaneIds(state.root);
  const hasAnyNonEmpty = leafIds.some(
    (id) => (state.panes[id]?.tabs.length ?? 0) > 0,
  );

  let keepEmptyPaneId: string | null = null;
  if (!hasAnyNonEmpty) {
    if (
      state.panes[state.activePaneId] &&
      leafIds.includes(state.activePaneId)
    ) {
      keepEmptyPaneId = state.activePaneId;
    } else {
      keepEmptyPaneId = leafIds.find((id) => Boolean(state.panes[id])) ?? null;
    }
  }

  let nextRoot = normalizeNode(state.root, state.panes, keepEmptyPaneId);
  const nextPanes: Record<string, EditorPaneState> = {};

  if (!nextRoot) {
    const fallbackId =
      keepEmptyPaneId ??
      (state.panes[state.activePaneId] ? state.activePaneId : nextPaneId());
    nextRoot = { type: "pane", paneId: fallbackId };
    nextPanes[fallbackId] = {
      id: fallbackId,
      tabs: [],
      activeTabId: null,
    };
  } else {
    const survivingIds = collectPaneIds(nextRoot);
    for (const paneId of survivingIds) {
      const pane = state.panes[paneId];
      if (!pane) continue;
      const validActive =
        pane.activeTabId && pane.tabs.some((t) => t.id === pane.activeTabId)
          ? pane.activeTabId
          : (pane.tabs[0]?.id ?? null);
      nextPanes[paneId] =
        validActive === pane.activeTabId
          ? pane
          : { ...pane, activeTabId: validActive };
    }
  }

  const survivingIds = collectPaneIds(nextRoot);
  const survivingSet = new Set(survivingIds);

  let nextActivePaneId = state.activePaneId;
  if (!survivingSet.has(nextActivePaneId)) {
    nextActivePaneId =
      state.focusOrder.find((id) => survivingSet.has(id)) ?? survivingIds[0];
  }

  const nextFocusOrder: string[] = [nextActivePaneId];
  for (const id of state.focusOrder) {
    if (id !== nextActivePaneId && survivingSet.has(id)) {
      nextFocusOrder.push(id);
    }
  }
  for (const id of survivingIds) {
    if (!nextFocusOrder.includes(id)) {
      nextFocusOrder.push(id);
    }
  }

  return {
    root: nextRoot,
    panes: nextPanes,
    activePaneId: nextActivePaneId,
    focusOrder: nextFocusOrder,
  };
}

export function focusPane(
  state: EditorLayoutState,
  paneId: string,
): EditorLayoutState {
  if (!state.panes[paneId]) return state;
  if (state.activePaneId === paneId && state.focusOrder[0] === paneId) {
    return state;
  }
  return {
    ...state,
    activePaneId: paneId,
    focusOrder: [paneId, ...state.focusOrder.filter((id) => id !== paneId)],
  };
}

export function activateTabInPane(
  state: EditorLayoutState,
  paneId: string,
  tabId: string,
): EditorLayoutState {
  const pane = state.panes[paneId];
  if (!pane || !pane.tabs.some((t) => t.id === tabId)) return state;

  const focused = focusPane(state, paneId);
  if (pane.activeTabId === tabId) return focused;

  return {
    ...focused,
    panes: {
      ...focused.panes,
      [paneId]: {
        ...pane,
        activeTabId: tabId,
      },
    },
  };
}

export function updatePaneTabs(
  state: EditorLayoutState,
  paneId: string,
  updater: (pane: EditorPaneState) => EditorPaneState,
  nextPaneId: () => string,
): EditorLayoutState {
  const pane = state.panes[paneId];
  if (!pane) return state;
  const updated = updater(pane);
  if (updated === pane) return state;
  return normalizeEditorLayout(
    {
      ...state,
      panes: {
        ...state.panes,
        [paneId]: updated,
      },
    },
    nextPaneId,
  );
}

function nextActiveAfterRemoval(
  tabs: readonly TabInstance[],
  activeTabId: string | null,
  removedIndices: readonly number[],
  removedSet: ReadonlySet<string>,
): string | null {
  const remaining = tabs.filter((t) => !removedSet.has(t.id));
  if (remaining.length === 0) return null;
  if (activeTabId && !removedSet.has(activeTabId)) return activeTabId;
  const firstIdx = removedIndices.length > 0 ? Math.min(...removedIndices) : 0;
  const nextIdx = Math.min(firstIdx, remaining.length - 1);
  return remaining[nextIdx]?.id ?? null;
}

export function closeTabsInLayout(
  state: EditorLayoutState,
  tabIds: readonly string[],
  nextPaneId: () => string,
): EditorLayoutState {
  if (tabIds.length === 0) return state;
  const removedSet = new Set(tabIds);
  let changed = false;
  const nextPanes: Record<string, EditorPaneState> = { ...state.panes };

  for (const [paneId, pane] of Object.entries(state.panes)) {
    const removedIndices: number[] = [];
    for (let i = 0; i < pane.tabs.length; i++) {
      if (removedSet.has(pane.tabs[i].id)) {
        removedIndices.push(i);
      }
    }
    if (removedIndices.length === 0) continue;
    changed = true;
    const remaining = pane.tabs.filter((t) => !removedSet.has(t.id));
    nextPanes[paneId] = {
      ...pane,
      tabs: remaining,
      activeTabId: nextActiveAfterRemoval(
        pane.tabs,
        pane.activeTabId,
        removedIndices,
        removedSet,
      ),
    };
  }

  if (!changed) return state;
  return normalizeEditorLayout({ ...state, panes: nextPanes }, nextPaneId);
}

/**
 * Moves a tab within the same pane (reordering) or across panes.
 * Deduplicates `(docId, editorId)` when moving into a different pane.
 */
export function moveTabInLayout(
  state: EditorLayoutState,
  sourcePaneId: string,
  tabId: string,
  targetPaneId: string,
  insertIndex: number | undefined,
  nextPaneId: () => string,
): EditorLayoutState {
  const sourcePane = state.panes[sourcePaneId];
  const targetPane = state.panes[targetPaneId];
  if (!sourcePane || !targetPane) return state;

  const sourceIdx = sourcePane.tabs.findIndex((t) => t.id === tabId);
  if (sourceIdx === -1) return state;
  const movingTab = sourcePane.tabs[sourceIdx];

  // Reorder within the same pane
  if (sourcePaneId === targetPaneId) {
    const rawTarget =
      insertIndex === undefined ? sourcePane.tabs.length : insertIndex;
    const adjusted = rawTarget > sourceIdx ? rawTarget - 1 : rawTarget;
    const bounded = Math.max(0, Math.min(adjusted, sourcePane.tabs.length - 1));
    const focused = focusPane(state, sourcePaneId);
    if (bounded === sourceIdx && sourcePane.activeTabId === tabId) {
      return focused;
    }

    const nextTabs = [...sourcePane.tabs];
    const [removed] = nextTabs.splice(sourceIdx, 1);
    nextTabs.splice(bounded, 0, removed);

    return {
      ...focused,
      panes: {
        ...focused.panes,
        [sourcePaneId]: {
          ...sourcePane,
          tabs: nextTabs,
          activeTabId: tabId,
        },
      },
    };
  }

  // Move across different panes
  const nextSourceTabs = sourcePane.tabs.filter((t) => t.id !== tabId);
  const nextSourceActive = nextActiveAfterRemoval(
    sourcePane.tabs,
    sourcePane.activeTabId,
    [sourceIdx],
    new Set([tabId]),
  );

  // Deduplicate identical (docId, editorId) in the target pane
  const duplicateIdx = targetPane.tabs.findIndex(
    (t) =>
      t.target.docId === movingTab.target.docId &&
      t.editorId === movingTab.editorId,
  );

  let nextTargetTabs: TabInstance[];
  let nextTargetActiveId: string;

  if (duplicateIdx !== -1) {
    const existing = targetPane.tabs[duplicateIdx];
    const pinnedExisting = existing.preview
      ? { ...existing, preview: false }
      : existing;
    nextTargetTabs = targetPane.tabs.map((t, idx) =>
      idx === duplicateIdx ? pinnedExisting : t,
    );
    if (insertIndex !== undefined) {
      const adjusted =
        insertIndex > duplicateIdx ? insertIndex - 1 : insertIndex;
      const bounded = Math.max(
        0,
        Math.min(adjusted, nextTargetTabs.length - 1),
      );
      if (bounded !== duplicateIdx) {
        const [item] = nextTargetTabs.splice(duplicateIdx, 1);
        nextTargetTabs.splice(bounded, 0, item);
      }
    }
    nextTargetActiveId = pinnedExisting.id;
  } else {
    const movedTab: TabInstance = movingTab.preview
      ? { ...movingTab, preview: false }
      : movingTab;
    const bounded =
      insertIndex === undefined
        ? targetPane.tabs.length
        : Math.max(0, Math.min(insertIndex, targetPane.tabs.length));
    nextTargetTabs = [...targetPane.tabs];
    nextTargetTabs.splice(bounded, 0, movedTab);
    nextTargetActiveId = movedTab.id;
  }

  const updated: EditorLayoutState = {
    ...state,
    panes: {
      ...state.panes,
      [sourcePaneId]: {
        ...sourcePane,
        tabs: nextSourceTabs,
        activeTabId: nextSourceActive,
      },
      [targetPaneId]: {
        ...targetPane,
        tabs: nextTargetTabs,
        activeTabId: nextTargetActiveId,
      },
    },
    activePaneId: targetPaneId,
    focusOrder: [
      targetPaneId,
      ...state.focusOrder.filter((id) => id !== targetPaneId),
    ],
  };

  return normalizeEditorLayout(updated, nextPaneId);
}

function replacePaneWithSplit(
  node: LayoutNode,
  targetPaneId: string,
  newPaneId: string,
  direction: SplitDirection,
  insertBefore: boolean,
  splitId: string,
): { node: LayoutNode; replaced: boolean } {
  if (node.type === "pane") {
    if (node.paneId !== targetPaneId) {
      return { node, replaced: false };
    }
    const newLeaf: LayoutPaneNode = { type: "pane", paneId: newPaneId };
    const children: LayoutNode[] = insertBefore
      ? [newLeaf, node]
      : [node, newLeaf];
    return {
      node: {
        type: "split",
        id: splitId,
        direction,
        children,
        sizes: [0.5, 0.5],
      },
      replaced: true,
    };
  }

  let replaced = false;
  const nextChildren = node.children.map((child) => {
    if (replaced) return child;
    const res = replacePaneWithSplit(
      child,
      targetPaneId,
      newPaneId,
      direction,
      insertBefore,
      splitId,
    );
    if (res.replaced) replaced = true;
    return res.node;
  });

  if (!replaced) return { node, replaced: false };
  return {
    node: { ...node, children: nextChildren },
    replaced: true,
  };
}

export function dropPositionToSplit(
  position: Exclude<DropPosition, "center">,
): { direction: SplitDirection; insertBefore: boolean } {
  switch (position) {
    case "left":
      return { direction: "horizontal", insertBefore: true };
    case "right":
      return { direction: "horizontal", insertBefore: false };
    case "top":
      return { direction: "vertical", insertBefore: true };
    case "bottom":
      return { direction: "vertical", insertBefore: false };
  }
}

/**
 * Checks whether dropping a tab onto a target pane position is a meaningful operation.
 * Blocks splitting a single-tab pane onto itself.
 */
export function canDropTabOnPane(
  state: EditorLayoutState,
  sourcePaneId: string,
  targetPaneId: string,
  position: DropPosition,
): boolean {
  const sourcePane = state.panes[sourcePaneId];
  if (!sourcePane || !state.panes[targetPaneId]) return false;
  if (sourcePaneId === targetPaneId) {
    if (position === "center") return false;
    return sourcePane.tabs.length > 1;
  }
  return true;
}

export function canDropTabOnRoot(
  state: EditorLayoutState,
  sourcePaneId: string,
): boolean {
  const sourcePane = state.panes[sourcePaneId];
  if (!sourcePane) return false;
  const paneCount = Object.keys(state.panes).length;
  if (paneCount <= 1 && sourcePane.tabs.length <= 1) return false;
  return true;
}

/**
 * Checks whether dropping a dragged view switcher item onto a pane position
 * is meaningful. Splitting (left/right/top/bottom) is always valid even on a
 * single-tab pane because a view drag spawns a new tab rather than moving the
 * source tab out. Dropping on center is valid unless the exact same
 * `(docId, editorId)` is already the active non-preview tab of `targetPaneId`.
 */
export function canDropViewOnPane(
  state: EditorLayoutState,
  docId: string,
  editorId: string,
  targetPaneId: string,
  position: DropPosition,
): boolean {
  const pane = state.panes[targetPaneId];
  if (!pane) return false;
  if (position !== "center") return true;
  const active = pane.tabs.find((t) => t.id === pane.activeTabId);
  if (
    active &&
    active.target.docId === docId &&
    active.editorId === editorId &&
    !active.preview
  ) {
    return false;
  }
  return true;
}

/**
 * Returns true if dropping a dragged view switcher item onto `targetPaneId`'s
 * TabBar at `insertIndex` would have no visible effect (identical `(docId, editorId)`
 * is already pinned & active at an adjacent slot).
 */
export function isNoOpViewTabBarDrop(
  state: EditorLayoutState,
  docId: string,
  editorId: string,
  targetPaneId: string,
  insertIndex: number,
): boolean {
  const pane = state.panes[targetPaneId];
  if (!pane) return true;
  const existingIdx = pane.tabs.findIndex(
    (t) => t.target.docId === docId && t.editorId === editorId,
  );
  if (existingIdx === -1) return false;
  const existing = pane.tabs[existingIdx];
  if (existing.preview || pane.activeTabId !== existing.id) return false;
  return insertIndex === existingIdx || insertIndex === existingIdx + 1;
}

/**
 * Opens a new tab in `targetPaneId` (optionally at `insertIndex`) without
 * altering other view tabs of the same document. If an identical
 * `(docId, editorId)` tab already exists in `targetPaneId`, pins it,
 * optionally reorders it to `insertIndex`, and activates it.
 */
export function openNewTabInPane(
  state: EditorLayoutState,
  targetPaneId: string,
  newTab: TabInstance,
  insertIndex?: number,
): { state: EditorLayoutState; tabId: string; reusedExisting: boolean } {
  const targetPane = state.panes[targetPaneId];
  if (!targetPane) {
    return { state, tabId: newTab.id, reusedExisting: false };
  }

  const duplicateIdx = targetPane.tabs.findIndex(
    (t) =>
      t.target.docId === newTab.target.docId && t.editorId === newTab.editorId,
  );

  const focused = focusPane(state, targetPaneId);

  if (duplicateIdx !== -1) {
    const existing = targetPane.tabs[duplicateIdx];
    const pinnedExisting = existing.preview
      ? { ...existing, preview: false }
      : existing;
    const nextTabs = targetPane.tabs.map((t, idx) =>
      idx === duplicateIdx ? pinnedExisting : t,
    );
    if (insertIndex !== undefined) {
      const adjusted =
        insertIndex > duplicateIdx ? insertIndex - 1 : insertIndex;
      const bounded = Math.max(0, Math.min(adjusted, nextTabs.length - 1));
      if (bounded !== duplicateIdx) {
        const [item] = nextTabs.splice(duplicateIdx, 1);
        nextTabs.splice(bounded, 0, item);
      }
    }
    return {
      state: {
        ...focused,
        panes: {
          ...focused.panes,
          [targetPaneId]: {
            ...targetPane,
            tabs: nextTabs,
            activeTabId: pinnedExisting.id,
          },
        },
      },
      tabId: pinnedExisting.id,
      reusedExisting: true,
    };
  }

  const pinnedNew: TabInstance = newTab.preview
    ? { ...newTab, preview: false }
    : newTab;
  const bounded =
    insertIndex === undefined
      ? targetPane.tabs.length
      : Math.max(0, Math.min(insertIndex, targetPane.tabs.length));
  const nextTabs = [...targetPane.tabs];
  nextTabs.splice(bounded, 0, pinnedNew);

  return {
    state: {
      ...focused,
      panes: {
        ...focused.panes,
        [targetPaneId]: {
          ...targetPane,
          tabs: nextTabs,
          activeTabId: pinnedNew.id,
        },
      },
    },
    tabId: pinnedNew.id,
    reusedExisting: false,
  };
}

/**
 * Moves a tab out of `sourcePaneId` and splits `targetPaneId` along `position`.
 */
export function splitPaneWithTab(
  state: EditorLayoutState,
  sourcePaneId: string,
  tabId: string,
  targetPaneId: string,
  position: Exclude<DropPosition, "center">,
  ids: LayoutIdGenerator,
): EditorLayoutState {
  if (!canDropTabOnPane(state, sourcePaneId, targetPaneId, position)) {
    return state;
  }

  const sourcePane = state.panes[sourcePaneId];
  const sourceIdx = sourcePane.tabs.findIndex((t) => t.id === tabId);
  if (sourceIdx === -1) return state;

  const movingTab = sourcePane.tabs[sourceIdx];
  const pinnedTab: TabInstance = movingTab.preview
    ? { ...movingTab, preview: false }
    : movingTab;

  const nextSourceTabs = sourcePane.tabs.filter((t) => t.id !== tabId);
  const nextSourceActive = nextActiveAfterRemoval(
    sourcePane.tabs,
    sourcePane.activeTabId,
    [sourceIdx],
    new Set([tabId]),
  );

  const newPaneId = ids.nextPaneId();
  const splitId = ids.nextSplitId();
  const { direction, insertBefore } = dropPositionToSplit(position);

  const replaced = replacePaneWithSplit(
    state.root,
    targetPaneId,
    newPaneId,
    direction,
    insertBefore,
    splitId,
  );
  if (!replaced.replaced) return state;

  const updated: EditorLayoutState = {
    root: replaced.node,
    panes: {
      ...state.panes,
      [sourcePaneId]: {
        ...sourcePane,
        tabs: nextSourceTabs,
        activeTabId: nextSourceActive,
      },
      [newPaneId]: {
        id: newPaneId,
        tabs: [pinnedTab],
        activeTabId: pinnedTab.id,
      },
    },
    activePaneId: newPaneId,
    focusOrder: [newPaneId, ...state.focusOrder],
  };

  return normalizeEditorLayout(updated, ids.nextPaneId);
}

/**
 * Duplicates an existing tab into a newly split pane beside `paneId`
 * (used by context menu "Split Right / Split Down" and toolbar actions).
 */
export function splitPaneWithDuplicateTab(
  state: EditorLayoutState,
  paneId: string,
  tabId: string,
  position: Exclude<DropPosition, "center">,
  ids: LayoutIdGenerator & { nextTabId: () => string },
): { state: EditorLayoutState; newTabId: string; newPaneId: string } | null {
  const sourcePane = state.panes[paneId];
  if (!sourcePane) return null;
  const tab = sourcePane.tabs.find((t) => t.id === tabId);
  if (!tab) return null;

  const newPaneId = ids.nextPaneId();
  const splitId = ids.nextSplitId();
  const newTabId = ids.nextTabId();
  const { direction, insertBefore } = dropPositionToSplit(position);

  const replaced = replacePaneWithSplit(
    state.root,
    paneId,
    newPaneId,
    direction,
    insertBefore,
    splitId,
  );
  if (!replaced.replaced) return null;

  const clonedTab: TabInstance = {
    id: newTabId,
    editorId: tab.editorId,
    target: { ...tab.target },
    preview: false,
  };

  const nextState = normalizeEditorLayout(
    {
      root: replaced.node,
      panes: {
        ...state.panes,
        [newPaneId]: {
          id: newPaneId,
          tabs: [clonedTab],
          activeTabId: clonedTab.id,
        },
      },
      activePaneId: newPaneId,
      focusOrder: [newPaneId, ...state.focusOrder],
    },
    ids.nextPaneId,
  );

  return { state: nextState, newTabId, newPaneId };
}

/**
 * Splits the entire root layout along an outer edge with a dragged tab.
 */
export function splitRootWithTab(
  state: EditorLayoutState,
  sourcePaneId: string,
  tabId: string,
  position: RootDropPosition,
  ids: LayoutIdGenerator,
): EditorLayoutState {
  if (!canDropTabOnRoot(state, sourcePaneId)) return state;
  const sourcePane = state.panes[sourcePaneId];
  const sourceIdx = sourcePane.tabs.findIndex((t) => t.id === tabId);
  if (sourceIdx === -1) return state;

  const movingTab = sourcePane.tabs[sourceIdx];
  const pinnedTab: TabInstance = movingTab.preview
    ? { ...movingTab, preview: false }
    : movingTab;

  const nextSourceTabs = sourcePane.tabs.filter((t) => t.id !== tabId);
  const nextSourceActive = nextActiveAfterRemoval(
    sourcePane.tabs,
    sourcePane.activeTabId,
    [sourceIdx],
    new Set([tabId]),
  );

  const newPaneId = ids.nextPaneId();
  const splitId = ids.nextSplitId();
  const { direction, insertBefore } = dropPositionToSplit(position);
  const newLeaf: LayoutPaneNode = { type: "pane", paneId: newPaneId };
  const newWeight = state.root.type === "split" ? ROOT_SPLIT_NEW_RATIO : 0.5;
  const existingWeight = 1 - newWeight;

  const nextRoot: LayoutSplitNode = {
    type: "split",
    id: splitId,
    direction,
    children: insertBefore ? [newLeaf, state.root] : [state.root, newLeaf],
    sizes: insertBefore
      ? [newWeight, existingWeight]
      : [existingWeight, newWeight],
  };

  return normalizeEditorLayout(
    {
      root: nextRoot,
      panes: {
        ...state.panes,
        [sourcePaneId]: {
          ...sourcePane,
          tabs: nextSourceTabs,
          activeTabId: nextSourceActive,
        },
        [newPaneId]: {
          id: newPaneId,
          tabs: [pinnedTab],
          activeTabId: pinnedTab.id,
        },
      },
      activePaneId: newPaneId,
      focusOrder: [newPaneId, ...state.focusOrder],
    },
    ids.nextPaneId,
  );
}

/**
 * Opens a brand-new tab directly in a newly split pane (e.g. dragging a file from FileTree).
 */
export function splitPaneWithNewTab(
  state: EditorLayoutState,
  targetPaneId: string,
  position: Exclude<DropPosition, "center">,
  newTab: TabInstance,
  ids: LayoutIdGenerator,
): EditorLayoutState {
  if (!state.panes[targetPaneId]) return state;

  // If the target pane is currently the sole empty pane, just open in it directly
  if (
    state.panes[targetPaneId].tabs.length === 0 &&
    Object.keys(state.panes).length === 1
  ) {
    return {
      ...state,
      panes: {
        ...state.panes,
        [targetPaneId]: {
          ...state.panes[targetPaneId],
          tabs: [newTab],
          activeTabId: newTab.id,
        },
      },
      activePaneId: targetPaneId,
      focusOrder: [targetPaneId],
    };
  }

  const newPaneId = ids.nextPaneId();
  const splitId = ids.nextSplitId();
  const { direction, insertBefore } = dropPositionToSplit(position);
  const replaced = replacePaneWithSplit(
    state.root,
    targetPaneId,
    newPaneId,
    direction,
    insertBefore,
    splitId,
  );
  if (!replaced.replaced) return state;

  return normalizeEditorLayout(
    {
      root: replaced.node,
      panes: {
        ...state.panes,
        [newPaneId]: {
          id: newPaneId,
          tabs: [newTab],
          activeTabId: newTab.id,
        },
      },
      activePaneId: newPaneId,
      focusOrder: [newPaneId, ...state.focusOrder],
    },
    ids.nextPaneId,
  );
}

export function splitRootWithNewTab(
  state: EditorLayoutState,
  position: RootDropPosition,
  newTab: TabInstance,
  ids: LayoutIdGenerator,
): EditorLayoutState {
  const newPaneId = ids.nextPaneId();
  const splitId = ids.nextSplitId();
  const { direction, insertBefore } = dropPositionToSplit(position);
  const newLeaf: LayoutPaneNode = { type: "pane", paneId: newPaneId };
  const newWeight = state.root.type === "split" ? ROOT_SPLIT_NEW_RATIO : 0.5;
  const existingWeight = 1 - newWeight;

  const nextRoot: LayoutSplitNode = {
    type: "split",
    id: splitId,
    direction,
    children: insertBefore ? [newLeaf, state.root] : [state.root, newLeaf],
    sizes: insertBefore
      ? [newWeight, existingWeight]
      : [existingWeight, newWeight],
  };

  return normalizeEditorLayout(
    {
      root: nextRoot,
      panes: {
        ...state.panes,
        [newPaneId]: {
          id: newPaneId,
          tabs: [newTab],
          activeTabId: newTab.id,
        },
      },
      activePaneId: newPaneId,
      focusOrder: [newPaneId, ...state.focusOrder],
    },
    ids.nextPaneId,
  );
}

function updateSplitNode(
  node: LayoutNode,
  splitId: string,
  updater: (split: LayoutSplitNode) => LayoutSplitNode,
): LayoutNode {
  if (node.type === "pane") return node;
  if (node.id === splitId) {
    return updater(node);
  }
  let changed = false;
  const nextChildren = node.children.map((child) => {
    const updated = updateSplitNode(child, splitId, updater);
    if (updated !== child) changed = true;
    return updated;
  });
  return changed ? { ...node, children: nextChildren } : node;
}

export function resizeSplitPair(
  state: EditorLayoutState,
  splitId: string,
  sashIndex: number,
  deltaRatio: number,
  minFirstRatio: number,
  minSecondRatio: number,
): EditorLayoutState {
  if (!Number.isFinite(deltaRatio) || deltaRatio === 0) return state;

  const nextRoot = updateSplitNode(state.root, splitId, (split) => {
    if (sashIndex < 0 || sashIndex >= split.children.length - 1) return split;
    const sizes = normalizeSizes(split.sizes, split.children.length);
    const pairTotal = sizes[sashIndex] + sizes[sashIndex + 1];
    const effMinFirst = Math.min(minFirstRatio, pairTotal * 0.45);
    const effMinSecond = Math.min(minSecondRatio, pairTotal * 0.45);

    const nextFirst = Math.max(
      effMinFirst,
      Math.min(pairTotal - effMinSecond, sizes[sashIndex] + deltaRatio),
    );
    const nextSecond = pairTotal - nextFirst;

    if (Math.abs(nextFirst - sizes[sashIndex]) < 1e-6) return split;

    const nextSizes = [...sizes];
    nextSizes[sashIndex] = nextFirst;
    nextSizes[sashIndex + 1] = nextSecond;
    return {
      ...split,
      sizes: normalizeSizes(nextSizes, split.children.length),
    };
  });

  return nextRoot === state.root ? state : { ...state, root: nextRoot };
}

export function equalizeSplit(
  state: EditorLayoutState,
  splitId: string,
): EditorLayoutState {
  const nextRoot = updateSplitNode(state.root, splitId, (split) => {
    const equal = 1 / split.children.length;
    return {
      ...split,
      sizes: Array.from({ length: split.children.length }, () => equal),
    };
  });
  return nextRoot === state.root ? state : { ...state, root: nextRoot };
}

/**
 * Computes exact integer pixel rectangles for all panes and split sashes.
 * Guarantees seamless tiling with zero subpixel gaps even when the container
 * shrinks below the sum of preferred minimum pane sizes.
 */
export function computeLayoutGeometry(
  root: LayoutNode,
  width: number,
  height: number,
): LayoutGeometry {
  const paneRects: Record<string, PaneRect> = {};
  const paneOrder: string[] = [];
  const sashes: SashRect[] = [];

  const safeW = Math.max(0, Math.round(width));
  const safeH = Math.max(0, Math.round(height));

  const project = (
    node: LayoutNode,
    left: number,
    top: number,
    w: number,
    h: number,
  ) => {
    if (node.type === "pane") {
      paneRects[node.paneId] = {
        paneId: node.paneId,
        left,
        top,
        width: w,
        height: h,
        isTopEdge: top === 0,
      };
      paneOrder.push(node.paneId);
      return;
    }

    const count = node.children.length;
    const weights = normalizeSizes(node.sizes, count);

    if (node.direction === "horizontal") {
      let acc = 0;
      let cursor = left;
      for (let i = 0; i < count; i++) {
        acc += weights[i];
        const nextEdge =
          i === count - 1 ? left + w : left + Math.round(acc * w);
        const childW = Math.max(0, nextEdge - cursor);
        project(node.children[i], cursor, top, childW, h);

        if (i < count - 1) {
          sashes.push({
            id: `${node.id}:${i}`,
            splitId: node.id,
            index: i,
            direction: "horizontal",
            left: nextEdge,
            top,
            width: 1,
            height: h,
            splitLength: w,
          });
        }
        cursor = nextEdge;
      }
    } else {
      let acc = 0;
      let cursor = top;
      for (let i = 0; i < count; i++) {
        acc += weights[i];
        const nextEdge = i === count - 1 ? top + h : top + Math.round(acc * h);
        const childH = Math.max(0, nextEdge - cursor);
        project(node.children[i], left, cursor, w, childH);

        if (i < count - 1) {
          sashes.push({
            id: `${node.id}:${i}`,
            splitId: node.id,
            index: i,
            direction: "vertical",
            left,
            top: nextEdge,
            width: w,
            height: 1,
            splitLength: h,
          });
        }
        cursor = nextEdge;
      }
    }
  };

  project(root, 0, 0, safeW, safeH);
  return { paneRects, paneOrder, sashes };
}

/**
 * 5-zone drop hit-testing with diagonal corner bisectors to prevent corner jitter.
 */
export function hitTestPaneDropZone(
  relX: number,
  relY: number,
  width: number,
  height: number,
  edgeRatio = PANE_EDGE_RATIO,
): DropPosition {
  if (width <= 0 || height <= 0) return "center";

  const rx = Math.max(0, Math.min(1, relX / width));
  const ry = Math.max(0, Math.min(1, relY / height));

  const dLeft = rx;
  const dRight = 1 - rx;
  const dTop = ry;
  const dBottom = 1 - ry;

  const minX = Math.min(dLeft, dRight);
  const minY = Math.min(dTop, dBottom);

  if (minX > edgeRatio && minY > edgeRatio) {
    return "center";
  }

  if (minX <= minY) {
    return dLeft <= dRight ? "left" : "right";
  }
  return dTop <= dBottom ? "top" : "bottom";
}

/**
 * Given a pointer X coordinate and the ordered horizontal bounding ranges of
 * tab items inside a TabBar, returns the insertion index in `[0..tabRanges.length]`.
 */
export function hitTestTabBarInsertIndex(
  clientX: number,
  tabRanges: readonly HorizontalRange[],
): number {
  for (let i = 0; i < tabRanges.length; i++) {
    const range = tabRanges[i];
    const mid = (range.left + range.right) / 2;
    if (clientX < mid) return i;
  }
  return tabRanges.length;
}
