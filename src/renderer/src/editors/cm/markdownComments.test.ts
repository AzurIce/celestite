import { history, undo } from "@codemirror/commands";
import {
  EditorSelection,
  EditorState,
  Text,
  type Transaction,
} from "@codemirror/state";
import type { Decoration, DecorationSet, EditorView } from "@codemirror/view";
import { describe, expect, test } from "bun:test";
import type { EditorDecor, EditorDecorKind } from "../../notist/types";
import {
  buildCommentDecorations,
  buildToggleMarkdownCommentTransaction,
  findMarkdownComments,
  isLspCommentDecorKind,
  isRangeInsideComments,
  resolveCommentDecorItems,
  toggleMarkdownComment,
} from "./markdownComments";
import { buildNotistDecorSet } from "./notistPreview";

interface CollectedDeco {
  from: number;
  to: number;
  className?: string;
  isReplace: boolean;
  isBlock: boolean;
}

function collectDecorations(set: DecorationSet): CollectedDeco[] {
  const out: CollectedDeco[] = [];
  const cursor = set.iter();
  while (cursor.value) {
    const deco = cursor.value as Decoration & {
      spec?: { class?: string; block?: boolean };
      widget?: unknown;
      point?: boolean;
    };
    out.push({
      from: cursor.from,
      to: cursor.to,
      className: deco.spec?.class,
      isReplace: Boolean(deco.point),
      isBlock: Boolean(deco.spec?.block),
    });
    cursor.next();
  }
  return out;
}

function runToggle(
  doc: string,
  selection:
    | number
    | { anchor: number; head: number }
    | Array<{ anchor: number; head: number }>,
  options: { readOnly?: boolean } = {},
): {
  changed: boolean;
  doc: string;
  selection: { anchor: number; head: number };
  ranges: Array<{ anchor: number; head: number }>;
  state: EditorState;
  undo: () => { doc: string; selection: { anchor: number; head: number } };
} {
  const sel =
    typeof selection === "number"
      ? EditorSelection.cursor(selection)
      : Array.isArray(selection)
        ? EditorSelection.create(
            selection.map((r) => EditorSelection.range(r.anchor, r.head)),
          )
        : EditorSelection.range(selection.anchor, selection.head);

  let state = EditorState.create({
    doc,
    selection: sel,
    extensions: [
      history(),
      EditorState.allowMultipleSelections.of(true),
      ...(options.readOnly ? [EditorState.readOnly.of(true)] : []),
    ],
  });

  const mockView = {
    get state() {
      return state;
    },
    dispatch(tr: Transaction) {
      state = tr.state;
    },
  } as unknown as EditorView;

  const changed = toggleMarkdownComment(mockView);
  const main = state.selection.main;

  return {
    changed,
    doc: state.doc.toString(),
    selection: { anchor: main.anchor, head: main.head },
    ranges: state.selection.ranges.map((r) => ({
      anchor: r.anchor,
      head: r.head,
    })),
    state,
    undo: () => {
      undo(mockView);
      const after = state.selection.main;
      return {
        doc: state.doc.toString(),
        selection: { anchor: after.anchor, head: after.head },
      };
    },
  };
}

