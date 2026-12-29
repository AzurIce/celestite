import { describe, expect, test } from "bun:test";
import type { VaultSearchResult } from "../../../shared/ipc";
import { renderMarkdownFallbackDocument } from "../mobile/markdownFallback";
import {
  applyDirtyBufferOverrides,
  buildFuzzyHighlightSegments,
  buildMobileFileJumpSections,
  buildQuickOpenCandidates,
  findNotistElementForLine,
  fuzzyFilterFilePaths,
  groupSearchMatchesByFile,
  parseGlobInput,
  parseQuickOpenQuery,
  trimSnippetForNarrowSidebar,
} from "./searchModel";

describe("searchModel pure logic", () => {
  test("parseQuickOpenQuery parses :line, :line:col, bare :line, and non-numeric colons", () => {
    expect(parseQuickOpenQuery("notes/spec.md:42")).toEqual({
      fileQuery: "notes/spec.md",
      line: 42,
      column: null,
    });
    expect(parseQuickOpenQuery("notes/spec.md:42:10")).toEqual({
      fileQuery: "notes/spec.md",
      line: 42,
      column: 10,
    });
    expect(parseQuickOpenQuery(":18")).toEqual({
      fileQuery: "",
      line: 18,
      column: null,
    });
    expect(parseQuickOpenQuery("notes/spec.md:")).toEqual({
      fileQuery: "notes/spec.md",
      line: null,
      column: null,
    });
    expect(parseQuickOpenQuery("foo:bar")).toEqual({
      fileQuery: "foo:bar",
      line: null,
      column: null,
    });
  });

  test("fuzzyFilterFilePaths and buildFuzzyHighlightSegments rank and highlight accurately", () => {
    const files = [
      "notes/archive/design.md",
      "design.md",
      "docs/design-system.md",
      "src/d_e_s_i_g_n.ts",
    ];
    const ranked = fuzzyFilterFilePaths(files, "design");
    expect(ranked[0]?.path).toBe("design.md");
    expect(ranked[1]?.path).toBe("notes/archive/design.md");
    expect(ranked[2]?.path).toBe("docs/design-system.md");

    const segments = buildFuzzyHighlightSegments("design-system.md", "des");
    expect(segments[0]).toEqual({ text: "des", matched: true });
    expect(segments[1]).toEqual({ text: "ign-system.md", matched: false });
  });

  test("groupSearchMatchesByFile groups deterministically and sorts by line/column", () => {
    const groups = groupSearchMatchesByFile([
      {
        path: "b/two.md",
        line: 10,
        column: 5,
        lineText: "second",
        matchStart: 0,
        matchEnd: 6,
      },
      {
        path: "a/one.md",
        line: 8,
        column: 3,
        lineText: "later line",
        matchStart: 0,
        matchEnd: 5,
      },
      {
        path: "a/one.md",
        line: 2,
        column: 1,
        lineText: "earlier line",
        matchStart: 0,
        matchEnd: 7,
      },
    ]);

    expect(groups.map((g) => g.path)).toEqual(["a/one.md", "b/two.md"]);
    expect(groups[0]?.fileName).toBe("one.md");
    expect(groups[0]?.dir).toBe("a");
    expect(groups[0]?.matches.map((m) => m.line)).toEqual([2, 8]);
  });

  test("applyDirtyBufferOverrides replaces stale disk matches, reflects live edits, and honors options", () => {
    const diskResult: VaultSearchResult = {
      query: "alpha",
      engine: "rg",
      truncated: false,
      fileCount: 2,
      matches: [
        {
          path: "notes/a.md",
          line: 1,
          column: 1,
          lineText: "alpha on disk",
          matchStart: 0,
          matchEnd: 5,
        },
        {
          path: "notes/b.md",
          line: 3,
          column: 1,
          lineText: "alpha stays on disk",
          matchStart: 0,
          matchEnd: 5,
        },
      ],
    };

    // Dirty buffer removes alpha from a.md and adds alpha on line 4 of c.md (and alphabet which wholeWord must reject)
    const updated = applyDirtyBufferOverrides(
      diskResult,
      [
        { path: "notes/a.md", content: "nothing here anymore\n" },
        {
          path: "notes/c.md",
          content: "line1\nline2\nalphabet\nmatched alpha word\n",
        },
      ],
      {
        wholeWord: true,
        includeGlobs: ["*.md"],
      },
    );

    expect(updated.fileCount).toBe(2);
    expect(updated.matches.map((m) => `${m.path}:${m.line}`)).toEqual([
      "notes/b.md:3",
      "notes/c.md:4",
    ]);
    expect(updated.matches[1]?.column).toBe(9);
    expect(
      updated.matches[1]?.lineText.slice(
        updated.matches[1]!.matchStart,
        updated.matches[1]!.matchEnd,
      ),
    ).toBe("alpha");
  });

  test("parseGlobInput splits comma-separated globs cleanly", () => {
    expect(parseGlobInput(" *.md , notes\\** ,  ")).toEqual([
      "*.md",
      "notes/**",
    ]);
  });

  test("trimSnippetForNarrowSidebar keeps matches visible by trimming long prefixes cleanly", () => {
    // Short prefix (<= 12) stays intact while stripping leading indentation
    const shortLine = "    - Ship CelestiteNeedle unified search";
    const shortStart = shortLine.indexOf("CelestiteNeedle");
    const shortRes = trimSnippetForNarrowSidebar(
      shortLine,
      shortStart,
      shortStart + "CelestiteNeedle".length,
    );
    expect(shortRes.lineText).toBe("- Ship CelestiteNeedle unified search");
    expect(
      shortRes.lineText.slice(shortRes.matchStart, shortRes.matchEnd),
    ).toBe("CelestiteNeedle");

    // Long prefix (> 12) snaps at word boundary with leading ellipsis
    const deepLine =
      "LiveDirtySearchToken777 Here is the deep CelestiteNeedle anchor paragraph";
    const deepStart = deepLine.indexOf("CelestiteNeedle");
    const deepRes = trimSnippetForNarrowSidebar(
      deepLine,
      deepStart,
      deepStart + "CelestiteNeedle".length,
    );
    expect(deepRes.lineText.startsWith("…")).toBe(true);
    expect(deepRes.matchStart).toBeLessThanOrEqual(13);
    expect(deepRes.lineText.slice(deepRes.matchStart, deepRes.matchEnd)).toBe(
      "CelestiteNeedle",
    );

    // README-style sentence preserves clean word lead before match
    const readmeLine =
      "Welcome to the unified CelestiteNeedle vault search verification workspace.";
    const readmeStart = readmeLine.indexOf("CelestiteNeedle");
    const readmeRes = trimSnippetForNarrowSidebar(
      readmeLine,
      readmeStart,
      readmeStart + "CelestiteNeedle".length,
    );
    expect(readmeRes.lineText).toBe(
      "…unified CelestiteNeedle vault search verification workspace.",
    );
    expect(
      readmeRes.lineText.slice(readmeRes.matchStart, readmeRes.matchEnd),
    ).toBe("CelestiteNeedle");
  });
});

