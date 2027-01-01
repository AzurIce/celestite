export interface AnchoredScrollParams {
  currentScrollTop: number;
  beforeRowOffsetY: number;
  afterRowOffsetY: number;
  scrollHeight: number;
  clientHeight: number;
}

export interface TreeRowAnchor {
  path: string;
  rowOffsetY: number;
}

export interface VisibleTreeRowMetrics {
  path: string;
  /** Row top relative to scroll container top (rowRect.top - scrollRect.top). */
  top: number;
  /** Row bottom relative to scroll container top (rowRect.bottom - scrollRect.top). */
  bottom: number;
}

/**
 * Computes the scrollTop needed to keep a tree row anchored at its pre-mutation
 * viewport offset (`beforeRowOffsetY`), cleanly clamped to the legal scroll range
 * `[0, max(0, scrollHeight - clientHeight)]`.
 */
export function computeAnchoredScrollTop(params: AnchoredScrollParams): number {
  const {
    currentScrollTop,
    beforeRowOffsetY,
    afterRowOffsetY,
    scrollHeight,
    clientHeight,
  } = params;

  const safeScrollHeight =
    Number.isFinite(scrollHeight) && scrollHeight > 0 ? scrollHeight : 0;
  const safeClientHeight =
    Number.isFinite(clientHeight) && clientHeight > 0 ? clientHeight : 0;
  const maxScrollTop = Math.max(0, safeScrollHeight - safeClientHeight);

  if (
    !Number.isFinite(currentScrollTop) ||
    !Number.isFinite(beforeRowOffsetY) ||
    !Number.isFinite(afterRowOffsetY)
  ) {
    return Math.max(
      0,
      Math.min(
        maxScrollTop,
        Number.isFinite(currentScrollTop) ? currentScrollTop : 0,
      ),
    );
  }

  const desiredScrollTop =
    currentScrollTop + (afterRowOffsetY - beforeRowOffsetY);
  return Math.max(0, Math.min(maxScrollTop, desiredScrollTop));
}

/**
 * Maps any tree path inside `baseFolder` to its surviving direct child path
 * under `baseFolder` after collapsing all folders within that scope.
 */
export function resolveTopLevelPathUnderBase(
  path: string,
  baseFolder: string,
): string | null {
  if (!path) return null;
  if (!baseFolder) {
    const slash = path.indexOf("/");
    return slash === -1 ? path : path.slice(0, slash);
  }
  const prefix = `${baseFolder}/`;
  if (!path.startsWith(prefix)) return null;
  const rel = path.slice(prefix.length);
  if (!rel) return null;
  const slash = rel.indexOf("/");
  const firstSeg = slash === -1 ? rel : rel.slice(0, slash);
  return `${baseFolder}/${firstSeg}`;
}

function clampAnchorOffsetY(
  top: number,
  bottom: number,
  viewportHeight: number,
): number {
  const rowHeight = Math.max(0, bottom - top);
  const maxOffset = Math.max(0, viewportHeight - rowHeight);
  return Math.max(0, Math.min(maxOffset, top));
}

/**
 * Picks the best surviving top-level row anchor before a "Collapse all" action:
 * 1. Prefer the first preferred path (focused / selected / active) whose row is
 *    currently visible inside the scrollport.
 * 2. Otherwise fall back to the first visible row intersecting the scrollport.
 * Nested paths are mapped to their surviving direct child under `baseFolder`.
 */
export function pickCollapseAllAnchorCandidate(params: {
  rows: readonly VisibleTreeRowMetrics[];
  viewportHeight: number;
  baseFolder: string;
  preferredPaths?: readonly (string | null | undefined)[];
}): TreeRowAnchor | null {
  const { rows, viewportHeight, baseFolder, preferredPaths = [] } = params;
  if (
    rows.length === 0 ||
    !Number.isFinite(viewportHeight) ||
    viewportHeight <= 0
  ) {
    return null;
  }

  const isVisible = (row: VisibleTreeRowMetrics) =>
    row.bottom > 1 && row.top < viewportHeight;

  const byPath = new Map<string, VisibleTreeRowMetrics>();
  for (const row of rows) {
    byPath.set(row.path, row);
  }

  for (const pref of preferredPaths) {
    if (!pref) continue;
    const row = byPath.get(pref);
    if (!row || !isVisible(row)) continue;
    const survivingPath = resolveTopLevelPathUnderBase(row.path, baseFolder);
    if (!survivingPath) continue;
    return {
      path: survivingPath,
      rowOffsetY: clampAnchorOffsetY(row.top, row.bottom, viewportHeight),
    };
  }

  for (const row of rows) {
    if (!isVisible(row)) continue;
    const survivingPath = resolveTopLevelPathUnderBase(row.path, baseFolder);
    if (!survivingPath) continue;
    return {
      path: survivingPath,
      rowOffsetY: clampAnchorOffsetY(row.top, row.bottom, viewportHeight),
    };
  }

  return null;
}

export function findTreeRowByPath(
  scrollEl: HTMLElement | undefined,
  path: string,
): HTMLElement | null {
  if (!scrollEl || !path) return null;
  const rows = scrollEl.querySelectorAll<HTMLElement>("[data-tree-path]");
  for (const row of rows) {
    if (row.dataset.treePath === path) {
      return row;
    }
  }
  return null;
}

export function captureTreeRowAnchor(
  scrollEl: HTMLElement | undefined,
  path: string,
): TreeRowAnchor | null {
  if (!scrollEl || !path) return null;
  const row = findTreeRowByPath(scrollEl, path);
  if (!row) return null;
  const scrollRect = scrollEl.getBoundingClientRect();
  const rowRect = row.getBoundingClientRect();
  return {
    path,
    rowOffsetY: rowRect.top - scrollRect.top,
  };
}

export function captureCollapseAllAnchor(
  scrollEl: HTMLElement | undefined,
  baseFolder: string,
  preferredPaths: readonly (string | null | undefined)[] = [],
): TreeRowAnchor | null {
  if (!scrollEl) return null;
  const scrollRect = scrollEl.getBoundingClientRect();
  const rowEls = scrollEl.querySelectorAll<HTMLElement>("[data-tree-path]");
  const rows: VisibleTreeRowMetrics[] = [];
  for (const el of rowEls) {
    const path = el.dataset.treePath;
    if (!path) continue;
    const rect = el.getBoundingClientRect();
    rows.push({
      path,
      top: rect.top - scrollRect.top,
      bottom: rect.bottom - scrollRect.top,
    });
  }
  return pickCollapseAllAnchorCandidate({
    rows,
    viewportHeight: scrollEl.clientHeight,
    baseFolder,
    preferredPaths,
  });
}

export function restoreTreeRowAnchor(
  scrollEl: HTMLElement | undefined,
  anchor: TreeRowAnchor | null,
): number | null {
  if (!scrollEl || !anchor) return null;
  const row = findTreeRowByPath(scrollEl, anchor.path);
  if (!row) return null;
  const scrollRect = scrollEl.getBoundingClientRect();
  const rowRect = row.getBoundingClientRect();
  const afterRowOffsetY = rowRect.top - scrollRect.top;
  const nextScrollTop = computeAnchoredScrollTop({
    currentScrollTop: scrollEl.scrollTop,
    beforeRowOffsetY: anchor.rowOffsetY,
    afterRowOffsetY,
    scrollHeight: scrollEl.scrollHeight,
    clientHeight: scrollEl.clientHeight,
  });
  if (Math.abs(scrollEl.scrollTop - nextScrollTop) >= 0.5) {
    scrollEl.scrollTop = nextScrollTop;
  }
  return scrollEl.scrollTop;
}
