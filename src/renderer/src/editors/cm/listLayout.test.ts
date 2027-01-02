import { EditorSelection, EditorState, Text } from "@codemirror/state";
import type { Decoration, DecorationSet, EditorView } from "@codemirror/view";
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { EditorDecor } from "../../notist/types";
import { markdownEditing } from "./extensions";
import {
  analyzeListContext,
  computeListDepthAtLine,
  computeNotistListDepthAtRange,
  extractNotistListItems,
  ListBulletWidget,
  measureIndentColumns,
  measureVisualSpaces,
  stripIndentColumns,
} from "./listLayout";
import { buildMarkdownDecorations } from "./markdownPreview";
import {
  buildNotistDecorSet,
  buildNotistWidgetDecorSet,
  resolveBlockWidgetSpan,
  type TrackedWidget,
} from "./notistPreview";

interface CollectedDeco {
  from: number;
  to: number;
  className?: string;
  attributes?: Record<string, string>;
  isReplace: boolean;
  isBlock: boolean;
  widget?: unknown;
}

function collectDecorations(set: DecorationSet): CollectedDeco[] {
  const out: CollectedDeco[] = [];
  const cursor = set.iter();
  while (cursor.value) {
    const deco = cursor.value as Decoration & {
      spec?: {
        class?: string;
        attributes?: Record<string, string>;
        block?: boolean;
        widget?: unknown;
      };
      widget?: unknown;
      point?: boolean;
    };
    out.push({
      from: cursor.from,
      to: cursor.to,
      className: deco.spec?.class,
      attributes: deco.spec?.attributes,
      isReplace: Boolean(deco.point),
      isBlock: Boolean(deco.spec?.block),
      widget: deco.spec?.widget ?? deco.widget,
    });
    cursor.next();
  }
  return out;
}

describe("listLayout CommonMark analyzer", () => {
  test("measures and strips mixed space/tab indentation columns accurately", () => {
    expect(measureIndentColumns("    abc")).toEqual({ cols: 4, length: 4 });
    expect(measureIndentColumns("\tabc")).toEqual({ cols: 4, length: 1 });
    expect(measureIndentColumns("  \tabc")).toEqual({ cols: 4, length: 3 });
    expect(stripIndentColumns("    graph TD", 4)).toBe("graph TD");
    expect(stripIndentColumns("      A --> B", 4)).toBe("  A --> B");
    expect(stripIndentColumns("\tgraph TD", 2)).toBe("  graph TD");
  });

  test("computes nested list depths for unordered, ordered, continuation, and image lines", () => {
    const doc = Text.of([
      "- Top item",
      "  continuation paragraph",
      "  ![diagram](a.png)",
      "  - Level 1 item",
      "    - Level 2 item",
      "      ![sub](b.png)",
      "1. Ordered item",
      "  - Two spaces does not nest under 1. ",
      "   - Three spaces nests under 1. ",
      "     continuation under nested",
      "---",
      "Top paragraph",
    ]);

    const ctx = analyzeListContext(doc);
    expect(ctx[0]).toMatchObject({ kind: "item", depth: 0, contentCol: 2 });
    expect(ctx[1]).toMatchObject({ kind: "continuation", enclosingDepth: 1 });
    expect(ctx[2]).toMatchObject({ kind: "continuation", enclosingDepth: 1 });
    expect(ctx[3]).toMatchObject({ kind: "item", depth: 1, contentCol: 4 });
    expect(ctx[4]).toMatchObject({ kind: "item", depth: 2, contentCol: 6 });
    expect(ctx[5]).toMatchObject({ kind: "continuation", enclosingDepth: 3 });

    // Ordered list CommonMark rule: `1. ` has contentCol=3
    expect(ctx[6]).toMatchObject({
      kind: "item",
      depth: 0,
      ordered: true,
      contentCol: 3,
    });
    expect(ctx[7]).toMatchObject({ kind: "item", depth: 0 });
    // Line 9 has indent 3 >= line 8's contentCol (4)? Wait: line 8 had indent 2 + `- ` -> contentCol 4.
    // Let's also verify directly on a clean ordered nesting doc below.
    expect(ctx[10]).toMatchObject({ kind: "plain", enclosingDepth: 0 });
    expect(ctx[11]).toMatchObject({ kind: "plain", enclosingDepth: 0 });

    const orderedDoc = Text.of([
      "1. First ordered",
      "   - Nested under 1. with 3 spaces",
      "     continuation text",
    ]);
    const orderedCtx = analyzeListContext(orderedDoc);
    expect(orderedCtx[0]).toMatchObject({
      kind: "item",
      depth: 0,
      contentCol: 3,
    });
    expect(orderedCtx[1]).toMatchObject({
      kind: "item",
      depth: 1,
      contentCol: 5,
    });
    expect(orderedCtx[2]).toMatchObject({
      kind: "continuation",
      enclosingDepth: 2,
    });
    expect(computeListDepthAtLine(orderedDoc, 3)).toBe(2);
  });

  test("ignores list-like markers inside fenced code blocks", () => {
    const doc = Text.of([
      "- Outer item",
      "  ```md",
      "  - not a real list item",
      "  ```",
      "  - Real child item",
    ]);
    const ctx = analyzeListContext(doc);
    expect(ctx[1]?.inFencedCode).toBe(true);
    expect(ctx[2]?.inFencedCode).toBe(true);
    expect(ctx[2]?.kind).toBe("continuation");
    expect(ctx[4]).toMatchObject({ kind: "item", depth: 1 });
  });
});