describe("QuickOpenModal, MobileSearchSheet, and NotistReaderView helpers", () => {
  test("buildQuickOpenCandidates prioritizes open tabs then recent files on empty query and honors scope", () => {
    const files = ["README.md", "notes/a.md", "notes/b.md", "projects/spec.md"];
    const emptyAll = buildQuickOpenCandidates({
      files,
      openTabPaths: ["notes/b.md"],
      recentPaths: ["projects/spec.md", "notes/b.md"],
      fileQuery: "",
      scope: "",
    });
    expect(emptyAll.map((c) => [c.path, c.badge])).toEqual([
      ["notes/b.md", "open"],
      ["projects/spec.md", "recent"],
      ["README.md", undefined],
      ["notes/a.md", undefined],
    ]);

    const scoped = buildQuickOpenCandidates({
      files,
      openTabPaths: ["notes/b.md"],
      recentPaths: ["projects/spec.md"],
      fileQuery: "",
      scope: "notes",
    });
    expect(scoped.map((c) => c.path)).toEqual(["notes/b.md", "notes/a.md"]);
  });

  test("buildMobileFileJumpSections pins recentReads on empty query and deduplicates files", () => {
    const sections = buildMobileFileJumpSections({
      files: ["notes/a.md", "notes/b.md", "projects/c.md"],
      recentReads: [
        { path: "notes/b.md", name: "b.md", visitedAt: 200 },
        { path: "projects/c.md", name: "c.md", visitedAt: 100 },
      ],
      query: "",
      scope: "",
    });
    expect(sections.recent.map((r) => r.path)).toEqual([
      "notes/b.md",
      "projects/c.md",
    ]);
    expect(sections.files.map((f) => f.path)).toEqual(["notes/a.md"]);
    expect(sections.flat.map((f) => f.path)).toEqual([
      "notes/b.md",
      "projects/c.md",
      "notes/a.md",
    ]);
  });

  test("renderMarkdownFallbackDocument emits frontmatter-adjusted data-notist-line and findNotistElementForLine selects innermost match", () => {
    const md = [
      "---",
      "title: Demo",
      "---",
      "# Heading",
      "",
      "Target paragraph line 6",
      "- list item line 7",
    ].join("\n");

    const { html } = renderMarkdownFallbackDocument(md, "notes/demo.md");
    // Line 4 (1-based) => 0-based line 3
    expect(html).toContain('data-notist-line="3"');
    // Line 6 (1-based) => 0-based line 5
    expect(html).toContain('data-notist-line="5"');
    // Line 7 (1-based) => 0-based line 6
    expect(html).toContain('data-notist-line="6"');

    // Mock lightweight ParentNode to verify innermost span selection
    const makeEl = (
      start: number,
      end: number,
      parent: unknown,
      id: string,
    ) => ({
      id,
      parentNode: parent,
      getAttribute: (name: string) =>
        name === "data-notist-line"
          ? String(start)
          : name === "data-notist-line-end"
            ? String(end)
            : null,
    });
    const fakeRoot = {} as unknown as ParentNode;
    const outerList = makeEl(5, 8, fakeRoot, "ul");
    const innerItem = makeEl(6, 6, outerList, "li");
    const para = makeEl(2, 3, fakeRoot, "p");

    (
      fakeRoot as unknown as {
        querySelectorAll: () => unknown[];
      }
    ).querySelectorAll = () => [para, outerList, innerItem];

    // 1-based line 7 => 0-based line 6 should pick innerItem over outerList
    const found = findNotistElementForLine(fakeRoot, 7) as unknown as {
      id: string;
    } | null;
    expect(found?.id).toBe("li");

    // 1-based line 10 (beyond end) falls back to nearest element (outerList/innerItem)
    const nearest = findNotistElementForLine(fakeRoot, 10) as unknown as {
      id: string;
    } | null;
    expect(nearest?.id).toBe("ul");
  });
});
