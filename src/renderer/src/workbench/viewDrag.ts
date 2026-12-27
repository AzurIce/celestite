import {
  hitTestPaneDropZone,
  hitTestTabBarInsertIndex,
  isNoOpViewTabBarDrop,
  type RootDropPosition,
  type TabDropTarget,
  type ViewDragPayload,
} from "./editorLayout";
import type { TabManager } from "./tabs";

export const VIEW_DRAG_THRESHOLD_PX = 5;

const EDGE_SCROLL_ZONE = 28;
const EDGE_SCROLL_MAX_SPEED = 10;

function rectContains(rect: DOMRect, x: number, y: number): boolean {
  return x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
}

function sameDropTarget(
  a: TabDropTarget | null,
  b: TabDropTarget | null,
): boolean {
  if (a === b) return true;
  if (!a || !b || a.kind !== b.kind) return false;
  if (a.kind === "tabbar" && b.kind === "tabbar") {
    return a.paneId === b.paneId && a.insertIndex === b.insertIndex;
  }
  if (a.kind === "pane" && b.kind === "pane") {
    return a.paneId === b.paneId && a.position === b.position;
  }
  if (a.kind === "root" && b.kind === "root") {
    return a.position === b.position;
  }
  return false;
}

function isRootDropPosition(val: string | undefined): val is RootDropPosition {
  return val === "left" || val === "right" || val === "top" || val === "bottom";
}

interface HitTestResult {
  target: TabDropTarget | null;
  tabScrollEl: HTMLElement | null;
}

function resolveViewDropHit(
  clientX: number,
  clientY: number,
  sourceSwitcherEl: HTMLElement | null,
  payload: ViewDragPayload,
  tabs: TabManager,
): HitTestResult {
  // Returning to or staying inside the source view switcher cancels cleanly
  if (
    sourceSwitcherEl?.isConnected &&
    rectContains(sourceSwitcherEl.getBoundingClientRect(), clientX, clientY)
  ) {
    return { target: null, tabScrollEl: null };
  }

  // Outer root split edges (multi-pane mode only)
  if (tabs.isMultiPane() && tabs.canDropOnRoot()) {
    const rootEdges = document.querySelectorAll<HTMLElement>(
      "[data-root-drop-position]",
    );
    for (const edgeEl of rootEdges) {
      if (rectContains(edgeEl.getBoundingClientRect(), clientX, clientY)) {
        const pos = edgeEl.dataset.rootDropPosition;
        if (isRootDropPosition(pos)) {
          return {
            target: { kind: "root", position: pos },
            tabScrollEl: null,
          };
        }
      }
    }
  }

  // TabBars (any pane, including current pane)
  const tabbars = document.querySelectorAll<HTMLElement>(
    "[data-tabbar-pane-id]",
  );
  for (const tabbarEl of tabbars) {
    if (!rectContains(tabbarEl.getBoundingClientRect(), clientX, clientY)) {
      continue;
    }
    const paneId = tabbarEl.dataset.tabbarPaneId;
    if (!paneId) continue;
    const scrollEl = tabbarEl.querySelector<HTMLElement>(".tabs-scroll");
    const tabItems = tabbarEl.querySelectorAll<HTMLElement>(".tab-item");
    const ranges = Array.from(tabItems, (el) => {
      const r = el.getBoundingClientRect();
      return { left: r.left, right: r.right };
    });
    const insertIndex = hitTestTabBarInsertIndex(clientX, ranges);
    if (
      isNoOpViewTabBarDrop(
        tabs.layoutState(),
        payload.docId,
        payload.editorId,
        paneId,
        insertIndex,
      )
    ) {
      return { target: null, tabScrollEl: scrollEl };
    }
    return {
      target: { kind: "tabbar", paneId, insertIndex },
      tabScrollEl: scrollEl,
    };
  }

  // Editor pane 5-zone drop targets
  const panes = document.querySelectorAll<HTMLElement>("[data-editor-pane-id]");
  for (const paneEl of panes) {
    const rect = paneEl.getBoundingClientRect();
    if (!rectContains(rect, clientX, clientY)) continue;
    const paneId = paneEl.dataset.editorPaneId;
    if (!paneId) continue;
    const pos = hitTestPaneDropZone(
      clientX - rect.left,
      clientY - rect.top,
      rect.width,
      rect.height,
    );
    if (!tabs.canDropOnPane(paneId, pos)) {
      return { target: null, tabScrollEl: null };
    }
    return {
      target: { kind: "pane", paneId, position: pos },
      tabScrollEl: null,
    };
  }

  return { target: null, tabScrollEl: null };
}

