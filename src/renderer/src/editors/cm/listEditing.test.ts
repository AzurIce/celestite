import { history, indentWithTab, undo } from "@codemirror/commands";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import {
  EditorSelection,
  EditorState,
  Text,
  type Extension,
  type TransactionSpec,
} from "@codemirror/state";
import { keymap, type Command, type EditorView } from "@codemirror/view";
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { analyzeListContext } from "./listLayout";
import {
  analyzeListLines,
  backspaceListItem,
  enterListItem,
  indentListItems,
  listEditing,
  moveListItemDown,
  moveListItemUp,
  outdentListItems,
  shiftEnterListItem,
} from "./listEditing";

/**
 * Pure headless CM6 view harness backed by a real `EditorState` (with `history()`,
 * `markdown()`, `indentWithTab`, and `listEditing()`). Zero DOM / Electron required.
 */
interface HeadlessHarness {
  view: EditorView;
  text: () => string;
  cursor: () => { line: number; col: number; offset: number };
  selection: () => { anchor: number; head: number };
  run: (cmd: Command) => boolean;
  undo: () => boolean;
  setComposing: (value: boolean) => void;
}

function createHarness(
  initialDoc: string,
  cursorSpec:
    | { line: number; col: number }
    | {
        anchor: { line: number; col: number };
        head: { line: number; col: number };
      }
    | number,
  extraExtensions: Extension[] = [],
): HeadlessHarness {
  const doc = Text.of(initialDoc.split("\n"));
  const resolvePos = (p: { line: number; col: number }): number => {
    const lineObj = doc.line(p.line);
    return lineObj.from + p.col;
  };
  const selection =
    typeof cursorSpec === "number"
      ? EditorSelection.cursor(cursorSpec)
      : "anchor" in cursorSpec
        ? EditorSelection.single(
            resolvePos(cursorSpec.anchor),
            resolvePos(cursorSpec.head),
          )
        : EditorSelection.cursor(resolvePos(cursorSpec));

  let state = EditorState.create({
    doc,
    selection,
    extensions: [
      history(),
      markdown({ base: markdownLanguage }),
      keymap.of([indentWithTab]),
      listEditing(),
      ...extraExtensions,
    ],
  });

  let composing = false;

  const view = {
    get state() {
      return state;
    },
    get composing() {
      return composing;
    },
    dispatch(...specs: TransactionSpec[]) {
      const tr = state.update(...specs);
      state = tr.state;
    },
  } as unknown as EditorView;

  return {
    view,
    text: () => state.doc.toString(),
    cursor: () => {
      const head = state.selection.main.head;
      const lineObj = state.doc.lineAt(head);
      return {
        line: lineObj.number,
        col: head - lineObj.from,
        offset: head,
      };
    },
    selection: () => ({
      anchor: state.selection.main.anchor,
      head: state.selection.main.head,
    }),
    run: (cmd: Command) => cmd(view),
    undo: () => undo(view),
    setComposing: (value: boolean) => {
      composing = value;
    },
  };
}

describe("listEditing analyzer", () => {
  test("classifies unordered, task, ordered, continuation, blank, fenced code, and frontmatter lines", () => {
    const doc = Text.of([
      "---",
      "tags:",
      "  - yaml-item",
      "---",
      "- Unordered",
      "  continuation text",
      "",
      "  #components.quality_utility_curve()",
      "  - [ ] Task open",
      "  - [x] Task done",
      "  - [X] Task upper",
      "1. Ordered dot",
      "   1) Ordered paren",
      "10. Two digit",
      "```md",
      "- inside code fence",
      "```",
      "~~~md",
      "1. inside tilde fence",
      "~~~",
      "---",
      "plain paragraph",
    ]);

    const lines = analyzeListLines(doc);

    // Frontmatter (lines 1..4)
    expect(lines[0]).toMatchObject({ inFrontmatter: true, kind: "plain" });
    expect(lines[2]).toMatchObject({ inFrontmatter: true, kind: "plain" });
    expect(lines[3]).toMatchObject({ inFrontmatter: true, kind: "plain" });

    // Unordered + continuation + task children (lines 5..11)
    expect(lines[4]).toMatchObject({
      kind: "item",
      listType: "unordered",
      bullet: "-",
      depth: 0,
      contentCol: 2,
      endLine: 11,
    });
    expect(lines[5]).toMatchObject({
      kind: "continuation",
      parentLine: 5,
      baseIndent: 2,
    });
    expect(lines[6]).toMatchObject({
      kind: "blank",
      parentLine: 5,
      enclosingDepth: 1,
    });
    expect(lines[7]).toMatchObject({
      kind: "continuation",
      parentLine: 5,
      baseIndent: 2,
    });
    expect(lines[8]).toMatchObject({
      kind: "item",
      listType: "task",
      bullet: "-",
      taskChecked: false,
      depth: 1,
      parentLine: 5,
      contentCol: 4,
    });
    expect(lines[9]).toMatchObject({
      kind: "item",
      listType: "task",
      taskChecked: true,
    });
    expect(lines[10]).toMatchObject({
      kind: "item",
      listType: "task",
      taskChecked: true,
    });

    // Ordered dot & paren & two-digit
    expect(lines[11]).toMatchObject({
      kind: "item",
      listType: "ordered",
      orderNumber: 1,
      orderDelimiter: ".",
      contentCol: 3,
      endLine: 13,
    });
    expect(lines[12]).toMatchObject({
      kind: "item",
      listType: "ordered",
      orderNumber: 1,
      orderDelimiter: ")",
      depth: 1,
      parentLine: 12,
      contentCol: 6,
    });
    expect(lines[13]).toMatchObject({
      kind: "item",
      listType: "ordered",
      orderNumber: 10,
      orderDelimiter: ".",
      contentCol: 4,
    });

    // Fenced code blocks
    expect(lines[15]).toMatchObject({ inFencedCode: true, kind: "plain" });
    expect(lines[18]).toMatchObject({ inFencedCode: true, kind: "plain" });

    // Thematic break and plain paragraph
    expect(lines[20]).toMatchObject({ kind: "plain", inFrontmatter: false });
    expect(lines[21]).toMatchObject({ kind: "plain", inFrontmatter: false });
  });

  test("does not treat unclosed --- on line 1 as frontmatter", () => {
    const doc = Text.of(["---", "- Real item"]);
    const lines = analyzeListLines(doc);
    expect(lines[0]!.inFrontmatter).toBe(false);
    expect(lines[1]).toMatchObject({
      inFrontmatter: false,
      kind: "item",
      listType: "unordered",
    });
  });
});

