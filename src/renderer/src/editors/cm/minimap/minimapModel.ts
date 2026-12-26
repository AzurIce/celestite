import type { RangeSet, RangeValue, Text } from "@codemirror/state";
import type { MinimapMode } from "../../../../../shared/ipc";

export const MINIMAP_WIDTH = 80;
export const MINIMAP_RIGHT_GUTTER = 6;
export const MINIMAP_ROW_HEIGHT = 2;
export const MINIMAP_ROW_GAP = 1;
export const MINIMAP_ROW_PITCH = MINIMAP_ROW_HEIGHT + MINIMAP_ROW_GAP;
export const MINIMAP_MAX_COLS = 100;
export const MINIMAP_SCAN_MAX_CHARS = 120;
export const MINIMAP_OVERVIEW_GUTTER_W = 4;
export const MINIMAP_AUTO_MIN_WIDTH = 560;
export const MINIMAP_ALWAYS_MIN_WIDTH = 340;
export const MINIMAP_MIN_SLIDER_HEIGHT = 18;
export const MINIMAP_SCROLLABLE_EPSILON = 2;

export interface HiddenLineSpan {
  /** First 1-based hidden document line (inclusive). */
  startLine: number;
  /** Last 1-based hidden document line (inclusive). */
  endLine: number;
  /** Total hidden lines strictly before `startLine`. */
  hiddenBefore: number;
}

export interface FoldIndex {
  readonly totalLines: number;
  readonly visibleLines: number;
  readonly spans: readonly HiddenLineSpan[];
  /** 1-based document line numbers that begin a folded block. */
  readonly foldStartLines: ReadonlySet<number>;
}

export interface MinimapVisibilityInput {
  mode: MinimapMode;
  editorWidth: number;
  scrollHeight: number;
  clientHeight: number;
}

export interface MinimapLayoutInput {
  visibleLines: number;
  canvasHeight: number;
  /** 0-based (possibly fractional) visible row at the top of the editor viewport. */
  viewportStartRow: number;
  /** 0-based (possibly fractional) visible row at the bottom of the editor viewport. */
  viewportEndRow: number;
  scrollTop: number;
  maxScrollTop: number;
  rowPitch?: number;
}

export interface MinimapLayout {
  readonly visibleLines: number;
  readonly canvasHeight: number;
  readonly rowPitch: number;
  readonly capacity: number;
  readonly isScrollableMap: boolean;
  /** 0-based fractional visible row aligned with canvas y = 0. */
  readonly windowStartRow: number;
  /** First integer 0-based visible row to render. */
  readonly windowFirstIntRow: number;
  /** Last integer 0-based visible row to render (inclusive). */
  readonly windowLastIntRow: number;
  readonly contentHeight: number;
  readonly sliderTop: number;
  readonly sliderHeight: number;
  readonly scrollFraction: number;
}

export interface ColoredDocSpan {
  from: number;
  to: number;
  colorKey: string;
}

export interface LineStripeSegment {
  startCol: number;
  endCol: number;
  colorKey: string;
}

