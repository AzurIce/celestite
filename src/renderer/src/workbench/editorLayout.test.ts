import { describe, expect, test } from "bun:test";
import {
  activateTabInPane,
  canDropTabOnPane,
  canDropViewOnPane,
  closeTabsInLayout,
  computeLayoutGeometry,
  countDocTabRefs,
  createInitialEditorLayout,
  equalizeSplit,
  focusPane,
  getMultiViewDocIds,
  hitTestPaneDropZone,
  hitTestTabBarInsertIndex,
  isNoOpViewTabBarDrop,
  moveTabInLayout,
  normalizeEditorLayout,
  openNewTabInPane,
  resizeSplitPair,
  splitPaneWithDuplicateTab,
  splitPaneWithNewTab,
  splitPaneWithTab,
  splitRootWithTab,
  type EditorLayoutState,
  type LayoutIdGenerator,
} from "./editorLayout";
import type { TabInstance } from "./types";

function makeTab(
  id: string,
  docId: string,
  editorId = "markdown",
  preview = false,
): TabInstance {
  return {
    id,
    editorId,
    target: { kind: "file", docId },
    preview,
  };
}

function makeIds(): LayoutIdGenerator & { nextTabId: () => string } {
  let p = 2;
  let s = 1;
  let t = 100;
  return {
    nextPaneId: () => `pane-${p++}`,
    nextSplitId: () => `split-${s++}`,
    nextTabId: () => `tab-${t++}`,
  };
}

function stateWithTabs(tabs: TabInstance[]): EditorLayoutState {
  const base = createInitialEditorLayout("pane-1");
  return {
    ...base,
    panes: {
      "pane-1": {
        id: "pane-1",
        tabs,
        activeTabId: tabs[0]?.id ?? null,
      },
    },
  };
}

