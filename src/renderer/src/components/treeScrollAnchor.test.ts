import { describe, expect, test } from "bun:test";
import {
  computeAnchoredScrollTop,
  pickCollapseAllAnchorCandidate,
  resolveTopLevelPathUnderBase,
} from "./treeScrollAnchor";

describe("computeAnchoredScrollTop", () => {
  test("preserves scrollTop when row offset is unchanged within legal bounds", () => {
    expect(
      computeAnchoredScrollTop({
        currentScrollTop: 1200,
        beforeRowOffsetY: 180,
        afterRowOffsetY: 180,
        scrollHeight: 4000,
        clientHeight: 600,
      }),
    ).toBe(1200);
  });

  test("adjusts scrollTop upward when content above the anchored row shrinks", () => {
    // Row moved up by 600px (from 200 to -400), so scrollTop decreases by 600px
    expect(
      computeAnchoredScrollTop({
        currentScrollTop: 1500,
        beforeRowOffsetY: 200,
        afterRowOffsetY: -400,
        scrollHeight: 3400,
        clientHeight: 600,
      }),
    ).toBe(900);
  });

  test("adjusts scrollTop downward when content above the anchored row grows", () => {
    // Row moved down by 350px (from 120 to 470), so scrollTop increases by 350px
    expect(
      computeAnchoredScrollTop({
        currentScrollTop: 400,
        beforeRowOffsetY: 120,
        afterRowOffsetY: 470,
        scrollHeight: 4000,
        clientHeight: 600,
      }),
    ).toBe(750);
  });

  test("clamps cleanly to maxScrollTop when collapsing near bottom shrinks scrollHeight", () => {
    // Desired scrollTop would be 11923, but maxScrollTop is 11990 - 591 = 11399
    expect(
      computeAnchoredScrollTop({
        currentScrollTop: 11399,
        beforeRowOffsetY: 15,
        afterRowOffsetY: 539,
        scrollHeight: 11990,
        clientHeight: 591,
      }),
    ).toBe(11399);
  });

  test("clamps to 0 when collapsed tree fits within viewport", () => {
    expect(
      computeAnchoredScrollTop({
        currentScrollTop: 500,
        beforeRowOffsetY: 100,
        afterRowOffsetY: -200,
        scrollHeight: 420,
        clientHeight: 600,
      }),
    ).toBe(0);
  });

  test("clamps to 0 when desired scrollTop is negative", () => {
    expect(
      computeAnchoredScrollTop({
        currentScrollTop: 100,
        beforeRowOffsetY: 250,
        afterRowOffsetY: 20,
        scrollHeight: 2000,
        clientHeight: 600,
      }),
    ).toBe(0);
  });

  test("handles non-finite inputs defensively", () => {
    expect(
      computeAnchoredScrollTop({
        currentScrollTop: Number.NaN,
        beforeRowOffsetY: 100,
        afterRowOffsetY: 100,
        scrollHeight: 2000,
        clientHeight: 600,
      }),
    ).toBe(0);
    expect(
      computeAnchoredScrollTop({
        currentScrollTop: 300,
        beforeRowOffsetY: Number.NaN,
        afterRowOffsetY: 100,
        scrollHeight: 800,
        clientHeight: 600,
      }),
    ).toBe(200);
  });
});

describe("resolveTopLevelPathUnderBase", () => {
  test("resolves direct child under vault root", () => {
    expect(resolveTopLevelPathUnderBase("notes", "")).toBe("notes");
    expect(resolveTopLevelPathUnderBase("notes/sub/doc.md", "")).toBe("notes");
    expect(resolveTopLevelPathUnderBase("readme.md", "")).toBe("readme.md");
  });

  test("resolves direct child under a scoped folder", () => {
    expect(resolveTopLevelPathUnderBase("docs/api", "docs")).toBe("docs/api");
    expect(resolveTopLevelPathUnderBase("docs/api/v2/spec.md", "docs")).toBe(
      "docs/api",
    );
    expect(resolveTopLevelPathUnderBase("other/file.md", "docs")).toBeNull();
    expect(resolveTopLevelPathUnderBase("docs", "docs")).toBeNull();
  });

  test("returns null for empty path", () => {
    expect(resolveTopLevelPathUnderBase("", "")).toBeNull();
  });
});

describe("pickCollapseAllAnchorCandidate", () => {
  const sampleRows = [
    { path: "01-alpha/note-50.md", top: -40, bottom: -12 },
    { path: "02-beta/note-01.md", top: -10, bottom: 18 },
    { path: "02-beta/note-02.md", top: 19, bottom: 47 },
    { path: "03-gamma", top: 120, bottom: 148 },
    { path: "03-gamma/sub/deep.md", top: 200, bottom: 228 },
  ];

  test("prefers visible focused/selected path and maps nested child to its surviving top-level folder", () => {
    expect(
      pickCollapseAllAnchorCandidate({
        rows: sampleRows,
        viewportHeight: 600,
        baseFolder: "",
        preferredPaths: ["03-gamma/sub/deep.md"],
      }),
    ).toEqual({
      path: "03-gamma",
      rowOffsetY: 200,
    });
  });

  test("ignores preferred path when scrolled out of viewport and falls back to first visible row", () => {
    expect(
      pickCollapseAllAnchorCandidate({
        rows: sampleRows,
        viewportHeight: 600,
        baseFolder: "",
        preferredPaths: ["01-alpha/note-50.md"],
      }),
    ).toEqual({
      path: "02-beta",
      rowOffsetY: 0, // clamped from -10 to 0 so collapsed parent is not clipped above top edge
    });
  });

  test("respects active scope baseFolder", () => {
    expect(
      pickCollapseAllAnchorCandidate({
        rows: [
          { path: "docs/guide/intro.md", top: 40, bottom: 68 },
          { path: "docs/api/http.md", top: 96, bottom: 124 },
        ],
        viewportHeight: 500,
        baseFolder: "docs",
        preferredPaths: ["docs/api/http.md"],
      }),
    ).toEqual({
      path: "docs/api",
      rowOffsetY: 96,
    });
  });

  test("returns null when no rows intersect viewport", () => {
    expect(
      pickCollapseAllAnchorCandidate({
        rows: [{ path: "01-alpha", top: -60, bottom: -32 }],
        viewportHeight: 500,
        baseFolder: "",
      }),
    ).toBeNull();
  });
});