describe("Tab (adaptive CommonMark indent)", () => {
  test("prevents indenting first item at top-level or nested level (protects against code blocks)", () => {
    const h1 = createHarness("- First\n- Second", { line: 1, col: 4 });
    expect(h1.run(indentListItems)).toBe(true);
    expect(h1.text()).toBe("- First\n- Second");

    const h2 = createHarness("- Parent\n  - Only child", { line: 2, col: 6 });
    expect(h2.run(indentListItems)).toBe(true);
    expect(h2.text()).toBe("- Parent\n  - Only child");

    const h3 = createHarness("- A\n\nParagraph\n\n- B", { line: 5, col: 3 });
    expect(h3.run(indentListItems)).toBe(true);
    expect(h3.text()).toBe("- A\n\nParagraph\n\n- B");
  });

  test("adapts indent to exact CommonMark contentCol: - (+2), 1. (+3), 10. (+4)", () => {
    // Unordered: +2
    const hu = createHarness("- A\n- B", { line: 2, col: 3 });
    expect(hu.run(indentListItems)).toBe(true);
    expect(hu.text()).toBe("- A\n  - B");
    expect(hu.cursor()).toMatchObject({ line: 2, col: 5 });

    // Ordered 1.: +3 and resets child to 1., renumbers trailing sibling
    const ho1 = createHarness("1. A\n2. B\n3. C", { line: 2, col: 4 });
    expect(ho1.run(indentListItems)).toBe(true);
    expect(ho1.text()).toBe("1. A\n   1. B\n2. C");
    expect(ho1.cursor()).toMatchObject({ line: 2, col: 7 });
    // Verify listLayout recognizes valid depth 1 nesting
    const ctx1 = analyzeListContext(ho1.view.state.doc);
    expect(ctx1[1]).toMatchObject({ kind: "item", depth: 1, indentCols: 3 });

    // Ordered 10.: +4 and resets child to 1., renumbers 12. -> 11.
    const ho10 = createHarness("10. Ten\n11. Eleven\n12. Twelve", {
      line: 2,
      col: 5,
    });
    expect(ho10.run(indentListItems)).toBe(true);
    expect(ho10.text()).toBe("10. Ten\n    1. Eleven\n11. Twelve");
    // Cursor was at col 5 (`11. E|leven`): +4 indent -1 digit width = col 8 (`    1. E|leven`)
    expect(ho10.cursor()).toMatchObject({ line: 2, col: 8 });
    const ctx10 = analyzeListContext(ho10.view.state.doc);
    expect(ctx10[1]).toMatchObject({ kind: "item", depth: 1, indentCols: 4 });
  });

  test("handles mixed nesting and task list nesting with exact contentCol", () => {
    // Unordered under 1. -> +3
    const h1 = createHarness("1. Ordered\n- Bullet", { line: 2, col: 3 });
    expect(h1.run(indentListItems)).toBe(true);
    expect(h1.text()).toBe("1. Ordered\n   - Bullet");

    // Unordered under 10. -> +4
    const h2 = createHarness("10. Ordered\n- Bullet", { line: 2, col: 3 });
    expect(h2.run(indentListItems)).toBe(true);
    expect(h2.text()).toBe("10. Ordered\n    - Bullet");

    // Task under task -> +2 (NOT +6!)
    const h3 = createHarness("- [ ] Parent task\n- [ ] Child task", {
      line: 2,
      col: 8,
    });
    expect(h3.run(indentListItems)).toBe(true);
    expect(h3.text()).toBe("- [ ] Parent task\n  - [ ] Child task");
    expect(analyzeListContext(h3.view.state.doc)[1]).toMatchObject({
      kind: "item",
      depth: 1,
      indentCols: 2,
    });
  });

  test("joins existing ordered child list sequentially instead of duplicating 1.", () => {
    const h = createHarness("1. A\n   1. A1\n2. B\n3. C", {
      line: 3,
      col: 4,
    });
    expect(h.run(indentListItems)).toBe(true);
    expect(h.text()).toBe("1. A\n   1. A1\n   2. B\n2. C");
  });

  test("shifts entire subtree including #components(), images, paragraphs, blank lines, and sub-lists", () => {
    const initial = [
      "- Quality",
      "- Target",
      "  continuation paragraph",
      "",
      "  #components.quality_utility_curve()",
      "",
      "  ![curve](./curve.png)",
      "  - Sub 1",
      "    - Grandchild",
      "  - Sub 2",
      "",
      "- Sibling after",
    ].join("\n");

    const h = createHarness(initial, { line: 2, col: 4 });
    expect(h.run(indentListItems)).toBe(true);

    const expected = [
      "- Quality",
      "  - Target",
      "    continuation paragraph",
      "",
      "    #components.quality_utility_curve()",
      "",
      "    ![curve](./curve.png)",
      "    - Sub 1",
      "      - Grandchild",
      "    - Sub 2",
      "",
      "- Sibling after",
    ].join("\n");

    expect(h.text()).toBe(expected);
    // Blank lines must remain completely empty (no trailing whitespace)
    expect(h.view.state.doc.line(4).text).toBe("");
    expect(h.view.state.doc.line(6).text).toBe("");
    expect(h.view.state.doc.line(11).text).toBe("");

    // Single-step undo restores exact initial document
    expect(h.undo()).toBe(true);
    expect(h.text()).toBe(initial);
  });

  test("adjusts nested child indent when 11. renumbers to 1. (digit width delta -1)", () => {
    const initial = [
      "10. Ten",
      "11. Eleven",
      "    - Child of eleven",
      "12. Twelve",
    ].join("\n");

    const h = createHarness(initial, { line: 2, col: 4 });
    expect(h.run(indentListItems)).toBe(true);
    expect(h.text()).toBe(
      [
        "10. Ten",
        "    1. Eleven",
        "       - Child of eleven",
        "11. Twelve",
      ].join("\n"),
    );
    const ctx = analyzeListContext(h.view.state.doc);
    expect(ctx[2]).toMatchObject({ kind: "item", depth: 2, indentCols: 7 });
  });

  test("indents multi-line selection as siblings without double-indenting nested children", () => {
    const initial = ["1. A", "2. B", "   - B1", "3. C", "4. D"].join("\n");

    const h = createHarness(initial, {
      anchor: { line: 2, col: 0 },
      head: { line: 4, col: 4 },
    });
    expect(h.run(indentListItems)).toBe(true);
    expect(h.text()).toBe(
      ["1. A", "   1. B", "      - B1", "   2. C", "2. D"].join("\n"),
    );

    // Single-step undo restores everything
    expect(h.undo()).toBe(true);
    expect(h.text()).toBe(initial);
  });

  test("ignores trailing line when multi-line selection ends at column 0", () => {
    const h = createHarness("- A\n- B\n- C\n- D", {
      anchor: { line: 2, col: 0 },
      head: { line: 4, col: 0 },
    });
    expect(h.run(indentListItems)).toBe(true);
    expect(h.text()).toBe("- A\n  - B\n  - C\n- D");
  });

  test("rejects multi-line Tab if leading root is the first item", () => {
    const h = createHarness("- A\n- B\n- C", {
      anchor: { line: 1, col: 0 },
      head: { line: 2, col: 3 },
    });
    expect(h.run(indentListItems)).toBe(true);
    expect(h.text()).toBe("- A\n- B\n- C");
  });
});