describe("findMarkdownComments", () => {
  test("recognizes inline comments, multiple comments on one line, empty comments, and Unicode", () => {
    const doc = Text.of([
      "Hello %% inline note %% world %% 第二段 %% end",
      "Empty %%%% here",
    ]);
    const comments = findMarkdownComments(doc);
    expect(comments).toHaveLength(3);

    expect(doc.sliceString(comments[0].from, comments[0].to)).toBe(
      "%% inline note %%",
    );
    expect(comments[0].isBlock).toBe(false);
    expect(doc.sliceString(comments[0].openFrom, comments[0].openTo)).toBe(
      "%%",
    );
    expect(doc.sliceString(comments[0].closeFrom, comments[0].closeTo)).toBe(
      "%%",
    );

    expect(doc.sliceString(comments[1].from, comments[1].to)).toBe(
      "%% 第二段 %%",
    );
    expect(comments[1].isBlock).toBe(false);

    expect(doc.sliceString(comments[2].from, comments[2].to)).toBe("%%%%");
    expect(comments[2].isBlock).toBe(false);
  });

  test("distinguishes standalone block comments from mid-line multi-line comments", () => {
    const doc = Text.of([
      "Paragraph 1",
      "  %% standalone single-line %%  ",
      "%%",
      "multi-line body",
      "```ts",
      "const insideComment = true;",
      "```",
      "%%",
      "Prefix %% multi-line",
      "continued %% Suffix",
    ]);

    const comments = findMarkdownComments(doc);
    expect(comments).toHaveLength(3);

    // Standalone indented single-line comment
    expect(comments[0].isBlock).toBe(true);
    expect(doc.sliceString(comments[0].from, comments[0].to)).toBe(
      "%% standalone single-line %%",
    );
    expect(doc.sliceString(comments[0].blockFrom, comments[0].blockTo)).toBe(
      "  %% standalone single-line %%  ",
    );

    // Standalone multi-line comment (enclosing fenced code inside comment)
    expect(comments[1].isBlock).toBe(true);
    expect(doc.sliceString(comments[1].from, comments[1].to)).toBe(
      "%%\nmulti-line body\n```ts\nconst insideComment = true;\n```\n%%",
    );

    // Multi-line comment sharing lines with visible text is NOT a standalone block
    expect(comments[2].isBlock).toBe(false);
    expect(doc.sliceString(comments[2].from, comments[2].to)).toBe(
      "%% multi-line\ncontinued %%",
    );
  });

  test("skips fenced code blocks (backtick, tilde, nested, and unclosed)", () => {
    const doc = Text.of([
      "```md",
      "%% inside backtick fence %%",
      "```",
      "",
      "~~~",
      "%% inside tilde fence %%",
      "~~~",
      "",
      "````markdown",
      "```",
      "%% still inside outer 4-backtick fence %%",
      "```",
      "````",
      "",
      "%% real comment %%",
      "",
      "```txt",
      "%% inside unclosed fence %%",
    ]);

    const comments = findMarkdownComments(doc);
    expect(comments).toHaveLength(1);
    expect(doc.sliceString(comments[0].from, comments[0].to)).toBe(
      "%% real comment %%",
    );
  });

  test("skips inline code spans while tolerating stray unclosed backticks", () => {
    const doc = Text.of([
      "Use `%% not a comment %%` and `` `%% also code %%` `` here.",
      "",
      "Unclosed ` backtick does not eat %% real comment %%.",
      "",
      "Escaped backslash in code `\\` still closes before %% after code %%.",
    ]);

    const comments = findMarkdownComments(doc);
    expect(comments.map((c) => doc.sliceString(c.from, c.to))).toEqual([
      "%% real comment %%",
      "%% after code %%",
    ]);
  });

  test("skips inline and block math while keeping currency safe", () => {
    const doc = Text.of([
      "Inline math $a %% b$ and $x + \\$ %% y$ stays math.",
      "Display math $$x %% y$$ and block:",
      "$$",
      "f(x) = x \\$$ %% not a comment",
      "$$",
      "Price is $5 %% real comment %% and $10 total.",
    ]);

    const comments = findMarkdownComments(doc);
    expect(comments.map((c) => doc.sliceString(c.from, c.to))).toEqual([
      "%% real comment %%",
    ]);
  });

  test("respects \\%% escapes outside and inside comments and ignores unclosed %%", () => {
    const singleEscaped = Text.of(["Escaped \\%% not a comment %% here."]);
    expect(findMarkdownComments(singleEscaped)).toHaveLength(0);

    const doc = Text.of([
      "Escaped \\%% not a comment \\%% here.",
      "Even backslash \\\\%% real comment %% here.",
      "Three backslashes \\\\\\%% not a comment \\%% here.",
      "Inner escape %% keep \\%% literal %% done.",
      "Trailing unclosed %% without pair",
    ]);

    const comments = findMarkdownComments(doc);
    expect(comments.map((c) => doc.sliceString(c.from, c.to))).toEqual([
      "%% real comment %%",
      "%% keep \\%% literal %%",
    ]);
  });

  test("isRangeInsideComments checks containment accurately", () => {
    const doc = Text.of(["# Title %% **bold** %%"]);
    const comments = findMarkdownComments(doc);
    expect(isRangeInsideComments(comments, 0, doc.length)).toBe(false);
    expect(isRangeInsideComments(comments, 11, 19)).toBe(true);
    expect(isRangeInsideComments(comments, 8, 22)).toBe(true);
    expect(isRangeInsideComments(comments, 0, 7)).toBe(false);
  });
});