function clamp(value: number, min: number, max: number): number {
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

function clamp01(value: number): number {
  return clamp(value, 0, 1);
}

/**
 * Determines whether the minimap should be visible for the given mode and
 * pane geometry.
 */
export function shouldShowMinimap(input: MinimapVisibilityInput): boolean {
  if (input.mode === "never") return false;
  if (input.mode === "always") {
    return input.editorWidth >= MINIMAP_ALWAYS_MIN_WIDTH;
  }
  const isVerticallyScrollable =
    input.scrollHeight > input.clientHeight + MINIMAP_SCROLLABLE_EPSILON;
  return input.editorWidth >= MINIMAP_AUTO_MIN_WIDTH && isVerticallyScrollable;
}

/**
 * Builds a compact sorted index of lines hidden inside CM6 fold ranges so
 * `docLine <-> visibleRow` conversions run in O(log F) without O(N) tables.
 */
export function buildFoldIndex(
  doc: Text,
  folded: RangeSet<RangeValue> | null,
): FoldIndex {
  const totalLines = Math.max(1, doc.lines);
  if (!folded || folded.size === 0) {
    return {
      totalLines,
      visibleLines: totalLines,
      spans: [],
      foldStartLines: new Set(),
    };
  }

  const raw: Array<{ startLine: number; endLine: number }> = [];
  const foldStartLines = new Set<number>();

  const cursor = folded.iter();
  while (cursor.value) {
    const from = clamp(cursor.from, 0, doc.length);
    const to = clamp(cursor.to, from, doc.length);
    const fromLine = doc.lineAt(from).number;
    const toLine = doc.lineAt(to).number;
    if (toLine > fromLine) {
      foldStartLines.add(fromLine);
      raw.push({ startLine: fromLine + 1, endLine: toLine });
    }
    cursor.next();
  }

  if (raw.length === 0) {
    return {
      totalLines,
      visibleLines: totalLines,
      spans: [],
      foldStartLines,
    };
  }

  raw.sort((a, b) => a.startLine - b.startLine || a.endLine - b.endLine);

  const spans: HiddenLineSpan[] = [];
  let hiddenTotal = 0;
  for (const item of raw) {
    const prev = spans[spans.length - 1];
    if (prev && item.startLine <= prev.endLine + 1) {
      if (item.endLine > prev.endLine) {
        hiddenTotal += item.endLine - prev.endLine;
        prev.endLine = item.endLine;
      }
    } else {
      spans.push({
        startLine: item.startLine,
        endLine: item.endLine,
        hiddenBefore: hiddenTotal,
      });
      hiddenTotal += item.endLine - item.startLine + 1;
    }
  }

  return {
    totalLines,
    visibleLines: Math.max(1, totalLines - hiddenTotal),
    spans,
    foldStartLines,
  };
}

/**
 * Converts a 1-based document line number to its 0-based visible row index
 * using O(log F) binary search. Lines hidden inside a fold map to the fold
 * header row immediately preceding the hidden span.
 */
export function docLineToVisibleRow(index: FoldIndex, docLine: number): number {
  const clampedLine = clamp(Math.floor(docLine), 1, index.totalLines);
  const { spans } = index;
  if (spans.length === 0) return clampedLine - 1;

  // Find the last span with span.startLine <= clampedLine.
  let lo = 0;
  let hi = spans.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (spans[mid].startLine <= clampedLine) {
      found = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }

  if (found === -1) return clampedLine - 1;
  const span = spans[found];
  if (clampedLine <= span.endLine) {
    // Hidden line collapses onto its fold header line (startLine - 1).
    const headerLine = Math.max(1, span.startLine - 1);
    return clamp(headerLine - 1 - span.hiddenBefore, 0, index.visibleLines - 1);
  }
  const hiddenUpToSpan =
    span.hiddenBefore + (span.endLine - span.startLine + 1);
  return clamp(clampedLine - 1 - hiddenUpToSpan, 0, index.visibleLines - 1);
}

/**
 * Converts a 0-based visible row index back to its 1-based document line
 * number in O(log F) time.
 */
export function visibleRowToDocLine(
  index: FoldIndex,
  visibleRow: number,
): number {
  const row = clamp(Math.floor(visibleRow), 0, index.visibleLines - 1);
  const { spans } = index;
  if (spans.length === 0) return row + 1;

  // For each span i, the number of visible rows strictly before span[i].startLine
  // is `visibleBefore = (span.startLine - 1) - span.hiddenBefore`.
  // Find the last span with visibleBefore <= row.
  let lo = 0;
  let hi = spans.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const span = spans[mid];
    const visibleBefore = span.startLine - 1 - span.hiddenBefore;
    if (visibleBefore <= row) {
      found = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }

  if (found === -1) return row + 1;
  const span = spans[found];
  const hiddenUpToSpan =
    span.hiddenBefore + (span.endLine - span.startLine + 1);
  return clamp(row + 1 + hiddenUpToSpan, 1, index.totalLines);
}

/**
 * Computes Zed/VS Code proportional minimap window & viewport slider geometry.
 *
 * - Short/medium files (`visibleLines <= capacity`): 1:1 display from top.
 * - Long files (`visibleLines > capacity`): slides a `capacity`-row window
 *   proportionally with `scrollFraction` while moving the slider cleanly from
 *   top to bottom of the canvas.
 */
export function computeMinimapLayout(input: MinimapLayoutInput): MinimapLayout {
  const rowPitch = Math.max(1, input.rowPitch ?? MINIMAP_ROW_PITCH);
  const visibleLines = Math.max(1, Math.floor(input.visibleLines));
  const canvasHeight = Math.max(1, input.canvasHeight);
  const capacity = Math.max(1, Math.floor(canvasHeight / rowPitch));
  const isScrollableMap = visibleLines > capacity;
  const scrollFraction =
    input.maxScrollTop > 0 ? clamp01(input.scrollTop / input.maxScrollTop) : 0;

  const viewportRowSpan = Math.max(
    1,
    input.viewportEndRow - input.viewportStartRow,
  );
  const contentHeight = Math.min(canvasHeight, visibleLines * rowPitch);
  const rawSliderHeight = viewportRowSpan * rowPitch;
  const sliderHeight = clamp(
    rawSliderHeight,
    Math.min(MINIMAP_MIN_SLIDER_HEIGHT, canvasHeight),
    canvasHeight,
  );

  let windowStartRow: number;
  let sliderTop: number;

  if (!isScrollableMap) {
    windowStartRow = 0;
    const maxSliderTop = Math.max(
      0,
      Math.min(canvasHeight, contentHeight) - sliderHeight,
    );
    const byLine = input.viewportStartRow * rowPitch;
    sliderTop = clamp(byLine, 0, maxSliderTop);
  } else {
    const maxWindowStart = visibleLines - capacity;
    windowStartRow = scrollFraction * maxWindowStart;
    const maxSliderTop = Math.max(0, canvasHeight - sliderHeight);
    sliderTop = scrollFraction * maxSliderTop;
  }

  const windowFirstIntRow = clamp(
    Math.floor(windowStartRow),
    0,
    visibleLines - 1,
  );
  const windowLastIntRow = clamp(
    Math.ceil(windowStartRow + capacity),
    windowFirstIntRow,
    visibleLines - 1,
  );

  return {
    visibleLines,
    canvasHeight,
    rowPitch,
    capacity,
    isScrollableMap,
    windowStartRow,
    windowFirstIntRow,
    windowLastIntRow,
    contentHeight,
    sliderTop,
    sliderHeight,
    scrollFraction,
  };
}

/**
 * Maps a CSS y-coordinate within the minimap canvas to a 0-based visible row.
 */
export function pointerYToVisibleRow(layout: MinimapLayout, y: number): number {
  const clampedY = clamp(y, 0, layout.canvasHeight);
  return clamp(
    layout.windowStartRow + clampedY / layout.rowPitch,
    0,
    layout.visibleLines - 1,
  );
}

/**
 * Maps a desired slider top position (in CSS px) during dragging back to an
 * editor `scrollTop` value.
 */
export function sliderTopToScrollTop(
  layout: MinimapLayout,
  nextSliderTop: number,
  maxScrollTop: number,
): number {
  if (maxScrollTop <= 0) return 0;
  const trackHeight = layout.isScrollableMap
    ? layout.canvasHeight - layout.sliderHeight
    : Math.min(layout.canvasHeight, layout.contentHeight) - layout.sliderHeight;
  if (trackHeight <= 0) return 0;
  const fraction = clamp01(nextSliderTop / trackHeight);
  return fraction * maxScrollTop;
}

/**
 * Computes the jump target when clicking on the minimap track outside the
 * slider: centers the slider around `y` and resolves both the corresponding
 * document line and proportional `scrollTop`.
 */
export function clickYToScrollTarget(
  layout: MinimapLayout,
  y: number,
  maxScrollTop: number,
  foldIndex: FoldIndex,
): { docLine: number; targetScrollTop: number; nextSliderTop: number } {
  const desiredSliderTop = y - layout.sliderHeight / 2;
  const trackMax = layout.isScrollableMap
    ? Math.max(0, layout.canvasHeight - layout.sliderHeight)
    : Math.max(
        0,
        Math.min(layout.canvasHeight, layout.contentHeight) -
          layout.sliderHeight,
      );
  const nextSliderTop = clamp(desiredSliderTop, 0, trackMax);
  const targetScrollTop = sliderTopToScrollTop(
    layout,
    nextSliderTop,
    maxScrollTop,
  );
  const visibleRow = pointerYToVisibleRow(layout, y);
  const docLine = visibleRowToDocLine(foldIndex, visibleRow);
  return { docLine, targetScrollTop, nextSliderTop };
}

/**
 * Maps any 0-based visible row onto the full-document overview rail (`0..canvasHeight`).
 */
export function visibleRowToOverviewY(
  visibleRow: number,
  visibleLines: number,
  canvasHeight: number,
): number {
  if (visibleLines <= 1 || canvasHeight <= 0) return 0;
  const ratio = clamp01(visibleRow / Math.max(1, visibleLines - 1));
  return ratio * Math.max(0, canvasHeight - 2);
}

function isWideCodePoint(code: number): boolean {
  return (
    (code >= 0x1100 && code <= 0x115f) ||
    (code >= 0x2e80 && code <= 0xa4cf) ||
    (code >= 0xac00 && code <= 0xd7a3) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xfe10 && code <= 0xfe6f) ||
    (code >= 0xff01 && code <= 0xff60) ||
    (code >= 0xffe0 && code <= 0xffe6)
  );
}