interface PendingViewDrag {
  pointerId: number;
  payload: ViewDragPayload;
  sourceSwitcherEl: HTMLElement | null;
  startX: number;
  startY: number;
  active: boolean;
}

export interface ViewDragController {
  begin: (
    e: PointerEvent,
    payload: ViewDragPayload,
    sourceSwitcherEl: HTMLElement | null,
  ) => void;
  dispose: () => void;
}

/**
 * Pointer-based drag controller for View Switcher buttons.
 * Preserves normal click-to-switch below the drag threshold and feeds directly
 * into TabManager's unified drop targets (TabBar insertion line + 5-zone pane split).
 */
export function createViewDragController(tabs: TabManager): ViewDragController {
  let pending: PendingViewDrag | null = null;
  let clickSuppressTimer: number | null = null;
  let scrollEl: HTMLElement | null = null;
  let scrollVelocity = 0;
  let scrollRaf: number | null = null;

  const stopEdgeScroll = () => {
    scrollEl = null;
    scrollVelocity = 0;
    if (scrollRaf !== null) {
      window.cancelAnimationFrame(scrollRaf);
      scrollRaf = null;
    }
  };

  const runEdgeScroll = () => {
    if (!scrollEl || scrollVelocity === 0) {
      scrollRaf = null;
      return;
    }
    scrollEl.scrollLeft += scrollVelocity;
    scrollRaf = window.requestAnimationFrame(runEdgeScroll);
  };

  const updateEdgeScroll = (el: HTMLElement | null, clientX: number) => {
    if (!el || el.scrollWidth <= el.clientWidth) {
      stopEdgeScroll();
      return;
    }
    const rect = el.getBoundingClientRect();
    const distLeft = clientX - rect.left;
    const distRight = rect.right - clientX;

    if (distLeft >= 0 && distLeft < EDGE_SCROLL_ZONE) {
      const ratio = 1 - distLeft / EDGE_SCROLL_ZONE;
      scrollEl = el;
      scrollVelocity = -Math.max(2, Math.round(ratio * EDGE_SCROLL_MAX_SPEED));
      if (scrollRaf === null) {
        scrollRaf = window.requestAnimationFrame(runEdgeScroll);
      }
    } else if (distRight >= 0 && distRight < EDGE_SCROLL_ZONE) {
      const ratio = 1 - distRight / EDGE_SCROLL_ZONE;
      scrollEl = el;
      scrollVelocity = Math.max(2, Math.round(ratio * EDGE_SCROLL_MAX_SPEED));
      if (scrollRaf === null) {
        scrollRaf = window.requestAnimationFrame(runEdgeScroll);
      }
    } else {
      stopEdgeScroll();
    }
  };

  const clearClickSuppression = () => {
    window.removeEventListener("click", swallowSyntheticClick, true);
    if (clickSuppressTimer !== null) {
      window.clearTimeout(clickSuppressTimer);
      clickSuppressTimer = null;
    }
  };

  const swallowSyntheticClick = (e: MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    clearClickSuppression();
  };

  const armClickSuppression = () => {
    clearClickSuppression();
    window.addEventListener("click", swallowSyntheticClick, true);
    clickSuppressTimer = window.setTimeout(clearClickSuppression, 0);
  };

  const detachListeners = () => {
    window.removeEventListener("pointermove", handlePointerMove);
    window.removeEventListener("pointerup", handlePointerUp);
    window.removeEventListener("pointercancel", handlePointerCancel);
    window.removeEventListener("keydown", handleKeyDown, true);
    window.removeEventListener("blur", handleBlur);
    stopEdgeScroll();
    document.body.classList.remove("is-view-dragging");
    pending = null;
  };

  const handlePointerMove = (e: PointerEvent) => {
    if (!pending || e.pointerId !== pending.pointerId) return;

    if (!pending.active) {
      const dist = Math.hypot(
        e.clientX - pending.startX,
        e.clientY - pending.startY,
      );
      if (dist < VIEW_DRAG_THRESHOLD_PX) return;
      pending.active = true;
      document.body.classList.add("is-view-dragging");
      tabs.startDragView(pending.payload, { x: e.clientX, y: e.clientY });
    }

    e.preventDefault();
    tabs.updateViewDragPos({ x: e.clientX, y: e.clientY });
    const hit = resolveViewDropHit(
      e.clientX,
      e.clientY,
      pending.sourceSwitcherEl,
      pending.payload,
      tabs,
    );
    updateEdgeScroll(hit.tabScrollEl, e.clientX);
    if (!sameDropTarget(tabs.dropTarget(), hit.target)) {
      tabs.setDropTarget(hit.target);
    }
  };

  const handlePointerUp = (e: PointerEvent) => {
    if (!pending || e.pointerId !== pending.pointerId) return;
    const { active, payload, sourceSwitcherEl } = pending;
    if (active) {
      const hit = resolveViewDropHit(
        e.clientX,
        e.clientY,
        sourceSwitcherEl,
        payload,
        tabs,
      );
      detachListeners();
      armClickSuppression();
      if (hit.target) {
        tabs.commitDrop(hit.target);
      } else {
        tabs.endAllDrags();
      }
      return;
    }
    detachListeners();
  };

  const handlePointerCancel = (e: PointerEvent) => {
    if (!pending || e.pointerId !== pending.pointerId) return;
    const wasActive = pending.active;
    detachListeners();
    if (wasActive) {
      armClickSuppression();
      tabs.endAllDrags();
    }
  };

  const handleKeyDown = (e: KeyboardEvent) => {
    if (e.key === "Escape" && pending) {
      const wasActive = pending.active;
      if (wasActive) {
        e.preventDefault();
        e.stopPropagation();
      }
      detachListeners();
      if (wasActive) {
        tabs.endAllDrags();
      }
    }
  };

  const handleBlur = () => {
    if (!pending) return;
    const wasActive = pending.active;
    detachListeners();
    if (wasActive) {
      tabs.endAllDrags();
    }
  };

  const begin = (
    e: PointerEvent,
    payload: ViewDragPayload,
    sourceSwitcherEl: HTMLElement | null,
  ) => {
    if (e.button !== 0) return;
    if (pending) {
      const wasActive = pending.active;
      detachListeners();
      if (wasActive) tabs.endAllDrags();
    }
    pending = {
      pointerId: e.pointerId,
      payload,
      sourceSwitcherEl,
      startX: e.clientX,
      startY: e.clientY,
      active: false,
    };
    window.addEventListener("pointermove", handlePointerMove);
    window.addEventListener("pointerup", handlePointerUp);
    window.addEventListener("pointercancel", handlePointerCancel);
    window.addEventListener("keydown", handleKeyDown, true);
    window.addEventListener("blur", handleBlur);
  };

  const dispose = () => {
    const wasActive = Boolean(pending?.active);
    detachListeners();
    clearClickSuppression();
    if (wasActive) {
      tabs.endAllDrags();
    }
  };

  return { begin, dispose };
}
