import { RangeSet, RangeValue, Text } from "@codemirror/state";
import { describe, expect, test } from "bun:test";
import {
  buildFoldIndex,
  clickYToScrollTarget,
  computeMinimapLayout,
  docLineToVisibleRow,
  extractLineSegments,
  MINIMAP_ALWAYS_MIN_WIDTH,
  MINIMAP_AUTO_MIN_WIDTH,
  MINIMAP_MIN_SLIDER_HEIGHT,
  MINIMAP_ROW_PITCH,
  pointerYToVisibleRow,
  shouldShowMinimap,
  sliderTopToScrollTop,
  visibleRowToDocLine,
  visibleRowToOverviewY,
} from "./minimapModel";

class DummyFoldValue extends RangeValue {}
const foldMarker = new DummyFoldValue();

function makeDoc(lineCount: number): Text {
  return Text.of(
    Array.from({ length: lineCount }, (_, i) => `const line${i + 1} = ${i};`),
  );
}

describe("shouldShowMinimap", () => {
  test("never mode always hides", () => {
    expect(
      shouldShowMinimap({
        mode: "never",
        editorWidth: 1200,
        scrollHeight: 5000,
        clientHeight: 600,
      }),
    ).toBe(false);
  });

  test("auto mode requires wide pane (>= 560px) AND vertically scrollable content", () => {
    expect(
      shouldShowMinimap({
        mode: "auto",
        editorWidth: MINIMAP_AUTO_MIN_WIDTH,
        scrollHeight: 1200,
        clientHeight: 600,
      }),
    ).toBe(true);

    // Narrow pane hides even when scrollable
    expect(
      shouldShowMinimap({
        mode: "auto",
        editorWidth: MINIMAP_AUTO_MIN_WIDTH - 1,
        scrollHeight: 1200,
        clientHeight: 600,
      }),
    ).toBe(false);

    // Short non-scrollable file hides even when wide
    expect(
      shouldShowMinimap({
        mode: "auto",
        editorWidth: 1000,
        scrollHeight: 600,
        clientHeight: 600,
      }),
    ).toBe(false);
  });

  test("always mode shows on short files but still protects ultra-narrow panes (< 340px)", () => {
    expect(
      shouldShowMinimap({
        mode: "always",
        editorWidth: MINIMAP_ALWAYS_MIN_WIDTH,
        scrollHeight: 200,
        clientHeight: 600,
      }),
    ).toBe(true);

    expect(
      shouldShowMinimap({
        mode: "always",
        editorWidth: MINIMAP_ALWAYS_MIN_WIDTH - 1,
        scrollHeight: 2000,
        clientHeight: 600,
      }),
    ).toBe(false);
  });
});

describe("buildFoldIndex & O(log F) fold mapping", () => {
  test("identity mapping when no folds exist", () => {
    const doc = makeDoc(50);
    const idx = buildFoldIndex(doc, null);
    expect(idx.totalLines).toBe(50);
    expect(idx.visibleLines).toBe(50);
    expect(idx.spans).toHaveLength(0);
    expect(docLineToVisibleRow(idx, 1)).toBe(0);
    expect(docLineToVisibleRow(idx, 50)).toBe(49);
    expect(visibleRowToDocLine(idx, 0)).toBe(1);
    expect(visibleRowToDocLine(idx, 49)).toBe(50);
  });

  test("skips hidden folded lines and merges overlapping/adjacent folds", () => {
    const doc = makeDoc(30);
    // Fold 1: line 3 end -> line 8 end (hides lines 4..8, 5 hidden lines)
    // Fold 2: line 15 end -> line 20 end (hides lines 16..20, 5 hidden lines)
    // Fold 3 (adjacent): line 20 end -> line 22 end (hides lines 21..22, merges into 16..22)
    const folded = RangeSet.of([
      foldMarker.range(doc.line(3).to, doc.line(8).to),
      foldMarker.range(doc.line(15).to, doc.line(20).to),
      foldMarker.range(doc.line(20).to, doc.line(22).to),
    ]);

    const idx = buildFoldIndex(doc, folded);
    expect(idx.totalLines).toBe(30);
    expect(idx.visibleLines).toBe(30 - 5 - 7); // 18 visible lines
    expect(idx.spans).toHaveLength(2);
    expect(idx.foldStartLines.has(3)).toBe(true);
    expect(idx.foldStartLines.has(15)).toBe(true);

    // Before first fold
    expect(docLineToVisibleRow(idx, 3)).toBe(2);
    // Inside first fold collapses to fold header line 3 -> row 2
    expect(docLineToVisibleRow(idx, 4)).toBe(2);
    expect(docLineToVisibleRow(idx, 8)).toBe(2);
    // Immediately after first fold: line 9 -> row 3
    expect(docLineToVisibleRow(idx, 9)).toBe(3);
    expect(visibleRowToDocLine(idx, 3)).toBe(9);

    // Fold header line 15 -> row 9
    expect(docLineToVisibleRow(idx, 15)).toBe(9);
    // Hidden lines 16..22 collapse onto row 9
    expect(docLineToVisibleRow(idx, 19)).toBe(9);
    expect(docLineToVisibleRow(idx, 22)).toBe(9);
    // Line 23 -> row 10
    expect(docLineToVisibleRow(idx, 23)).toBe(10);
    expect(visibleRowToDocLine(idx, 10)).toBe(23);
    // Last line 30 -> row 17
    expect(docLineToVisibleRow(idx, 30)).toBe(17);
    expect(visibleRowToDocLine(idx, 17)).toBe(30);
  });
});