describe("Live Preview & Source comment decorations", () => {
  test("hides inline comment when unfocused or cursor outside, reveals muted when cursor enters", () => {
    const text = "Hello %% secret %% world";

    // Cursor at start (outside comment), focused
    const outsideState = EditorState.create({
      doc: text,
      selection: EditorSelection.cursor(2),
    });
    const hiddenDecos = collectDecorations(
      buildCommentDecorations(outsideState, {
        livePreview: true,
        focused: true,
      }),
    );
    expect(hiddenDecos).toEqual([
      {
        from: 6,
        to: 18,
        className: undefined,
        isReplace: true,
        isBlock: false,
      },
    ]);

    // Cursor inside comment, unfocused -> still hidden
    const unfocusedState = EditorState.create({
      doc: text,
      selection: EditorSelection.cursor(10),
    });
    const unfocusedDecos = collectDecorations(
      buildCommentDecorations(unfocusedState, {
        livePreview: true,
        focused: false,
      }),
    );
    expect(unfocusedDecos).toEqual([
      {
        from: 6,
        to: 18,
        className: undefined,
        isReplace: true,
        isBlock: false,
      },
    ]);

    // Cursor inside comment, focused -> revealed with muted classes
    const insideDecos = collectDecorations(
      buildCommentDecorations(unfocusedState, {
        livePreview: true,
        focused: true,
      }),
    );
    expect(insideDecos).toEqual([
      {
        from: 6,
        to: 8,
        className: "cm-md-comment-marker",
        isReplace: false,
        isBlock: false,
      },
      {
        from: 6,
        to: 18,
        className: "cm-md-comment",
        isReplace: false,
        isBlock: false,
      },
      {
        from: 16,
        to: 18,
        className: "cm-md-comment-marker",
        isReplace: false,
        isBlock: false,
      },
    ]);
  });

  test("collapses standalone block comments with block: true replace and expands on cursor entry", () => {
    const text = "Above\n  %%\n  hidden\n  %%\nBelow";
    const doc = Text.of(text.split("\n"));
    const blockStart = doc.line(2).from;
    const blockEnd = doc.line(4).to;

    const outsideState = EditorState.create({
      doc: text,
      selection: EditorSelection.cursor(0),
    });
    const collapsed = collectDecorations(
      buildCommentDecorations(outsideState, {
        livePreview: true,
        focused: true,
      }),
    );
    expect(collapsed).toEqual([
      {
        from: blockStart,
        to: blockEnd,
        className: undefined,
        isReplace: true,
        isBlock: true,
      },
    ]);

    // Cursor at leading indent of opening line (`blockStart`) expands the block
    const insideState = EditorState.create({
      doc: text,
      selection: EditorSelection.cursor(blockStart),
    });
    const expanded = collectDecorations(
      buildCommentDecorations(insideState, {
        livePreview: true,
        focused: true,
      }),
    );
    expect(expanded.some((d) => d.isReplace)).toBe(false);
    expect(expanded.some((d) => d.className === "cm-md-comment")).toBe(true);
    expect(
      expanded.filter((d) => d.className === "cm-md-comment-marker"),
    ).toHaveLength(2);
  });

  test("source mode always renders muted styling without hiding", () => {
    const text = "Above\n%% block note %%\nInline %% tip %%";
    const state = EditorState.create({
      doc: text,
      selection: EditorSelection.cursor(0),
    });
    const decos = collectDecorations(
      buildCommentDecorations(state, { livePreview: false, focused: false }),
    );
    expect(decos.some((d) => d.isReplace)).toBe(false);
    expect(decos.filter((d) => d.className === "cm-md-comment")).toHaveLength(
      2,
    );
    expect(
      decos.filter((d) => d.className === "cm-md-comment-marker"),
    ).toHaveLength(4);
  });

  test("consumes Notist LSP comment decors (all kind shapes) and merges cleanly with local fallback", () => {
    expect(isLspCommentDecorKind({ type: "comment" })).toBe(true);
    expect(isLspCommentDecorKind({ type: "Comment" })).toBe(true);
    expect(isLspCommentDecorKind("comment")).toBe(true);
    expect(isLspCommentDecorKind("Comment")).toBe(true);
    expect(isLspCommentDecorKind({ type: "strong" })).toBe(false);

    const text = '%% lsp comment %% and #fn("%%") and %% **bold** %%';
    const lspDecors: EditorDecor[] = [
      {
        kind: { type: "comment" },
        span: { from: 0, to: 17 },
        markers: [
          { from: 0, to: 2 },
          { from: 15, to: 17 },
        ],
        content: { from: 2, to: 15 },
      },
      {
        kind: {
          type: "widget-slot",
          slot_id: 1,
          slot_kind: "notist-inline-expr",
          is_block: false,
        },
        span: { from: 22, to: 31 },
        markers: [],
        content: null,
      },
      // Simulate older LSP emitting `strong` inside local-fallback comment
      {
        kind: { type: "strong" },
        span: { from: 39, to: 47 },
        markers: [
          { from: 39, to: 41 },
          { from: 45, to: 47 },
        ],
        content: { from: 41, to: 45 },
      },
    ];

    // Unfocused: both comments hidden, `#fn("%%")` untouched, inner `strong` skipped
    const outsideState = EditorState.create({
      doc: text,
      selection: EditorSelection.cursor(20),
    });
    const hidden = collectDecorations(
      buildNotistDecorSet(outsideState, lspDecors, true),
    );
    expect(hidden).toEqual([
      {
        from: 0,
        to: 17,
        className: undefined,
        isReplace: true,
        isBlock: false,
      },
      {
        from: 36,
        to: 50,
        className: undefined,
        isReplace: true,
        isBlock: false,
      },
    ]);

    // Cursor inside first LSP comment: first revealed muted, second still hidden
    const insideFirst = EditorState.create({
      doc: text,
      selection: EditorSelection.cursor(5),
    });
    const mixed = collectDecorations(
      buildNotistDecorSet(insideFirst, lspDecors, true),
    );
    expect(mixed).toEqual([
      {
        from: 0,
        to: 2,
        className: "cm-md-comment-marker",
        isReplace: false,
        isBlock: false,
      },
      {
        from: 0,
        to: 17,
        className: "cm-md-comment",
        isReplace: false,
        isBlock: false,
      },
      {
        from: 15,
        to: 17,
        className: "cm-md-comment-marker",
        isReplace: false,
        isBlock: false,
      },
      {
        from: 36,
        to: 50,
        className: undefined,
        isReplace: true,
        isBlock: false,
      },
    ]);

    // Also verifies string variant `kind: "Comment"` without explicit markers
    const stringKindDecor: EditorDecor[] = [
      {
        kind: "Comment" as unknown as EditorDecorKind,
        span: { from: 0, to: 17 },
        markers: [],
        content: null,
      },
    ];
    const stringKindState = EditorState.create({
      doc: "%% lsp comment %%",
      selection: EditorSelection.cursor(4),
    });
    const revealedStringKind = collectDecorations(
      buildNotistDecorSet(stringKindState, stringKindDecor, true),
    );
    expect(revealedStringKind).toEqual([
      {
        from: 0,
        to: 2,
        className: "cm-md-comment-marker",
        isReplace: false,
        isBlock: false,
      },
      {
        from: 0,
        to: 17,
        className: "cm-md-comment",
        isReplace: false,
        isBlock: false,
      },
      {
        from: 15,
        to: 17,
        className: "cm-md-comment-marker",
        isReplace: false,
        isBlock: false,
      },
    ]);

    // Excluded span prevents false local fallback inside `#fn("%%")`
    const resolved = resolveCommentDecorItems(
      Text.of(['#fn("%% not comment %%")']),
      [],
      [{ from: 0, to: 24 }],
    );
    expect(resolved).toHaveLength(0);
  });
});