describe("Shift+Tab (outdent)", () => {
  test("is a safe no-op at top-level 0 indent and never eats content", () => {
    const h = createHarness("- Top item\n1. Ordered", { line: 1, col: 2 });
    expect(h.run(outdentListItems)).toBe(true);
    expect(h.text()).toBe("- Top item\n1. Ordered");
  });

  test("outdents nested item + subtree to parent indentCol and renumbers both levels", () => {
    const initial = [
      "1. A",
      "   1. X",
      "   2. B",
      "      #components.demo()",
      "      - B1",
      "   3. C",
      "2. D",
    ].join("\n");

    const h = createHarness(initial, { line: 3, col: 7 });
    expect(h.run(outdentListItems)).toBe(true);
    expect(h.text()).toBe(
      [
        "1. A",
        "   1. X",
        "2. B",
        "   #components.demo()",
        "   - B1",
        "   1. C",
        "3. D",
      ].join("\n"),
    );

    expect(h.undo()).toBe(true);
    expect(h.text()).toBe(initial);
  });

  test("supports multi-line Shift+Tab selection with ordered renumbering", () => {
    const initial = ["1. A", "   1. B", "   2. C", "2. D"].join("\n");
    const h = createHarness(initial, {
      anchor: { line: 2, col: 3 },
      head: { line: 3, col: 7 },
    });
    expect(h.run(outdentListItems)).toBe(true);
    expect(h.text()).toBe(["1. A", "2. B", "3. C", "4. D"].join("\n"));

    expect(h.undo()).toBe(true);
    expect(h.text()).toBe(initial);
  });

  test("outdents deep mixed nesting step by step aligned to each parent", () => {
    const initial = ["1. L0", "   - L1", "     1. L2", "        - L3"].join(
      "\n",
    );

    const h = createHarness(initial, { line: 4, col: 10 });
    expect(h.run(outdentListItems)).toBe(true);
    expect(h.view.state.doc.line(4).text).toBe("     - L3"); // aligned to L2 (col 5)

    expect(h.run(outdentListItems)).toBe(true);
    expect(h.view.state.doc.line(4).text).toBe("   - L3"); // aligned to L1 (col 3)

    expect(h.run(outdentListItems)).toBe(true);
    expect(h.view.state.doc.line(4).text).toBe("- L3"); // aligned to L0 (col 0)
  });
});