describe("computeMinimapLayout (short, long, and wordWrap files)", () => {
  test("short/medium file renders 1:1 from row 0 with proportional slider", () => {
    const layout = computeMinimapLayout({
      visibleLines: 120,
      canvasHeight: 600, // capacity = 200 rows
      viewportStartRow: 20,
      viewportEndRow: 50,
      scrollTop: 400,
      maxScrollTop: 1800,
      rowPitch: MINIMAP_ROW_PITCH,
    });

    expect(layout.isScrollableMap).toBe(false);
    expect(layout.windowStartRow).toBe(0);
    expect(layout.windowFirstIntRow).toBe(0);
    expect(layout.windowLastIntRow).toBe(119);
    expect(layout.sliderTop).toBe(20 * MINIMAP_ROW_PITCH);
    expect(layout.sliderHeight).toBe(30 * MINIMAP_ROW_PITCH);
  });

  test("long file (50k lines) slides window smoothly and bounds rendered row count to O(canvasHeight)", () => {
    const layoutMid = computeMinimapLayout({
      visibleLines: 50_000,
      canvasHeight: 600, // capacity = 200 rows
      viewportStartRow: 24_980,
      viewportEndRow: 25_020,
      scrollTop: 500_000,
      maxScrollTop: 1_000_000,
      rowPitch: MINIMAP_ROW_PITCH,
    });

    expect(layoutMid.isScrollableMap).toBe(true);
    expect(layoutMid.capacity).toBe(200);
    expect(
      layoutMid.windowLastIntRow - layoutMid.windowFirstIntRow,
    ).toBeLessThanOrEqual(201);
    expect(layoutMid.windowStartRow).toBeCloseTo(0.5 * (50_000 - 200), 4);
    expect(layoutMid.sliderHeight).toBe(40 * MINIMAP_ROW_PITCH);
    expect(layoutMid.sliderTop).toBeCloseTo(
      0.5 * (600 - layoutMid.sliderHeight),
      4,
    );

    // At bottom of 50k file, slider touches bottom edge cleanly
    const layoutBottom = computeMinimapLayout({
      visibleLines: 50_000,
      canvasHeight: 600,
      viewportStartRow: 49_960,
      viewportEndRow: 50_000,
      scrollTop: 1_000_000,
      maxScrollTop: 1_000_000,
    });
    expect(layoutBottom.windowLastIntRow).toBe(49_999);
    expect(layoutBottom.sliderTop + layoutBottom.sliderHeight).toBeCloseTo(
      600,
      4,
    );
  });

  test("wordWrap with few tall wrapped lines enforces minimum draggable slider height", () => {
    // Only 3 wrapped logical lines fill the entire 600px viewport -> raw height 9px < 18px min
    const layout = computeMinimapLayout({
      visibleLines: 800,
      canvasHeight: 600,
      viewportStartRow: 10.25,
      viewportEndRow: 13.5,
      scrollTop: 2000,
      maxScrollTop: 80_000,
    });
    expect(layout.sliderHeight).toBe(MINIMAP_MIN_SLIDER_HEIGHT);
    expect(layout.sliderTop).toBeGreaterThanOrEqual(0);
    expect(layout.sliderTop + layout.sliderHeight).toBeLessThanOrEqual(600);
  });
});