describe("Mod-/ toggleMarkdownComment", () => {
  test("wraps and unwraps current line with single cursor, preserving indentation", () => {
    const wrapped = runToggle("  hello world", 5); // `  hel|lo world`
    expect(wrapped.changed).toBe(true);
    expect(wrapped.doc).toBe("  %% hello world %%");
    expect(wrapped.selection).toEqual({ anchor: 8, head: 8 }); // `  %% hel|lo world %%`

    const unwrapped = runToggle(wrapped.doc, wrapped.selection.head);
    expect(unwrapped.doc).toBe("  hello world");
    expect(unwrapped.selection).toEqual({ anchor: 5, head: 5 });

    // Cursor in leading indent of already-commented line unwraps cleanly
    const indentCursor = runToggle("  %% hello world %%", 0);
    expect(indentCursor.doc).toBe("  hello world");
    expect(indentCursor.selection).toEqual({ anchor: 0, head: 0 });
  });

  test("inserts %%  %% on empty or whitespace-only line with cursor in middle and round-trips", () => {
    const onEmpty = runToggle("", 0);
    expect(onEmpty.doc).toBe("%%  %%");
    expect(onEmpty.selection).toEqual({ anchor: 3, head: 3 });

    const undoEmpty = onEmpty.undo();
    expect(undoEmpty.doc).toBe("");
    expect(undoEmpty.selection).toEqual({ anchor: 0, head: 0 });

    const toggleBack = runToggle(onEmpty.doc, onEmpty.selection.head);
    expect(toggleBack.doc).toBe("");
    expect(toggleBack.selection).toEqual({ anchor: 0, head: 0 });

    const onIndentedEmpty = runToggle("    ", 4);
    expect(onIndentedEmpty.doc).toBe("    %%  %%");
    expect(onIndentedEmpty.selection).toEqual({ anchor: 7, head: 7 });

    const toggleIndentedBack = runToggle(
      onIndentedEmpty.doc,
      onIndentedEmpty.selection.head,
    );
    expect(toggleIndentedBack.doc).toBe("    ");
    expect(toggleIndentedBack.selection).toEqual({ anchor: 4, head: 4 });
  });

  test("unwraps existing inline or multi-line comment when cursor is inside", () => {
    const inline = runToggle("before %% note %% after", 12); // `before %% no|te %% after`
    expect(inline.doc).toBe("before note after");
    expect(inline.selection).toEqual({ anchor: 9, head: 9 });

    const tight = runToggle("%%tight%%", 4);
    expect(tight.doc).toBe("tight");
    expect(tight.selection).toEqual({ anchor: 2, head: 2 });

    const block = runToggle("top\n%%\nline 1\nline 2\n%%\nbottom", 10);
    expect(block.doc).toBe("top\nline 1\nline 2\nbottom");
  });

  test("toggles inline selection and unwraps selected %% ... %% (ignoring surrounding whitespace)", () => {
    const wrapped = runToggle("Hello world!", { anchor: 6, head: 11 });
    expect(wrapped.doc).toBe("Hello %% world %%!");
    expect(wrapped.selection).toEqual({ anchor: 9, head: 14 });

    // Toggling again with inner text still selected unwraps cleanly
    const roundTrip = runToggle(wrapped.doc, wrapped.selection);
    expect(roundTrip.doc).toBe("Hello world!");
    expect(roundTrip.selection).toEqual({ anchor: 6, head: 11 });

    // Selecting the entire comment plus outer whitespace unwraps cleanly
    const outerSelected = runToggle("Hello  %% world %%  !", {
      anchor: 5,
      head: 20,
    });
    expect(outerSelected.doc).toBe("Hello  world  !");

    // Two distinct comments in one selection are NOT mis-unwrapped
    const twoComments = runToggle("%% a %% and %% b %%", {
      anchor: 0,
      head: 19,
    });
    expect(twoComments.doc).toBe("%% %% a %% and %% b %% %%");
  });

  test("wraps and unwraps multi-line whole-line selections and Shift+Down selections cleanly", () => {
    const doc = "line 1\nline 2\nline 3";

    // Whole-line selection of lines 1-2
    const wrapped = runToggle(doc, { anchor: 0, head: 13 });
    expect(wrapped.doc).toBe("%%\nline 1\nline 2\n%%\nline 3");
    expect(wrapped.selection).toEqual({ anchor: 3, head: 16 });

    // Second Mod-/ restores original lines cleanly
    const unwrapped = runToggle(wrapped.doc, wrapped.selection);
    expect(unwrapped.doc).toBe(doc);
    expect(unwrapped.selection).toEqual({ anchor: 0, head: 13 });

    // Shift+Down ending at column 0 of line 3 (offset 14) does not touch line 3
    const shiftDown = runToggle(doc, { anchor: 0, head: 14 });
    expect(shiftDown.doc).toBe("%%\nline 1\nline 2\n%%\nline 3");

    // Partial mid-line multi-line selection wraps inline and preserves backward direction
    const partial = runToggle("Hello world\nand foo bar", {
      anchor: 19,
      head: 6,
    });
    expect(partial.doc).toBe("Hello %% world\nand foo %% bar");
    expect(partial.selection).toEqual({ anchor: 22, head: 9 });

    // Single undo reverts cleanly
    const undone = partial.undo();
    expect(undone.doc).toBe("Hello world\nand foo bar");
    expect(undone.selection).toEqual({ anchor: 19, head: 6 });
  });

  test("supports multiple cursors in one transaction and respects read-only editors", () => {
    const multi = runToggle("alpha\nbeta", [
      { anchor: 2, head: 2 },
      { anchor: 8, head: 8 },
    ]);
    expect(multi.doc).toBe("%% alpha %%\n%% beta %%");
    expect(multi.undo().doc).toBe("alpha\nbeta");

    const readOnlyState = EditorState.create({
      doc: "immutable",
      extensions: [EditorState.readOnly.of(true)],
    });
    expect(buildToggleMarkdownCommentTransaction(readOnlyState)).toBeNull();
    const roResult = runToggle("immutable", 3, { readOnly: true });
    expect(roResult.changed).toBe(false);
    expect(roResult.doc).toBe("immutable");
  });
});