describe("Enter (continuation & two-stage Notion exit)", () => {
  test("continues unordered markers (*, +, -) at end of line and mid-line", () => {
    const h1 = createHarness("* Hello", { line: 1, col: 7 });
    expect(h1.run(enterListItem)).toBe(true);
    expect(h1.text()).toBe("* Hello\n* ");
    expect(h1.cursor()).toMatchObject({ line: 2, col: 2 });

    const h2 = createHarness("  + HelloWorld", { line: 1, col: 9 });
    expect(h2.run(enterListItem)).toBe(true);
    expect(h2.text()).toBe("  + Hello\n  + World");
    expect(h2.cursor()).toMatchObject({ line: 2, col: 4 });
  });

  test("continues checked and unchecked task lists as unchecked - [ ] ", () => {
    const h1 = createHarness("- [x] Finished", { line: 1, col: 14 });
    expect(h1.run(enterListItem)).toBe(true);
    expect(h1.text()).toBe("- [x] Finished\n- [ ] ");
    expect(h1.cursor()).toMatchObject({ line: 2, col: 6 });

    const h2 = createHarness("  * [X] Done", { line: 1, col: 12 });
    expect(h2.run(enterListItem)).toBe(true);
    expect(h2.text()).toBe("  * [X] Done\n  * [ ] ");
    expect(h2.cursor()).toMatchObject({ line: 2, col: 8 });
  });

  test("continues ordered list, renumbers following siblings, and shifts child indent on 9. -> 10.", () => {
    const initial = ["8. Eight", "9. Nine", "   - Child of nine"].join("\n");

    const h = createHarness(initial, { line: 1, col: 8 });
    expect(h.run(enterListItem)).toBe(true);
    expect(h.text()).toBe(
      ["8. Eight", "9. ", "10. Nine", "    - Child of nine"].join("\n"),
    );
    expect(h.cursor()).toMatchObject({ line: 2, col: 3 });

    // Single-step undo reverts both insertion and renumbering
    expect(h.undo()).toBe(true);
    expect(h.text()).toBe(initial);
  });

  test("performs two-stage Notion exit on empty nested unordered, task, and ordered items", () => {
    // Nested unordered: "  - " -> "- " -> ""
    const hu = createHarness("- Parent\n  - ", { line: 2, col: 4 });
    expect(hu.run(enterListItem)).toBe(true);
    expect(hu.text()).toBe("- Parent\n- ");
    expect(hu.cursor()).toMatchObject({ line: 2, col: 2 });

    expect(hu.run(enterListItem)).toBe(true);
    expect(hu.text()).toBe("- Parent\n");
    expect(hu.cursor()).toMatchObject({ line: 2, col: 0 });

    // Nested task: "  - [ ] " -> "- [ ] " -> ""
    const ht = createHarness("- [ ] Parent\n  - [ ] ", { line: 2, col: 8 });
    expect(ht.run(enterListItem)).toBe(true);
    expect(ht.text()).toBe("- [ ] Parent\n- [ ] ");
    expect(ht.cursor()).toMatchObject({ line: 2, col: 6 });

    expect(ht.run(enterListItem)).toBe(true);
    expect(ht.text()).toBe("- [ ] Parent\n");
    expect(ht.cursor()).toMatchObject({ line: 2, col: 0 });

    // Nested ordered: "   2. " -> "2. " (renumbers sibling to 3.) -> "" (renumbers sibling back to 2.)
    const ho = createHarness("1. First\n   1. Sub\n   2. \n2. Second", {
      line: 3,
      col: 6,
    });
    expect(ho.run(enterListItem)).toBe(true);
    expect(ho.text()).toBe("1. First\n   1. Sub\n2. \n3. Second");
    expect(ho.cursor()).toMatchObject({ line: 3, col: 3 });

    expect(ho.run(enterListItem)).toBe(true);
    expect(ho.text()).toBe("1. First\n   1. Sub\n\n2. Second");
    expect(ho.cursor()).toMatchObject({ line: 3, col: 0 });
  });

  test("returns false when cursor is before contentFrom", () => {
    const h = createHarness("- Hello", { line: 1, col: 0 });
    expect(h.run(enterListItem)).toBe(false);
  });
});