describe("editorLayout tree invariants and operations", () => {
  test("same-pane tab reordering adjusts index correctly", () => {
    const ids = makeIds();
    const initial = stateWithTabs([
      makeTab("t1", "d1"),
      makeTab("t2", "d2"),
      makeTab("t3", "d3"),
    ]);

    // Move t1 after t2 (insertIndex = 2 -> adjusted to 1)
    const afterForward = moveTabInLayout(
      initial,
      "pane-1",
      "t1",
      "pane-1",
      2,
      ids.nextPaneId,
    );
    expect(afterForward.panes["pane-1"].tabs.map((t) => t.id)).toEqual([
      "t2",
      "t1",
      "t3",
    ]);
    expect(afterForward.panes["pane-1"].activeTabId).toBe("t1");

    // Move t3 before t2 (insertIndex = 0)
    const afterBack = moveTabInLayout(
      afterForward,
      "pane-1",
      "t3",
      "pane-1",
      0,
      ids.nextPaneId,
    );
    expect(afterBack.panes["pane-1"].tabs.map((t) => t.id)).toEqual([
      "t3",
      "t2",
      "t1",
    ]);
  });

  test("blocks self-splitting a single-tab pane", () => {
    const ids = makeIds();
    const single = stateWithTabs([makeTab("t1", "d1")]);

    expect(canDropTabOnPane(single, "pane-1", "pane-1", "right")).toBe(false);
    expect(canDropTabOnPane(single, "pane-1", "pane-1", "center")).toBe(false);

    const unchanged = splitPaneWithTab(
      single,
      "pane-1",
      "t1",
      "pane-1",
      "right",
      ids,
    );
    expect(unchanged).toBe(single);
  });

  test("splits pane, flattens consecutive same-direction splits, and pins preview tab", () => {
    const ids = makeIds();
    const initial = stateWithTabs([
      makeTab("t1", "d1"),
      makeTab("t2", "d2", "markdown", true),
      makeTab("t3", "d3"),
    ]);

    const split1 = splitPaneWithTab(
      initial,
      "pane-1",
      "t2",
      "pane-1",
      "right",
      ids,
    );
    expect(split1.root.type).toBe("split");
    if (split1.root.type === "split") {
      expect(split1.root.direction).toBe("horizontal");
      expect(split1.root.children.length).toBe(2);
      expect(split1.root.sizes).toEqual([0.5, 0.5]);
    }
    expect(split1.activePaneId).toBe("pane-2");
    expect(split1.panes["pane-2"].tabs[0].preview).toBe(false);

    // Split pane-2 right with t3 from pane-1 -> flattens into 3-way horizontal split [0.5, 0.25, 0.25]
    const split2 = splitPaneWithTab(
      split1,
      "pane-1",
      "t3",
      "pane-2",
      "right",
      ids,
    );
    expect(split2.root.type).toBe("split");
    if (split2.root.type === "split") {
      expect(split2.root.direction).toBe("horizontal");
      expect(split2.root.children.length).toBe(3);
      expect(split2.root.sizes[0]).toBeCloseTo(0.5);
      expect(split2.root.sizes[1]).toBeCloseTo(0.25);
      expect(split2.root.sizes[2]).toBeCloseTo(0.25);
    }
  });

  test("cross-pane move collapses emptied source pane and deduplicates identical (docId, editorId)", () => {
    const ids = makeIds();
    const initial = stateWithTabs([makeTab("t1", "d1"), makeTab("t2", "d2")]);
    const split = splitPaneWithTab(
      initial,
      "pane-1",
      "t2",
      "pane-1",
      "right",
      ids,
    );

    // Move t2 back into pane-1 -> pane-2 collapses, root returns to single pane-1
    const merged = moveTabInLayout(
      split,
      "pane-2",
      "t2",
      "pane-1",
      0,
      ids.nextPaneId,
    );
    expect(merged.root).toEqual({ type: "pane", paneId: "pane-1" });
    expect(merged.panes["pane-1"].tabs.map((t) => t.id)).toEqual(["t2", "t1"]);
    expect(merged.activePaneId).toBe("pane-1");

    // Duplicate tab into split, then drag duplicate back -> deduplicates in target pane
    const dup = splitPaneWithDuplicateTab(
      merged,
      "pane-1",
      "t1",
      "right",
      ids,
    )!;
    expect(countDocTabRefs(dup.state, "d1")).toBe(2);

    const deduped = moveTabInLayout(
      dup.state,
      dup.newPaneId,
      dup.newTabId,
      "pane-1",
      0,
      ids.nextPaneId,
    );
    expect(deduped.root).toEqual({ type: "pane", paneId: "pane-1" });
    expect(
      deduped.panes["pane-1"].tabs.filter((t) => t.target.docId === "d1")
        .length,
    ).toBe(1);
    expect(deduped.panes["pane-1"].activeTabId).toBe("t1");
  });

  test("MRU focus fallback when active pane closes", () => {
    const ids = makeIds();
    const initial = stateWithTabs([
      makeTab("t1", "d1"),
      makeTab("t2", "d2"),
      makeTab("t3", "d3"),
    ]);
    let state = splitPaneWithTab(
      initial,
      "pane-1",
      "t2",
      "pane-1",
      "right",
      ids,
    );
    state = splitPaneWithTab(state, "pane-1", "t3", "pane-2", "right", ids);
    // Focus pane-1, then pane-3 -> MRU order is [pane-3, pane-1, pane-2]
    state = focusPane(state, "pane-1");
    state = focusPane(state, "pane-3");
    expect(state.focusOrder).toEqual(["pane-3", "pane-1", "pane-2"]);

    // Close t3 -> pane-3 collapses, focus should return to pane-1 (MRU)
    state = closeTabsInLayout(state, ["t3"], ids.nextPaneId);
    expect(state.activePaneId).toBe("pane-1");
    expect(Object.keys(state.panes).sort()).toEqual(["pane-1", "pane-2"]);
  });

  test("root-level outer split wraps existing horizontal split vertically", () => {
    const ids = makeIds();
    const initial = stateWithTabs([
      makeTab("t1", "d1"),
      makeTab("t2", "d2"),
      makeTab("t3", "d3"),
    ]);
    let state = splitPaneWithTab(
      initial,
      "pane-1",
      "t2",
      "pane-1",
      "right",
      ids,
    );
    state = splitRootWithTab(state, "pane-1", "t3", "bottom", ids);

    expect(state.root.type).toBe("split");
    if (state.root.type === "split") {
      expect(state.root.direction).toBe("vertical");
      expect(state.root.children[0].type).toBe("split");
      expect(state.root.children[1]).toEqual({
        type: "pane",
        paneId: "pane-3",
      });
    }
  });

  test("resizeSplitPair clamps to min ratios and equalizeSplit resets evenly", () => {
    const ids = makeIds();
    const initial = stateWithTabs([makeTab("t1", "d1"), makeTab("t2", "d2")]);
    const split = splitPaneWithTab(
      initial,
      "pane-1",
      "t2",
      "pane-1",
      "right",
      ids,
    );
    const splitId = split.root.type === "split" ? split.root.id : "";

    const resized = resizeSplitPair(split, splitId, 0, 0.45, 0.2, 0.2);
    if (resized.root.type === "split") {
      expect(resized.root.sizes[0]).toBeCloseTo(0.8);
      expect(resized.root.sizes[1]).toBeCloseTo(0.2);
    }

    const equalized = equalizeSplit(resized, splitId);
    if (equalized.root.type === "split") {
      expect(equalized.root.sizes[0]).toBeCloseTo(0.5);
      expect(equalized.root.sizes[1]).toBeCloseTo(0.5);
    }
  });

  test("computeLayoutGeometry tiles exact integer pixels with no gaps and marks top-edge panes", () => {
    const ids = makeIds();
    const initial = stateWithTabs([
      makeTab("t1", "d1"),
      makeTab("t2", "d2"),
      makeTab("t3", "d3"),
    ]);
    let state = splitPaneWithTab(
      initial,
      "pane-1",
      "t2",
      "pane-1",
      "right",
      ids,
    );
    state = splitPaneWithTab(state, "pane-1", "t3", "pane-2", "bottom", ids);

    const geom = computeLayoutGeometry(state.root, 1001, 601);
    const r1 = geom.paneRects["pane-1"];
    const r2 = geom.paneRects["pane-2"];
    const r3 = geom.paneRects["pane-3"];

    expect(r1.left).toBe(0);
    expect(r1.top).toBe(0);
    expect(r1.isTopEdge).toBe(true);
    expect(r2.left).toBe(r1.width);
    expect(r2.top).toBe(0);
    expect(r2.isTopEdge).toBe(true);
    expect(r3.left).toBe(r1.width);
    expect(r3.top).toBe(r2.height);
    expect(r3.isTopEdge).toBe(false);

    expect(r1.width + r2.width).toBe(1001);
    expect(r2.height + r3.height).toBe(601);
    expect(geom.sashes.length).toBe(2);
  });

  test("hitTestPaneDropZone distinguishes 5 zones cleanly with diagonal corners", () => {
    expect(hitTestPaneDropZone(500, 300, 1000, 600)).toBe("center");
    expect(hitTestPaneDropZone(100, 300, 1000, 600)).toBe("left");
    expect(hitTestPaneDropZone(900, 300, 1000, 600)).toBe("right");
    expect(hitTestPaneDropZone(500, 50, 1000, 600)).toBe("top");
    expect(hitTestPaneDropZone(500, 550, 1000, 600)).toBe("bottom");

    // Top-left corner: closer to top (ry=0.05) than left (rx=0.15) -> top
    expect(hitTestPaneDropZone(150, 30, 1000, 600)).toBe("top");
    // Top-left corner: closer to left (rx=0.05) than top (ry=0.15) -> left
    expect(hitTestPaneDropZone(50, 90, 1000, 600)).toBe("left");
  });

  test("normalizeEditorLayout collapses empty panes after partial session restore", () => {
    const ids = makeIds();
    const broken: EditorLayoutState = {
      root: {
        type: "split",
        id: "split-1",
        direction: "horizontal",
        children: [
          { type: "pane", paneId: "pane-1" },
          { type: "pane", paneId: "pane-2" },
        ],
        sizes: [0.5, 0.5],
      },
      panes: {
        "pane-1": {
          id: "pane-1",
          tabs: [makeTab("t1", "d1")],
          activeTabId: "t1",
        },
        "pane-2": { id: "pane-2", tabs: [], activeTabId: null },
      },
      activePaneId: "pane-2",
      focusOrder: ["pane-2", "pane-1"],
    };

    const normalized = normalizeEditorLayout(broken, ids.nextPaneId);
    expect(normalized.root).toEqual({ type: "pane", paneId: "pane-1" });
    expect(normalized.activePaneId).toBe("pane-1");
    expect(Object.keys(normalized.panes)).toEqual(["pane-1"]);
  });

  test("splitPaneWithNewTab opens directly into sole empty pane", () => {
    const ids = makeIds();
    const empty = createInitialEditorLayout("pane-1");
    const next = splitPaneWithNewTab(
      empty,
      "pane-1",
      "right",
      makeTab("t1", "d1"),
      ids,
    );
    expect(next.root).toEqual({ type: "pane", paneId: "pane-1" });
    expect(next.panes["pane-1"].tabs.map((t) => t.id)).toEqual(["t1"]);
    expect(activateTabInPane(next, "pane-1", "t1").activePaneId).toBe("pane-1");
  });

  test("openNewTabInPane opens a distinct view of the same doc at insertIndex without mutating existing tabs", () => {
    const initial = stateWithTabs([
      makeTab("t1", "d1", "notist"),
      makeTab("t2", "d2", "notist"),
    ]);

    const insertedEnd = openNewTabInPane(
      initial,
      "pane-1",
      makeTab("t3", "d1", "notist-ir"),
    );
    expect(insertedEnd.reusedExisting).toBe(false);
    expect(
      insertedEnd.state.panes["pane-1"].tabs.map((t) => [
        t.id,
        t.target.docId,
        t.editorId,
      ]),
    ).toEqual([
      ["t1", "d1", "notist"],
      ["t2", "d2", "notist"],
      ["t3", "d1", "notist-ir"],
    ]);
    expect(insertedEnd.state.panes["pane-1"].activeTabId).toBe("t3");

    // Insert a third view at index 0
    const insertedStart = openNewTabInPane(
      insertedEnd.state,
      "pane-1",
      makeTab("t4", "d1", "plain-text"),
      0,
    );
    expect(insertedStart.reusedExisting).toBe(false);
    expect(
      insertedStart.state.panes["pane-1"].tabs.map((t) => [t.id, t.editorId]),
    ).toEqual([
      ["t4", "plain-text"],
      ["t1", "notist"],
      ["t2", "notist"],
      ["t3", "notist-ir"],
    ]);
    expect(insertedStart.state.panes["pane-1"].activeTabId).toBe("t4");

    // Re-opening an identical (docId, editorId) reuses and optionally moves it without touching other views
    const reused = openNewTabInPane(
      insertedStart.state,
      "pane-1",
      makeTab("t5", "d1", "notist-ir"),
      1,
    );
    expect(reused.reusedExisting).toBe(true);
    expect(reused.tabId).toBe("t3");
    expect(
      reused.state.panes["pane-1"].tabs.map((t) => [t.id, t.editorId]),
    ).toEqual([
      ["t4", "plain-text"],
      ["t3", "notist-ir"],
      ["t1", "notist"],
      ["t2", "notist"],
    ]);
    expect(reused.state.panes["pane-1"].activeTabId).toBe("t3");
  });

  test("canDropViewOnPane allows self-splitting single-tab panes and guards redundant center drops", () => {
    const single = stateWithTabs([makeTab("t1", "d1", "notist", false)]);

    // Splitting a single-tab pane is allowed for both active and inactive views
    expect(canDropViewOnPane(single, "d1", "notist", "pane-1", "right")).toBe(
      true,
    );
    expect(
      canDropViewOnPane(single, "d1", "plain-text", "pane-1", "bottom"),
    ).toBe(true);

    // Center drop is blocked only when identical (docId, editorId) is already active & pinned
    expect(canDropViewOnPane(single, "d1", "notist", "pane-1", "center")).toBe(
      false,
    );
    expect(
      canDropViewOnPane(single, "d1", "notist-ir", "pane-1", "center"),
    ).toBe(true);

    // Preview active tab can still be pinned/activated via center drop
    const previewSingle = stateWithTabs([makeTab("t1", "d1", "notist", true)]);
    expect(
      canDropViewOnPane(previewSingle, "d1", "notist", "pane-1", "center"),
    ).toBe(true);
  });

  test("isNoOpViewTabBarDrop and hitTestTabBarInsertIndex handle insertion slots accurately", () => {
    const state = stateWithTabs([
      makeTab("t1", "d1", "notist"),
      makeTab("t2", "d2", "notist"),
    ]);

    // Same active (d1, notist) at adjacent slots 0/1 is a no-op, but moving after t2 (index 2) is not
    expect(isNoOpViewTabBarDrop(state, "d1", "notist", "pane-1", 0)).toBe(true);
    expect(isNoOpViewTabBarDrop(state, "d1", "notist", "pane-1", 1)).toBe(true);
    expect(isNoOpViewTabBarDrop(state, "d1", "notist", "pane-1", 2)).toBe(
      false,
    );

    // Different view of d1 is never a no-op at any slot
    expect(isNoOpViewTabBarDrop(state, "d1", "notist-ir", "pane-1", 0)).toBe(
      false,
    );
    expect(isNoOpViewTabBarDrop(state, "d1", "notist-ir", "pane-1", 1)).toBe(
      false,
    );

    // Horizontal hit testing across tab midpoints
    const ranges = [
      { left: 0, right: 100 },
      { left: 100, right: 200 },
      { left: 200, right: 300 },
    ];
    expect(hitTestTabBarInsertIndex(10, ranges)).toBe(0);
    expect(hitTestTabBarInsertIndex(50, ranges)).toBe(1);
    expect(hitTestTabBarInsertIndex(149, ranges)).toBe(1);
    expect(hitTestTabBarInsertIndex(151, ranges)).toBe(2);
    expect(hitTestTabBarInsertIndex(290, ranges)).toBe(3);
    expect(hitTestTabBarInsertIndex(420, ranges)).toBe(3);
    expect(hitTestTabBarInsertIndex(20, [])).toBe(0);
  });

  test("getMultiViewDocIds flags only documents with multiple views or multiple tabs in a pane", () => {
    const ids = makeIds();
    const single = stateWithTabs([makeTab("t1", "d1", "notist")]);
    expect(getMultiViewDocIds(single).size).toBe(0);

    // Same doc in two panes with same view -> no disambiguation needed
    const sameViewSplit = splitPaneWithDuplicateTab(
      single,
      "pane-1",
      "t1",
      "right",
      ids,
    )!.state;
    expect(getMultiViewDocIds(sameViewSplit).size).toBe(0);

    // Same doc in two panes with different views -> flagged
    const diffViewSplit = splitPaneWithNewTab(
      single,
      "pane-1",
      "right",
      makeTab("t2", "d1", "plain-text"),
      ids,
    );
    expect(getMultiViewDocIds(diffViewSplit).has("d1")).toBe(true);

    // Same doc in same pane with two views -> flagged
    const samePaneMulti = openNewTabInPane(
      single,
      "pane-1",
      makeTab("t2", "d1", "notist-ir"),
    ).state;
    expect(getMultiViewDocIds(samePaneMulti).has("d1")).toBe(true);
  });
});