/**
 * Converts a single source line and its sorted overlapping colored spans into
 * coalesced visual column stripes for Canvas 2D rendering.
 *
 * Strictly truncates scanning at `scanMaxChars` (default 120) and stops at
 * `maxCols` (default 100) so minified single-line files never stall the frame.
 */
export function extractLineSegments(
  lineText: string,
  lineFrom: number,
  tabSize: number,
  spans: readonly ColoredDocSpan[],
  defaultColorKey = "plain",
  maxCols = MINIMAP_MAX_COLS,
  scanMaxChars = MINIMAP_SCAN_MAX_CHARS,
): LineStripeSegment[] {
  const limit = Math.min(lineText.length, scanMaxChars);
  if (limit === 0 || maxCols <= 0) return [];

  const safeTab = Math.max(1, Math.min(16, Math.floor(tabSize) || 2));
  const segments: LineStripeSegment[] = [];
  let spanIdx = 0;
  let col = 0;

  let curStart = -1;
  let curEnd = -1;
  let curColor = "";

  const flush = () => {
    if (curStart >= 0 && curEnd > curStart) {
      segments.push({
        startCol: curStart,
        endCol: curEnd,
        colorKey: curColor,
      });
    }
    curStart = -1;
    curEnd = -1;
    curColor = "";
  };

  for (let i = 0; i < limit && col < maxCols; i += 1) {
    const code = lineText.charCodeAt(i);
    if (code === 0x20 || code === 0x0d) {
      // Space / CR
      flush();
      col += 1;
      continue;
    }
    if (code === 0x09) {
      // Tab
      flush();
      const step = safeTab - (col % safeTab);
      col += step;
      continue;
    }

    const absPos = lineFrom + i;
    while (spanIdx < spans.length && spans[spanIdx].to <= absPos) {
      spanIdx += 1;
    }
    const activeSpan =
      spanIdx < spans.length &&
      spans[spanIdx].from <= absPos &&
      spans[spanIdx].to > absPos
        ? spans[spanIdx]
        : null;

    const colorKey = activeSpan ? activeSpan.colorKey : defaultColorKey;
    const width = isWideCodePoint(code) ? 2 : 1;
    const nextCol = Math.min(maxCols, col + width);

    if (curStart >= 0 && curColor === colorKey && curEnd === col) {
      curEnd = nextCol;
    } else {
      flush();
      curStart = col;
      curEnd = nextCol;
      curColor = colorKey;
    }

    col = nextCol;
  }

  flush();
  return segments;
}