describe("Shift+Enter (aligned continuation & loose block)", () => {
  test("inserts exact contentCol spaces for unordered, ordered 1., ordered 10., and task items", () => {
    const h1 = createHarness("- Item", { line: 1, col: 6 });
    expect(h1.run(shiftEnterListItem)).toBe(true);
    expect(h1.text()).toBe("- Item\n  ");
    expect(h1.cursor()).toMatchObject({ line: 2, col: 2 });

    const h2 = createHarness("1. Item", { line: 1, col: 7 });
    expect(h2.run(shiftEnterListItem)).toBe(true);
    expect(h2.text()).toBe("1. Item\n   ");
    expect(h2.cursor()).toMatchObject({ line: 2, col: 3 });

    const h3 = createHarness("10. Item", { line: 1, col: 8 });
    expect(h3.run(shiftEnterListItem)).toBe(true);
    expect(h3.text()).toBe("10. Item\n    ");
    expect(h3.cursor()).toMatchObject({ line: 2, col: 4 });

    const h4 = createHarness("- [ ] Task", { line: 1, col: 10 });
    expect(h4.run(shiftEnterListItem)).toBe(true);
    expect(h4.text()).toBe("- [ ] Task\n  ");
    expect(h4.cursor()).toMatchObject({ line: 2, col: 2 });
  });

  test("second Shift+Enter on blank aligned continuation cleans trailing spaces to form loose continuation", () => {
    const h = createHarness("- Quality", { line: 1, col: 9 });
    expect(h.run(shiftEnterListItem)).toBe(true);
    expect(h.text()).toBe("- Quality\n  ");

    expect(h.run(shiftEnterListItem)).toBe(true);
    expect(h.text()).toBe("- Quality\n\n  ");
    expect(h.view.state.doc.line(2).text).toBe("");
    expect(h.cursor()).toMatchObject({ line: 3, col: 2 });

    // Works on non-empty continuation line too (e.g. after #components.foo())
    const hCont = createHarness(
      "1. First\n\n   #components.quality_utility_curve()",
      { line: 3, col: 38 },
    );
    expect(hCont.run(shiftEnterListItem)).toBe(true);
    expect(hCont.text()).toBe(
      "1. First\n\n   #components.quality_utility_curve()\n   ",
    );
    expect(hCont.cursor()).toMatchObject({ line: 4, col: 3 });
  });

  test("returns false on plain paragraph or unaligned empty line after list", () => {
    const hPlain = createHarness("Normal line", { line: 1, col: 6 });
    expect(hPlain.run(shiftEnterListItem)).toBe(false);

    const hBlank = createHarness("- Item\n", { line: 2, col: 0 });
    expect(hBlank.run(shiftEnterListItem)).toBe(false);
  });
});

describe("Backspace (downgrade, outdent, clean marker removal)", () => {
  test("performs 3-step downgrade on nested task item: task -> list -> outdent -> plain", () => {
    const h = createHarness("- Parent\n  - [x] Hello", { line: 2, col: 8 });

    // Step 1: task -> normal list item
    expect(h.run(backspaceListItem)).toBe(true);
    expect(h.text()).toBe("- Parent\n  - Hello");
    expect(h.cursor()).toMatchObject({ line: 2, col: 4 });

    // Step 2: nested list -> outdent to top-level
    expect(h.run(backspaceListItem)).toBe(true);
    expect(h.text()).toBe("- Parent\n- Hello");
    expect(h.cursor()).toMatchObject({ line: 2, col: 2 });

    // Step 3: top-level list -> clean plain paragraph (no stray `-`)
    expect(h.run(backspaceListItem)).toBe(true);
    expect(h.text()).toBe("- Parent\nHello");
    expect(h.cursor()).toMatchObject({ line: 2, col: 0 });
  });

  test("outdents nested item with subtree & renumbers ordered lists cleanly", () => {
    const initial = [
      "1. Parent",
      "   1. Child",
      "      - Grandchild",
      "2. Next",
    ].join("\n");

    const h = createHarness(initial, { line: 2, col: 6 });
    expect(h.run(backspaceListItem)).toBe(true);
    expect(h.text()).toBe(
      ["1. Parent", "2. Child", "   - Grandchild", "3. Next"].join("\n"),
    );
    expect(h.cursor()).toMatchObject({ line: 2, col: 3 });

    expect(h.undo()).toBe(true);
    expect(h.text()).toBe(initial);
  });

  test("cleanly removes top-level ordered marker and renumbers remaining siblings", () => {
    const h1 = createHarness("1. First\n2. Second\n3. Third", {
      line: 1,
      col: 3,
    });
    expect(h1.run(backspaceListItem)).toBe(true);
    expect(h1.text()).toBe("First\n1. Second\n2. Third");
    expect(h1.cursor()).toMatchObject({ line: 1, col: 0 });

    const h2 = createHarness("1. First\n2. \n3. Third", {
      line: 2,
      col: 3,
    });
    expect(h2.run(backspaceListItem)).toBe(true);
    expect(h2.text()).toBe("1. First\n\n2. Third");
    expect(h2.cursor()).toMatchObject({ line: 2, col: 0 });
  });

  test("returns false if cursor is not at contentFrom or selection is non-empty", () => {
    const hMid = createHarness("- Hello", { line: 1, col: 4 });
    expect(hMid.run(backspaceListItem)).toBe(false);

    const hSel = createHarness("- Hello", {
      anchor: { line: 1, col: 2 },
      head: { line: 1, col: 5 },
    });
    expect(hSel.run(backspaceListItem)).toBe(false);
  });
});