describe("Notist Live Preview list hierarchy, continuation lines, and block widgets (README L28-L35 fixture)", () => {
  const readmeLines = [
    "- **品质（Quality）**：目标决定上限",
    "",
    "  #components.quality_utility_curve()",
    "",
    "  - 纯完工",
    "  - 普通可 HQ",
    "  - 硬门槛全满",
    "    - 三级嵌套条目",
    "    ![子图](sub.png)",
    "  ![外层图](outer.png)",
    "  续行段落文字",
  ];
  const readmeDoc = Text.of(readmeLines);

  function buildReadmeDecors(): {
    decors: EditorDecor[];
    widgetFrom: number;
    widgetTo: number;
  } {
    const l1 = readmeDoc.line(1);
    const l3 = readmeDoc.line(3);
    const l5 = readmeDoc.line(5);
    const l6 = readmeDoc.line(6);
    const l7 = readmeDoc.line(7);
    const l8 = readmeDoc.line(8);
    const l9 = readmeDoc.line(9);
    const l10 = readmeDoc.line(10);
    const l11 = readmeDoc.line(11);

    const widgetFrom = l3.from + 2; // skips 2 leading spaces
    const widgetTo = l3.to;

    const decors: EditorDecor[] = [
      // Outer list item spanning lines 1..11 (mirrors Notist LSP editorDecor)
      {
        kind: {
          type: "list-item",
          ordered: false,
          marker: { from: l1.from, to: l1.from + 1 },
          checkbox: null,
        },
        span: { from: l1.from, to: l11.to },
        markers: [],
        content: null,
      },
      // Block widget slot on line 3
      {
        kind: {
          type: "widget-slot",
          slot_id: 10,
          slot_kind: "notist-block-expr",
          is_block: true,
        },
        span: { from: widgetFrom, to: widgetTo },
        markers: [],
        content: null,
      },
      // Child list items on lines 5..9
      {
        kind: {
          type: "list-item",
          ordered: false,
          marker: { from: l5.from + 2, to: l5.from + 3 },
          checkbox: null,
        },
        span: { from: l5.from + 2, to: l5.to },
        markers: [],
        content: null,
      },
      {
        kind: {
          type: "list-item",
          ordered: false,
          marker: { from: l6.from + 2, to: l6.from + 3 },
          checkbox: null,
        },
        span: { from: l6.from + 2, to: l6.to },
        markers: [],
        content: null,
      },
      {
        kind: {
          type: "list-item",
          ordered: false,
          marker: { from: l7.from + 2, to: l7.from + 3 },
          checkbox: null,
        },
        span: { from: l7.from + 2, to: l9.to },
        markers: [],
        content: null,
      },
      // Depth-2 child list item on line 8
      {
        kind: {
          type: "list-item",
          ordered: false,
          marker: { from: l8.from + 4, to: l8.from + 5 },
          checkbox: null,
        },
        span: { from: l8.from + 4, to: l8.to },
        markers: [],
        content: null,
      },
      // Inline image widget slots on lines 9 and 10 (is_block: false)
      {
        kind: {
          type: "widget-slot",
          slot_id: 11,
          slot_kind: "image",
          is_block: false,
        },
        span: { from: l9.from + 4, to: l9.to },
        markers: [],
        content: null,
      },
      {
        kind: {
          type: "widget-slot",
          slot_id: 12,
          slot_kind: "image",
          is_block: false,
        },
        span: { from: l10.from + 2, to: l10.to },
        markers: [],
        content: null,
      },
    ];

    return { decors, widgetFrom, widgetTo };
  }

  test("extracts exact 0/1/2 list nesting depths and emits 3-level bullets + continuation indentation", () => {
    const { decors } = buildReadmeDecors();
    const items = extractNotistListItems(readmeDoc, decors);
    expect(items.map((it) => [it.startLine, it.depth])).toEqual([
      [1, 0],
      [5, 1],
      [6, 1],
      [7, 1],
      [8, 2],
    ]);

    const state = EditorState.create({ doc: readmeDoc });
    const set = buildNotistDecorSet(state, decors, false);
    const collected = collectDecorations(set);

    // Line 1: depth 0, bullet levelMod 0
    const l1 = readmeDoc.line(1);
    const l1Line = collected.find(
      (d) => d.from === l1.from && d.className === "cm-list-line",
    );
    expect(l1Line?.attributes).toEqual({ style: "--list-depth: 0" });
    const l1Bullet = collected.find(
      (d) => d.from === l1.from && d.widget instanceof ListBulletWidget,
    );
    expect((l1Bullet?.widget as ListBulletWidget).levelMod).toBe(0);

    // Line 5: depth 1, leading 2 spaces hidden, bullet levelMod 1
    const l5 = readmeDoc.line(5);
    const l5Line = collected.find(
      (d) => d.from === l5.from && d.className === "cm-list-line",
    );
    expect(l5Line?.attributes).toEqual({ style: "--list-depth: 1" });
    expect(
      collected.some(
        (d) =>
          d.isReplace &&
          d.from === l5.from &&
          d.to === l5.from + 2 &&
          !d.widget,
      ),
    ).toBe(true);
    const l5Bullet = collected.find(
      (d) => d.from === l5.from + 2 && d.widget instanceof ListBulletWidget,
    );
    expect((l5Bullet?.widget as ListBulletWidget).levelMod).toBe(1);

    // Line 8: depth 2, leading 4 spaces hidden, bullet levelMod 2
    const l8 = readmeDoc.line(8);
    const l8Line = collected.find(
      (d) => d.from === l8.from && d.className === "cm-list-line",
    );
    expect(l8Line?.attributes).toEqual({ style: "--list-depth: 2" });
    const l8Bullet = collected.find(
      (d) => d.from === l8.from + 4 && d.widget instanceof ListBulletWidget,
    );
    expect((l8Bullet?.widget as ListBulletWidget).levelMod).toBe(2);

    // Line 9 (`    ![子图](sub.png)`): enclosed by L1 & L7 -> cont-depth 2, leading 4 spaces hidden
    const l9 = readmeDoc.line(9);
    const l9Cont = collected.find(
      (d) => d.from === l9.from && d.className === "cm-list-cont-line",
    );
    expect(l9Cont?.attributes).toEqual({ style: "--list-cont-depth: 2" });
    expect(
      collected.some(
        (d) => d.isReplace && d.from === l9.from && d.to === l9.from + 4,
      ),
    ).toBe(true);

    // Line 10 (`  ![外层图](outer.png)`) & Line 11 (`  续行段落文字`): cont-depth 1, leading 2 spaces hidden
    const l10 = readmeDoc.line(10);
    const l10Cont = collected.find(
      (d) => d.from === l10.from && d.className === "cm-list-cont-line",
    );
    expect(l10Cont?.attributes).toEqual({ style: "--list-cont-depth: 1" });
    expect(
      collected.some(
        (d) => d.isReplace && d.from === l10.from && d.to === l10.from + 2,
      ),
    ).toBe(true);

    const l11 = readmeDoc.line(11);
    const l11Cont = collected.find(
      (d) => d.from === l11.from && d.className === "cm-list-cont-line",
    );
    expect(l11Cont?.attributes).toEqual({ style: "--list-cont-depth: 1" });

    // Line 3 (block widget slot) is NOT tagged as `.cm-list-cont-line`
    const l3 = readmeDoc.line(3);
    expect(
      collected.some(
        (d) => d.from === l3.from && d.className === "cm-list-cont-line",
      ),
    ).toBe(false);

    // Active list line keeps `.cm-list-line` with `--list-depth: 1` and reveals marker
    const activeState = EditorState.create({
      doc: readmeDoc,
      selection: EditorSelection.cursor(l5.from + 4),
    });
    const activeDecos = collectDecorations(
      buildNotistDecorSet(activeState, decors, true),
    );
    expect(
      activeDecos.find(
        (d) => d.from === l5.from && d.className === "cm-list-line",
      )?.attributes,
    ).toEqual({ style: "--list-depth: 1" });
    expect(
      activeDecos.some(
        (d) =>
          d.from === l5.from + 2 &&
          d.to === l5.from + 3 &&
          d.className === "cm-notist-syntax",
      ),
    ).toBe(true);
  });

  test("block widget swallows leading whitespace on its line and inherits --list-depth in preview & source modes", () => {
    const { decors, widgetFrom, widgetTo } = buildReadmeDecors();
    const l3 = readmeDoc.line(3);

    expect(
      resolveBlockWidgetSpan(readmeDoc, widgetFrom, widgetTo, true),
    ).toEqual({
      from: l3.from,
      to: l3.to,
    });
    expect(
      computeNotistListDepthAtRange(readmeDoc, decors, widgetFrom, widgetTo),
    ).toBe(1);

    const widgets: TrackedWidget[] = [
      {
        slotId: 10,
        kind: "notist-block-expr",
        from: widgetFrom,
        to: widgetTo,
        isBlock: true,
        html: "<notist-quality-curve></notist-quality-curve>",
        error: null,
        stale: false,
      },
    ];

    // Preview (inactive) mode: replace starts at l3.from (no blank line above!) and listDepth === 1
    const inactiveState = EditorState.create({ doc: readmeDoc });
    const previewDecos = collectDecorations(
      buildNotistWidgetDecorSet(
        inactiveState,
        widgets,
        decors,
        false,
        new Map(),
        () => {},
        () => {},
      ),
    );
    const replaceDeco = previewDecos.find((d) => d.isReplace && d.isBlock);
    expect(replaceDeco).toBeDefined();
    expect(replaceDeco!.from).toBe(l3.from);
    expect(replaceDeco!.to).toBe(l3.to);
    expect((replaceDeco!.widget as { listDepth?: number }).listDepth).toBe(1);

    // Source (active) mode triggered even when cursor is at l3.from (from `posAtDOM(wrap)`)
    const activeState = EditorState.create({
      doc: readmeDoc,
      selection: EditorSelection.cursor(l3.from),
    });
    const sourceDecos = collectDecorations(
      buildNotistWidgetDecorSet(
        activeState,
        widgets,
        decors,
        true,
        new Map(),
        () => {},
        () => {},
      ),
    );
    const sourceLine = sourceDecos.find((d) =>
      d.className?.includes("cm-notist-widget-source"),
    );
    expect(sourceLine).toBeDefined();
    expect(sourceLine!.attributes).toEqual({ style: "--list-depth: 1" });

    const trayDeco = sourceDecos.find(
      (d) => d.isBlock && d.from === l3.to && d.to === l3.to && d.widget,
    );
    expect(trayDeco).toBeDefined();
    expect((trayDeco!.widget as { listDepth?: number }).listDepth).toBe(1);
  });

  test("removes focus-within lock-in, anchors block toolbars to outer card top-right, and keeps math blocks clear of toolbar", () => {
    const cmDir = resolve(import.meta.dir);
    const notistSrc = readFileSync(resolve(cmDir, "notistPreview.ts"), "utf8");
    const mermaidSrc = readFileSync(
      resolve(cmDir, "mermaidPreview.ts"),
      "utf8",
    );

    expect(notistSrc).not.toContain(":focus-within");
    expect(mermaidSrc).not.toContain(":focus-within");
    expect(notistSrc).not.toContain("--widget-content-w");
    expect(notistSrc).toContain("cm-notist-block-action:focus-visible");
    expect(notistSrc).toContain(
      'padding: "4px 0 4px calc(var(--list-depth, 0) * var(--list-step, 1.5em))"',
    );
    expect(mermaidSrc).toContain('backgroundColor: "transparent"');

    const blockWidgetMatch =
      /"\.cm-notist-block-widget"\s*:\s*\{([\s\S]*?)\n\s*\},/.exec(notistSrc);
    expect(blockWidgetMatch?.[1]).toContain('position: "relative"');
    expect(blockWidgetMatch?.[1]).toContain('width: "100%"');
    expect(blockWidgetMatch?.[1]).toContain('boxSizing: "border-box"');

    const blockToolbarMatch =
      /"\.cm-notist-block-toolbar"\s*:\s*\{([\s\S]*?)\n\s*\},/.exec(notistSrc);
    expect(blockToolbarMatch?.[1]).toContain('position: "absolute"');
    expect(blockToolbarMatch?.[1]).toContain('top: "8px"');
    expect(blockToolbarMatch?.[1]).toContain('right: "8px"');

    const mathBlockMatch =
      /"\.cm-notist-block-math"\s*:\s*\{([\s\S]*?)\n\s*\},/.exec(notistSrc);
    expect(mathBlockMatch?.[1]).toContain('padding: "8px 46px"');
  });
});