describe("pointer click & drag coordinate conversion", () => {
  test("dragging slider from top to bottom maps linearly to [0, maxScrollTop]", () => {
    const layout = computeMinimapLayout({
      visibleLines: 2000,
      canvasHeight: 600,
      viewportStartRow: 0,
      viewportEndRow: 40,
      scrollTop: 0,
      maxScrollTop: 40_000,
    });

    expect(sliderTopToScrollTop(layout, -20, 40_000)).toBe(0);
    expect(
      sliderTopToScrollTop(layout, 600 - layout.sliderHeight, 40_000),
    ).toBeCloseTo(40_000, 4);
    expect(
      sliderTopToScrollTop(layout, (600 - layout.sliderHeight) / 2, 40_000),
    ).toBeCloseTo(20_000, 4);
  });

  test("clicking minimap track resolves document line and clamped scrollTop", () => {
    const doc = makeDoc(500);
    const foldIndex = buildFoldIndex(doc, null);
    const layout = computeMinimapLayout({
      visibleLines: 500,
      canvasHeight: 600,
      viewportStartRow: 0,
      viewportEndRow: 40,
      scrollTop: 0,
      maxScrollTop: 10_000,
    });

    const topClick = clickYToScrollTarget(layout, 0, 10_000, foldIndex);
    expect(topClick.targetScrollTop).toBe(0);
    expect(topClick.docLine).toBe(1);

    const midClick = clickYToScrollTarget(layout, 300, 10_000, foldIndex);
    expect(midClick.targetScrollTop).toBeCloseTo(5000, 2);
    expect(midClick.docLine).toBeGreaterThan(90);

    const bottomClick = clickYToScrollTarget(layout, 9999, 10_000, foldIndex);
    expect(bottomClick.targetScrollTop).toBe(10_000);
    expect(pointerYToVisibleRow(layout, 9999)).toBeLessThanOrEqual(499);
  });

  test("overview rail Y stays clamped inside canvas bounds", () => {
    expect(visibleRowToOverviewY(0, 1000, 500)).toBe(0);
    expect(visibleRowToOverviewY(999, 1000, 500)).toBe(498);
    expect(visibleRowToOverviewY(5000, 1000, 500)).toBe(498);
  });
});

describe("extractLineSegments (truncation, tabs, CJK, token coalescing)", () => {
  test("coalesces adjacent characters of the same token and expands tabs", () => {
    const line = "\tconst x = 42;";
    const spans = [
      { from: 101, to: 106, colorKey: "keyword" }, // "const"
      { from: 111, to: 113, colorKey: "number" }, // "42"
    ];
    const segs = extractLineSegments(line, 100, 4, spans);
    expect(segs).toEqual([
      { startCol: 4, endCol: 9, colorKey: "keyword" },
      { startCol: 10, endCol: 11, colorKey: "plain" },
      { startCol: 12, endCol: 13, colorKey: "plain" },
      { startCol: 14, endCol: 16, colorKey: "number" },
      { startCol: 16, endCol: 17, colorKey: "plain" },
    ]);
  });

  test("strictly truncates ultra-long minified lines to prevent frame stalls", () => {
    const hugeLine = "a".repeat(250_000);
    const start = performance.now();
    const segs = extractLineSegments(hugeLine, 0, 2, []);
    const elapsedMs = performance.now() - start;

    expect(segs).toEqual([{ startCol: 0, endCol: 100, colorKey: "plain" }]);
    expect(elapsedMs).toBeLessThan(5);
  });

  test("accounts for double-width CJK characters", () => {
    const line = "// 你好";
    const segs = extractLineSegments(line, 0, 2, [
      { from: 0, to: line.length, colorKey: "comment" },
    ]);
    expect(segs).toEqual([
      { startCol: 0, endCol: 2, colorKey: "comment" },
      { startCol: 3, endCol: 7, colorKey: "comment" },
    ]);
  });
});