describe("Alt+ArrowUp / Alt+ArrowDown (subtree block swap)", () => {
  test("swaps entire item + subtree + #components() continuation and renumbers ordered lists", () => {
    const initial = [
      "1. First",
      "   #components.alpha()",
      "   - Sub 1",
      "",
      "2. Second",
      "   #components.beta()",
      "   - Sub 2",
      "",
      "3. Third",
    ].join("\n");

    const h = createHarness(initial, { line: 5, col: 6 }); // "2. Sec|ond"
    expect(h.run(moveListItemUp)).toBe(true);
    expect(h.text()).toBe(
      [
        "1. Second",
        "   #components.beta()",
        "   - Sub 2",
        "",
        "2. First",
        "   #components.alpha()",
        "   - Sub 1",
        "",
        "3. Third",
      ].join("\n"),
    );
    expect(h.cursor()).toMatchObject({ line: 1, col: 6 });

    // Move back down with Alt+ArrowDown
    expect(h.run(moveListItemDown)).toBe(true);
    expect(h.text()).toBe(initial);
    expect(h.cursor()).toMatchObject({ line: 5, col: 6 });

    // Single-step undo restores swapped state
    expect(h.undo()).toBe(true);
    expect(h.view.state.doc.line(1).text).toBe("1. Second");
  });

  test("adjusts nested child indents when swapping 9. and 10.", () => {
    const initial = [
      "9. Nine",
      "   - Child nine",
      "10. Ten",
      "    - Child ten",
    ].join("\n");

    const h = createHarness(initial, { line: 3, col: 4 }); // "10. |Ten"
    expect(h.run(moveListItemUp)).toBe(true);
    expect(h.text()).toBe(
      ["9. Ten", "   - Child ten", "10. Nine", "    - Child nine"].join("\n"),
    );
    expect(h.cursor()).toMatchObject({ line: 1, col: 3 }); // "9. |Ten"
  });

  test("is a safe no-op at top/bottom boundary of sibling group", () => {
    const initial = "- First\n  - Child\n- Second";
    const hTop = createHarness(initial, { line: 1, col: 3 });
    expect(hTop.run(moveListItemUp)).toBe(true);
    expect(hTop.text()).toBe(initial);

    const hBot = createHarness(initial, { line: 3, col: 3 });
    expect(hBot.run(moveListItemDown)).toBe(true);
    expect(hBot.text()).toBe(initial);
  });
});

describe("Safety guards & editor integration", () => {
  test("never interferes inside fenced code blocks, frontmatter, plain text, IME composing, or readOnly", () => {
    const commands: Command[] = [
      indentListItems,
      outdentListItems,
      enterListItem,
      shiftEnterListItem,
      backspaceListItem,
      moveListItemUp,
      moveListItemDown,
    ];

    // Inside backtick fenced code block
    const hFence = createHarness("```md\n- item\n```", { line: 2, col: 2 });
    for (const cmd of commands) {
      expect(hFence.run(cmd)).toBe(false);
    }

    // Inside tilde fenced code block nested in a list item
    const hNestedFence = createHarness("- Outer\n  ~~~\n  - code\n  ~~~", {
      line: 3,
      col: 4,
    });
    for (const cmd of commands) {
      expect(hNestedFence.run(cmd)).toBe(false);
    }

    // Inside YAML frontmatter
    const hFm = createHarness("---\ntags:\n  - a\n  - b\n---\n- body", {
      line: 4,
      col: 4,
    });
    for (const cmd of commands) {
      expect(hFm.run(cmd)).toBe(false);
    }

    // Plain text
    const hPlain = createHarness("Hello world", { line: 1, col: 5 });
    for (const cmd of commands) {
      expect(hPlain.run(cmd)).toBe(false);
    }

    // IME composition active
    const hIme = createHarness("- A\n- B", { line: 2, col: 2 });
    hIme.setComposing(true);
    for (const cmd of commands) {
      expect(hIme.run(cmd)).toBe(false);
    }

    // Read-only state
    const hRo = createHarness("- A\n- B", { line: 2, col: 2 }, [
      EditorState.readOnly.of(true),
    ]);
    for (const cmd of commands) {
      expect(hRo.run(cmd)).toBe(false);
    }
  });

  test("listEditing() is mounted in both NotistEditor.tsx and MarkdownEditor.tsx", () => {
    const notistSrc = readFileSync(
      resolve(import.meta.dir, "../NotistEditor.tsx"),
      "utf8",
    );
    const mdSrc = readFileSync(
      resolve(import.meta.dir, "../MarkdownEditor.tsx"),
      "utf8",
    );
    expect(notistSrc).toContain(
      'import { listEditing } from "./cm/listEditing"',
    );
    expect(notistSrc).toContain("listEditing()");
    expect(mdSrc).toContain('import { listEditing } from "./cm/listEditing"');
    expect(mdSrc).toContain("listEditing()");
  });
});