function createMockMarkdownView(
  state: EditorState,
  hasFocus: boolean,
): EditorView {
  return {
    state,
    hasFocus,
    visibleRanges: [{ from: 0, to: state.doc.length }],
    contentDOM: {},
  } as unknown as EditorView;
}

describe("active edit zero-shift prefix compensation (Notist & Markdown parity)", () => {
  test("measureVisualSpaces respects tab-size expansion for spaces, tabs, and mixed whitespace", () => {
    expect(measureVisualSpaces("", 2)).toBe(0);
    expect(measureVisualSpaces("  ", 2)).toBe(2);
    expect(measureVisualSpaces("    ", 2)).toBe(4);
    expect(measureVisualSpaces("\t", 2)).toBe(2);
    expect(measureVisualSpaces(" \t", 2)).toBe(2);
    expect(measureVisualSpaces("  \t", 2)).toBe(4);
    expect(measureVisualSpaces("\t", 4)).toBe(4);
    expect(measureVisualSpaces("  \t", 4)).toBe(4);
  });

  test("Notist Live Preview compensates active continuation, unordered, ordered, task, and nested lines", () => {
    const doc = Text.of([
      '- @Time { at: "+2.5s", duration: "11.0s", label: "开场引子" }',
      "  前几日发了一个RL+PUCT求解效果的演示视频",
      "-",
      "  空标记续行正文",
      "- 第一段",
      "",
      "  第二段续行",
      "  - 二级列表项",
      "    二级续行",
      "    - 三级列表项",
      "      三级续行",
      "1. 一级有序",
      "   1. 二级有序",
      "- [ ] 一级任务",
      "  - [x] 二级任务",
    ]);

    const l = (n: number) => doc.line(n);
    const decors: EditorDecor[] = [
      {
        kind: {
          type: "list-item",
          ordered: false,
          marker: { from: l(1).from, to: l(1).from + 1 },
          checkbox: null,
        },
        span: { from: l(1).from, to: l(2).to },
        markers: [],
        content: null,
      },
      {
        kind: {
          type: "list-item",
          ordered: false,
          marker: { from: l(3).from, to: l(3).from + 1 },
          checkbox: null,
        },
        span: { from: l(3).from, to: l(4).to },
        markers: [],
        content: null,
      },
      {
        kind: {
          type: "list-item",
          ordered: false,
          marker: { from: l(5).from, to: l(5).from + 1 },
          checkbox: null,
        },
        span: { from: l(5).from, to: l(11).to },
        markers: [],
        content: null,
      },
      {
        kind: {
          type: "list-item",
          ordered: false,
          marker: { from: l(8).from + 2, to: l(8).from + 3 },
          checkbox: null,
        },
        span: { from: l(8).from + 2, to: l(11).to },
        markers: [],
        content: null,
      },
      {
        kind: {
          type: "list-item",
          ordered: false,
          marker: { from: l(10).from + 4, to: l(10).from + 5 },
          checkbox: null,
        },
        span: { from: l(10).from + 4, to: l(11).to },
        markers: [],
        content: null,
      },
      {
        kind: {
          type: "list-item",
          ordered: true,
          marker: { from: l(12).from, to: l(12).from + 2 },
          checkbox: null,
        },
        span: { from: l(12).from, to: l(13).to },
        markers: [],
        content: null,
      },
      {
        kind: {
          type: "list-item",
          ordered: true,
          marker: { from: l(13).from + 3, to: l(13).from + 5 },
          checkbox: null,
        },
        span: { from: l(13).from + 3, to: l(13).to },
        markers: [],
        content: null,
      },
      {
        kind: {
          type: "list-item",
          ordered: false,
          marker: { from: l(14).from, to: l(14).from + 1 },
          checkbox: {
            checked: false,
            span: { from: l(14).from + 2, to: l(14).from + 5 },
          },
        },
        span: { from: l(14).from, to: l(15).to },
        markers: [],
        content: null,
      },
      {
        kind: {
          type: "list-item",
          ordered: false,
          marker: { from: l(15).from + 2, to: l(15).from + 3 },
          checkbox: {
            checked: true,
            span: { from: l(15).from + 4, to: l(15).from + 7 },
          },
        },
        span: { from: l(15).from + 2, to: l(15).to },
        markers: [],
        content: null,
      },
    ];

    // Preview idle: continuation lines hide leading spaces and emit no active compensation
    const idleDecos = collectDecorations(
      buildNotistDecorSet(
        EditorState.create({ doc, extensions: [EditorState.tabSize.of(2)] }),
        decors,
        false,
      ),
    );
    expect(
      idleDecos.some(
        (d) =>
          d.from === l(2).from && d.className === "cm-list-cont-line-active",
      ),
    ).toBe(false);
    expect(
      idleDecos.some(
        (d) => d.isReplace && d.from === l(2).from && d.to === l(2).from + 2,
      ),
    ).toBe(true);
    // Ordered items compensate their visible marker even in preview idle (leading ws still hidden)
    expect(
      idleDecos.find(
        (d) => d.from === l(13).from && d.className === "cm-list-line-prefix",
      )?.attributes,
    ).toEqual({ style: "--list-prefix-spaces: 1; --list-prefix-mono: 2" });

    // Active line 2 (`  前几日...`): reveals spaces AND pulls them left by 2 space widths
    const checkActiveLine = (lineNum: number) =>
      collectDecorations(
        buildNotistDecorSet(
          EditorState.create({
            doc,
            selection: EditorSelection.cursor(l(lineNum).from + 2),
            extensions: [EditorState.tabSize.of(2)],
          }),
          decors,
          true,
        ),
      );

    const activeL2 = checkActiveLine(2);
    expect(
      activeL2.some(
        (d) => d.isReplace && d.from === l(2).from && d.to === l(2).from + 2,
      ),
    ).toBe(false);
    expect(
      activeL2.find(
        (d) =>
          d.from === l(2).from && d.className === "cm-list-cont-line-active",
      )?.attributes,
    ).toEqual({ style: "--list-indent-spaces: 2" });

    // Empty marker continuation (line 4) & 2nd paragraph continuation (line 7)
    expect(
      checkActiveLine(4).find(
        (d) =>
          d.from === l(4).from && d.className === "cm-list-cont-line-active",
      )?.attributes,
    ).toEqual({ style: "--list-indent-spaces: 2" });
    expect(
      checkActiveLine(7).find(
        (d) =>
          d.from === l(7).from && d.className === "cm-list-cont-line-active",
      )?.attributes,
    ).toEqual({ style: "--list-indent-spaces: 2" });

    // Nested continuations (4 spaces on line 9, 6 spaces on line 11)
    expect(
      checkActiveLine(9).find(
        (d) =>
          d.from === l(9).from && d.className === "cm-list-cont-line-active",
      )?.attributes,
    ).toEqual({ style: "--list-indent-spaces: 4" });
    expect(
      checkActiveLine(11).find(
        (d) =>
          d.from === l(11).from && d.className === "cm-list-cont-line-active",
      )?.attributes,
    ).toEqual({ style: "--list-indent-spaces: 6" });

    // Active list items: `- ` (L1), `  - ` (L8), `    - ` (L10), `   1. ` (L13), `  - [x] ` (L15)
    expect(
      checkActiveLine(1).find(
        (d) => d.from === l(1).from && d.className === "cm-list-line-prefix",
      )?.attributes,
    ).toEqual({ style: "--list-prefix-spaces: 1; --list-prefix-mono: 1" });
    expect(
      checkActiveLine(8).find(
        (d) => d.from === l(8).from && d.className === "cm-list-line-prefix",
      )?.attributes,
    ).toEqual({ style: "--list-prefix-spaces: 3; --list-prefix-mono: 1" });
    expect(
      checkActiveLine(10).find(
        (d) => d.from === l(10).from && d.className === "cm-list-line-prefix",
      )?.attributes,
    ).toEqual({ style: "--list-prefix-spaces: 5; --list-prefix-mono: 1" });
    expect(
      checkActiveLine(13).find(
        (d) => d.from === l(13).from && d.className === "cm-list-line-prefix",
      )?.attributes,
    ).toEqual({ style: "--list-prefix-spaces: 4; --list-prefix-mono: 2" });
    expect(
      checkActiveLine(15).find(
        (d) => d.from === l(15).from && d.className === "cm-list-line-prefix",
      )?.attributes,
    ).toEqual({ style: "--list-prefix-spaces: 4; --list-prefix-mono: 4" });
  });

  test("Markdown Live Preview emits identical preview/active list compensation to Notist mode", () => {
    const doc = Text.of([
      '- @Time { at: "+2.5s", duration: "11.0s", label: "开场引子" }',
      "  前几日发了一个RL+PUCT求解效果的演示视频",
      "-",
      "  空标记续行正文",
      "- 第一段",
      "",
      "  第二段续行",
      "  - 二级列表项",
      "    二级续行",
      "    - 三级列表项",
      "      三级续行",
      "1. 一级有序",
      "   1. 二级有序",
      "- [ ] 一级任务",
      "  - [x] 二级任务",
    ]);
    const l = (n: number) => doc.line(n);

    const idleState = EditorState.create({
      doc,
      extensions: [markdownEditing, EditorState.tabSize.of(2)],
    });
    const idleDecos = collectDecorations(
      buildMarkdownDecorations(createMockMarkdownView(idleState, false), ""),
    );
    expect(
      idleDecos.some(
        (d) => d.isReplace && d.from === l(2).from && d.to === l(2).from + 2,
      ),
    ).toBe(true);
    expect(
      idleDecos.some(
        (d) =>
          d.from === l(2).from && d.className === "cm-list-cont-line-active",
      ),
    ).toBe(false);
    expect(
      idleDecos.find(
        (d) => d.from === l(13).from && d.className === "cm-list-line-prefix",
      )?.attributes,
    ).toEqual({ style: "--list-prefix-spaces: 1; --list-prefix-mono: 2" });

    const checkActiveLine = (lineNum: number) => {
      const st = EditorState.create({
        doc,
        selection: EditorSelection.cursor(l(lineNum).from + 2),
        extensions: [markdownEditing, EditorState.tabSize.of(2)],
      });
      return collectDecorations(
        buildMarkdownDecorations(createMockMarkdownView(st, true), ""),
      );
    };

    const activeL2 = checkActiveLine(2);
    expect(
      activeL2.some(
        (d) => d.isReplace && d.from === l(2).from && d.to === l(2).from + 2,
      ),
    ).toBe(false);
    expect(
      activeL2.find(
        (d) =>
          d.from === l(2).from && d.className === "cm-list-cont-line-active",
      )?.attributes,
    ).toEqual({ style: "--list-indent-spaces: 2" });

    expect(
      checkActiveLine(4).find(
        (d) =>
          d.from === l(4).from && d.className === "cm-list-cont-line-active",
      )?.attributes,
    ).toEqual({ style: "--list-indent-spaces: 2" });
    expect(
      checkActiveLine(7).find(
        (d) =>
          d.from === l(7).from && d.className === "cm-list-cont-line-active",
      )?.attributes,
    ).toEqual({ style: "--list-indent-spaces: 2" });
    expect(
      checkActiveLine(9).find(
        (d) =>
          d.from === l(9).from && d.className === "cm-list-cont-line-active",
      )?.attributes,
    ).toEqual({ style: "--list-indent-spaces: 4" });
    expect(
      checkActiveLine(11).find(
        (d) =>
          d.from === l(11).from && d.className === "cm-list-cont-line-active",
      )?.attributes,
    ).toEqual({ style: "--list-indent-spaces: 6" });

    expect(
      checkActiveLine(1).find(
        (d) => d.from === l(1).from && d.className === "cm-list-line-prefix",
      )?.attributes,
    ).toEqual({ style: "--list-prefix-spaces: 1; --list-prefix-mono: 1" });
    expect(
      checkActiveLine(8).find(
        (d) => d.from === l(8).from && d.className === "cm-list-line-prefix",
      )?.attributes,
    ).toEqual({ style: "--list-prefix-spaces: 3; --list-prefix-mono: 1" });
    expect(
      checkActiveLine(10).find(
        (d) => d.from === l(10).from && d.className === "cm-list-line-prefix",
      )?.attributes,
    ).toEqual({ style: "--list-prefix-spaces: 5; --list-prefix-mono: 1" });
    expect(
      checkActiveLine(13).find(
        (d) => d.from === l(13).from && d.className === "cm-list-line-prefix",
      )?.attributes,
    ).toEqual({ style: "--list-prefix-spaces: 4; --list-prefix-mono: 2" });
    expect(
      checkActiveLine(15).find(
        (d) => d.from === l(15).from && d.className === "cm-list-line-prefix",
      )?.attributes,
    ).toEqual({ style: "--list-prefix-spaces: 4; --list-prefix-mono: 4" });
  });
});
