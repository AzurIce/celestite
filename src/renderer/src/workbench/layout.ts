import { createSignal, createStore } from "solid-js";
import type { TransportCapabilities } from "@shared/capabilities";
import type { PersistedDockLayout } from "@shared/ipc";
import type { DockSide, DockSlotState, WorkbenchViewDefinition } from "./types";

export function filterWorkbenchViews(
  views: readonly WorkbenchViewDefinition[],
  capabilities: Pick<TransportCapabilities, "orca"> & { search?: boolean },
): WorkbenchViewDefinition[] {
  return views.filter((view) => {
    if (view.id === "orca" && !capabilities.orca) return false;
    if (view.id === "search" && capabilities.search === false) return false;
    return true;
  });
}

export const VIEW_DRAG_MIME = "application/x-celestite-view";

const DEFAULT_DOCK_WIDTH = 244;
export const MIN_DOCK_WIDTH = 200;
export const MAX_DOCK_WIDTH = 600;

export function createWorkbenchLayout(
  initialViews: readonly WorkbenchViewDefinition[],
) {
  let currentViews: WorkbenchViewDefinition[] = [...initialViews];
  const viewMap = new Map<string, WorkbenchViewDefinition>();
  const initialLeft: string[] = [];
  const initialRight: string[] = [];

  for (const view of currentViews) {
    viewMap.set(view.id, view);
    if (view.defaultSide === "right") {
      initialRight.push(view.id);
    } else {
      initialLeft.push(view.id);
    }
  }

  const [docks, setDocks] = createStore<Record<DockSide, DockSlotState>>({
    left: {
      viewIds: initialLeft,
      activeViewId: initialLeft[0] ?? null,
      open: initialLeft.length > 0,
      width: DEFAULT_DOCK_WIDTH,
    },
    right: {
      viewIds: initialRight,
      activeViewId: initialRight[0] ?? null,
      open: false,
      width: DEFAULT_DOCK_WIDTH,
    },
  });

  const [draggingViewId, setDraggingViewId] = createSignal<string | null>(null);
  const [dropSide, setDropSide] = createSignal<DockSide | null>(null);

  const getView = (viewId: string): WorkbenchViewDefinition | undefined =>
    viewMap.get(viewId);

  const findViewSide = (viewId: string): DockSide | null => {
    if (docks.left.viewIds.includes(viewId)) return "left";
    if (docks.right.viewIds.includes(viewId)) return "right";
    return null;
  };

  const toggleDock = (side: DockSide) => {
    const slot = docks[side];
    if (slot.viewIds.length === 0) return;

    setDocks((draft) => {
      const target = draft[side];
      if (!target.open && !target.activeViewId) {
        target.activeViewId = target.viewIds[0] ?? null;
      }
      target.open = !target.open;
    });
  };

  const togglePrimaryDock = () => {
    if (docks.left.viewIds.length > 0) {
      toggleDock("left");
    } else if (docks.right.viewIds.length > 0) {
      toggleDock("right");
    }
  };

  const selectView = (side: DockSide, viewId: string) => {
    setDocks((draft) => {
      const target = draft[side];
      if (!target.viewIds.includes(viewId)) return;

      if (target.open && target.activeViewId === viewId) {
        target.open = false;
      } else {
        target.activeViewId = viewId;
        target.open = true;
      }
    });
  };

  /** Opens whichever dock currently owns `viewId` and activates it without toggling shut. */
  const openView = (viewId: string) => {
    const side = findViewSide(viewId);
    if (!side) return;
    setDocks((draft) => {
      const target = draft[side];
      target.activeViewId = viewId;
      target.open = true;
    });
  };

  const setDockWidth = (side: DockSide, width: number) => {
    const clamped = Math.max(MIN_DOCK_WIDTH, Math.min(MAX_DOCK_WIDTH, width));
    setDocks((draft) => {
      draft[side].width = clamped;
    });
  };

  const moveView = (
    viewId: string,
    targetSide: DockSide,
    insertIndex?: number,
  ) => {
    if (!viewMap.has(viewId)) return;
    const sourceSide = findViewSide(viewId);
    if (!sourceSide) return;

    setDocks((draft) => {
      const source = draft[sourceSide];
      const target = draft[targetSide];

      const sourceIdx = source.viewIds.indexOf(viewId);
      if (sourceIdx === -1) return;

      // Reordering within the same dock
      if (sourceSide === targetSide) {
        if (insertIndex === undefined) return;
        source.viewIds.splice(sourceIdx, 1);
        const bounded = Math.max(
          0,
          Math.min(insertIndex, source.viewIds.length),
        );
        source.viewIds.splice(bounded, 0, viewId);
        return;
      }

      // Moving across docks
      source.viewIds.splice(sourceIdx, 1);
      if (source.activeViewId === viewId) {
        source.activeViewId = source.viewIds[0] ?? null;
      }
      if (source.viewIds.length === 0) {
        source.open = false;
      }

      const pos =
        insertIndex === undefined
          ? target.viewIds.length
          : Math.max(0, Math.min(insertIndex, target.viewIds.length));
      target.viewIds.splice(pos, 0, viewId);
      target.activeViewId = viewId;
      target.open = true;
    });
  };

  const startDragView = (viewId: string) => {
    setDraggingViewId(viewId);
  };

  const endDragView = () => {
    setDraggingViewId(null);
    setDropSide(null);
  };

  const serializeLayout = (): PersistedDockLayout => ({
    left: {
      viewIds: [...docks.left.viewIds],
      activeViewId: docks.left.activeViewId,
      open: docks.left.open,
      width: docks.left.width,
    },
    right: {
      viewIds: [...docks.right.viewIds],
      activeViewId: docks.right.activeViewId,
      open: docks.right.open,
      width: docks.right.width,
    },
  });

  const restoreLayout = (saved?: PersistedDockLayout) => {
    if (!saved) return;

    const assigned = new Set<string>();
    const nextLeftIds: string[] = [];
    const nextRightIds: string[] = [];

    for (const id of saved.left.viewIds) {
      if (viewMap.has(id) && !assigned.has(id)) {
        assigned.add(id);
        nextLeftIds.push(id);
      }
    }
    for (const id of saved.right.viewIds) {
      if (viewMap.has(id) && !assigned.has(id)) {
        assigned.add(id);
        nextRightIds.push(id);
      }
    }
    for (const view of currentViews) {
      if (assigned.has(view.id)) continue;
      assigned.add(view.id);
      if (view.defaultSide === "right") {
        nextRightIds.push(view.id);
      } else {
        nextLeftIds.push(view.id);
      }
    }

    const clampWidth = (w: number) =>
      Math.max(MIN_DOCK_WIDTH, Math.min(MAX_DOCK_WIDTH, Math.round(w)));

    setDocks((draft) => {
      draft.left.viewIds = nextLeftIds;
      draft.left.activeViewId =
        saved.left.activeViewId && nextLeftIds.includes(saved.left.activeViewId)
          ? saved.left.activeViewId
          : (nextLeftIds[0] ?? null);
      draft.left.open = nextLeftIds.length > 0 && saved.left.open;
      draft.left.width = clampWidth(saved.left.width);

      draft.right.viewIds = nextRightIds;
      draft.right.activeViewId =
        saved.right.activeViewId &&
        nextRightIds.includes(saved.right.activeViewId)
          ? saved.right.activeViewId
          : (nextRightIds[0] ?? null);
      draft.right.open = nextRightIds.length > 0 && saved.right.open;
      draft.right.width = clampWidth(saved.right.width);
    });
  };

  /**
   * Dynamically reconciles available workbench views when transport capabilities
   * change (e.g. Web `/api/capabilities` finishes loading or Electron switches
   * between local and remote vaults). Preserves existing dock order & open state.
   */
  const syncAvailableViews = (
    nextViews: readonly WorkbenchViewDefinition[],
  ) => {
    currentViews = [...nextViews];
    const nextMap = new Map<string, WorkbenchViewDefinition>();
    for (const view of nextViews) {
      nextMap.set(view.id, view);
    }

    const sameKeys =
      nextMap.size === viewMap.size &&
      Array.from(nextMap.keys()).every((id) => viewMap.has(id));
    viewMap.clear();
    for (const [id, view] of nextMap) {
      viewMap.set(id, view);
    }
    if (sameKeys) return;

    setDocks((draft) => {
      const leftFiltered = draft.left.viewIds.filter((id) => nextMap.has(id));
      const rightFiltered = draft.right.viewIds.filter((id) => nextMap.has(id));
      const assigned = new Set<string>([...leftFiltered, ...rightFiltered]);

      for (const view of nextViews) {
        if (assigned.has(view.id)) continue;
        assigned.add(view.id);
        if (view.defaultSide === "right") {
          rightFiltered.push(view.id);
        } else {
          leftFiltered.push(view.id);
        }
      }

      draft.left.viewIds = leftFiltered;
      if (
        !draft.left.activeViewId ||
        !leftFiltered.includes(draft.left.activeViewId)
      ) {
        draft.left.activeViewId = leftFiltered[0] ?? null;
      }
      if (leftFiltered.length === 0) {
        draft.left.open = false;
      }

      draft.right.viewIds = rightFiltered;
      if (
        !draft.right.activeViewId ||
        !rightFiltered.includes(draft.right.activeViewId)
      ) {
        draft.right.activeViewId = rightFiltered[0] ?? null;
      }
      if (rightFiltered.length === 0) {
        draft.right.open = false;
      }
    });
  };

  return {
    docks,
    getView,
    findViewSide,
    toggleDock,
    togglePrimaryDock,
    selectView,
    openView,
    setDockWidth,
    moveView,
    syncAvailableViews,
    draggingViewId,
    dropSide,
    setDropSide,
    startDragView,
    endDragView,
    serializeLayout,
    restoreLayout,
  };
}

export type WorkbenchLayout = ReturnType<typeof createWorkbenchLayout>;