describe("Leading @Attr linkage (Scheme A: @Attr\\n- item)", () => {
  test("analyzeListLines attaches same-indent single, stacked, and multi-line @Attr blocks while ignoring code/math/comment/doc attrs and mismatched indents", () => {
    const doc = Text.of([
      "@!View {",
      '  title: "Timeline"',
      "}",
      "@Stack",
      '@Time { at: "+0.6s" }',
      "- First",
      "  @DeepOnlyForFirst",
      "- Second",
      "  @Stack",
      "  @Time {",
      '    at: "+1.2s",',
      "  }",
      "  - Child of second",
      "```md",
      "@CodeAttr",
      "- fake code item",
      "```",
      "$$",
      "@MathAttr",
      "$$",
      "- After math",
      "%%",
      "@CommentAttr",
      "- fake comment item",
      "%%",
      "- After comment",
    ]);

    const lines = analyzeListLines(doc);

    // @!View doc attr (lines 1..3) is NOT attached to `- First`
    expect(lines[0]!.isLeadingAttr).toBe(false);
    expect(lines[2]!.isLeadingAttr).toBe(false);

    // Lines 4..5 (@Stack + @Time) attach to line 6 (`- First`)
    expect(lines[3]).toMatchObject({ isLeadingAttr: true, attrTargetLine: 6 });
    expect(lines[4]).toMatchObject({ isLeadingAttr: true, attrTargetLine: 6 });
    expect(lines[5]).toMatchObject({
      kind: "item",
      startLine: 4,
      endLine: 7,
    });

    // Line 7 (`  @DeepOnlyForFirst`, indent 2) does NOT attach to line 8 (`- Second`, indent 0)
    expect(lines[6]).toMatchObject({
      isLeadingAttr: false,
      attrTargetLine: null,
      parentLine: 6,
    });
    expect(lines[7]).toMatchObject({
      kind: "item",
      startLine: 8,
      endLine: 13,
    });

    // Lines 9..12 (stacked + multi-line @Time) attach to line 13 (`  - Child of second`)
    for (const idx of [8, 9, 10, 11]) {
      expect(lines[idx]).toMatchObject({
        isLeadingAttr: true,
        attrTargetLine: 13,
      });
    }
    expect(lines[12]).toMatchObject({
      kind: "item",
      parentLine: 8,
      startLine: 9,
      endLine: 13,
    });

    // Code block, math block, and comment block attrs are ignored
    expect(lines[14]).toMatchObject({
      inFencedCode: true,
      isLeadingAttr: false,
    });
    expect(lines[15]).toMatchObject({ inFencedCode: true, kind: "plain" });
    expect(lines[18]).toMatchObject({
      inMathBlock: true,
      isLeadingAttr: false,
    });
    expect(lines[20]).toMatchObject({ kind: "item", startLine: 21 });
    expect(lines[22]).toMatchObject({ inComment: true, isLeadingAttr: false });
    expect(lines[23]).toMatchObject({ inComment: true, kind: "plain" });
    expect(lines[25]).toMatchObject({ kind: "item", startLine: 26 });
  });

  test("Tab / Shift-Tab shifts single-line, stacked, and multi-line leading @Attr blocks together with the item", () => {
    const initial = [
      "- Parent",
      "@Stack",
      "@Time {",
      '  at: "+0.6s",',
      "}",
      "- Target",
      "  - Grandchild",
    ].join("\n");

    const h = createHarness(initial, { line: 6, col: 4 });
    expect(h.run(indentListItems)).toBe(true);

    const indented = [
      "- Parent",
      "  @Stack",
      "  @Time {",
      '    at: "+0.6s",',
      "  }",
      "  - Target",
      "    - Grandchild",
    ].join("\n");
    expect(h.text()).toBe(indented);
    expect(h.cursor()).toMatchObject({ line: 6, col: 6 });

    // Shift-Tab brings all leading @Attr lines and subtree back cleanly
    expect(h.run(outdentListItems)).toBe(true);
    expect(h.text()).toBe(initial);
    expect(h.cursor()).toMatchObject({ line: 6, col: 4 });

    // Multi-line selection covering @Attr + item also works seamlessly
    const hSel = createHarness(initial, {
      anchor: { line: 2, col: 0 },
      head: { line: 6, col: 8 },
    });
    expect(hSel.run(indentListItems)).toBe(true);
    expect(hSel.text()).toBe(indented);
    expect(hSel.undo()).toBe(true);
    expect(hSel.text()).toBe(initial);
  });

  test("does NOT drag differently-indented @Attr lines on Tab / Shift-Tab", () => {
    // 1. Deeper-indented @Attr belongs to previous item's body, not next item
    const initialDeeper = ["- Item 1", "  @InnerAttr", "- Item 2"].join("\n");
    const h1 = createHarness(initialDeeper, { line: 3, col: 3 });
    expect(h1.run(indentListItems)).toBe(true);
    expect(h1.text()).toBe(
      ["- Item 1", "  @InnerAttr", "  - Item 2"].join("\n"),
    );

    // 2. Shallower-indented @Attr above a more-indented item must NOT be shifted when outdenting the item
    //    (here `  @ChildLevelAttr` at col 2 closes `  - Child 1`, so `    - Item` belongs to `- Parent` at col 0)
    const initialOuter = [
      "- Parent",
      "  - Child 1",
      "  @ChildLevelAttr",
      "    - Item",
    ].join("\n");
    const h2 = createHarness(initialOuter, { line: 4, col: 6 });
    expect(h2.run(outdentListItems)).toBe(true);
    expect(h2.text()).toBe(
      ["- Parent", "  - Child 1", "  @ChildLevelAttr", "- Item"].join("\n"),
    );

    // 3. Top-level @Attr at col 0 must NOT attach to a 2-space-indented list item
    const initialCol0 = ["@TopAttr", "  - Indented"].join("\n");
    const h3 = createHarness(initialCol0, { line: 2, col: 4 });
    expect(h3.run(outdentListItems)).toBe(true);
    expect(h3.text()).toBe(["@TopAttr", "- Indented"].join("\n"));
  });

  test("ordered list Enter & Tab/Shift-Tab keep sibling group intact across @Attr lines and renumber continuously", () => {
    const initial = [
      "1. a",
      "@Time",
      "2. b",
      "@Stack",
      "@Time {",
      '  at: "+1.2s",',
      "}",
      "3. c",
    ].join("\n");

    // Enter after `1. a` inserts `2. ` and renumbers `2. b` -> `3. b`, `3. c` -> `4. c`
    const hEnter = createHarness(initial, { line: 1, col: 4 });
    expect(hEnter.run(enterListItem)).toBe(true);
    expect(hEnter.text()).toBe(
      [
        "1. a",
        "2. ",
        "@Time",
        "3. b",
        "@Stack",
        "@Time {",
        '  at: "+1.2s",',
        "}",
        "4. c",
      ].join("\n"),
    );
    expect(hEnter.cursor()).toMatchObject({ line: 2, col: 3 });
    expect(hEnter.undo()).toBe(true);
    expect(hEnter.text()).toBe(initial);

    // Tab on `2. b` indents `@Time` + `2. b` -> `   @Time\n   1. b` and renumbers `3. c` -> `2. c`
    const hTab = createHarness(initial, { line: 3, col: 3 });
    expect(hTab.run(indentListItems)).toBe(true);
    expect(hTab.text()).toBe(
      [
        "1. a",
        "   @Time",
        "   1. b",
        "@Stack",
        "@Time {",
        '  at: "+1.2s",',
        "}",
        "2. c",
      ].join("\n"),
    );

    // Shift-Tab restores exact original numbering and indentation
    expect(hTab.run(outdentListItems)).toBe(true);
    expect(hTab.text()).toBe(initial);
  });

  test("Alt+ArrowUp / Alt+ArrowDown moves leading @Attr blocks together with their list items and renumbers cleanly", () => {
    const initial = [
      "@Stack",
      "1. First",
      "   - Sub 1",
      "",
      "@Time {",
      '  at: "+0.6s",',
      "}",
      "2. Second",
      "   - Sub 2",
    ].join("\n");

    const h = createHarness(initial, { line: 8, col: 5 }); // `2. Se|cond`
    expect(h.run(moveListItemUp)).toBe(true);
    expect(h.text()).toBe(
      [
        "@Time {",
        '  at: "+0.6s",',
        "}",
        "1. Second",
        "   - Sub 2",
        "",
        "@Stack",
        "2. First",
        "   - Sub 1",
      ].join("\n"),
    );
    expect(h.cursor()).toMatchObject({ line: 4, col: 5 });

    expect(h.run(moveListItemDown)).toBe(true);
    expect(h.text()).toBe(initial);
    expect(h.cursor()).toMatchObject({ line: 8, col: 5 });
  });

  test("nested empty item Enter outdent and Backspace outdent keep leading @Attr aligned", () => {
    const hEnter = createHarness("- Parent\n  @Time\n  - ", {
      line: 3,
      col: 4,
    });
    expect(hEnter.run(enterListItem)).toBe(true);
    expect(hEnter.text()).toBe("- Parent\n@Time\n- ");

    const hBs = createHarness("1. Parent\n   @Time\n   1. Child\n2. Next", {
      line: 3,
      col: 6,
    });
    expect(hBs.run(backspaceListItem)).toBe(true);
    expect(hBs.text()).toBe("1. Parent\n@Time\n2. Child\n3. Next");
    expect(hBs.cursor()).toMatchObject({ line: 3, col: 3 });
  });
});
