import {
  EditorSelection,
  type ChangeSpec,
  type EditorState,
  type Extension,
  Prec,
  RangeSetBuilder,
  type SelectionRange,
  StateEffect,
  StateField,
  type Text,
  type TransactionSpec,
} from "@codemirror/state";
import {
  type Command,
  Decoration,
  type DecorationSet,
  EditorView,
  keymap,
  ViewPlugin,
} from "@codemirror/view";

export interface CommentSpan {
  from: number;
  to: number;
}

export interface MarkdownCommentRange {
  /** Start offset of opening `%%` */
  from: number;
  /** End offset immediately after closing `%%` */
  to: number;
  /** Opening `%%` marker range */
  openFrom: number;
  openTo: number;
  /** Closing `%%` marker range */
  closeFrom: number;
  closeTo: number;
  /** True when the comment is the sole non-whitespace content on its line(s) */
  isBlock: boolean;
  /** Line-aligned block range (`startLine.from` .. `endLine.to`) */
  blockFrom: number;
  blockTo: number;
}

export interface CommentDecorInput {
  from: number;
  to: number;
  markers?: readonly CommentSpan[];
  isBlock?: boolean;
}

export interface ResolvedCommentDecor {
  from: number;
  to: number;
  markers: readonly CommentSpan[];
  isBlock: boolean;
  blockFrom: number;
  blockTo: number;
}

export interface BuildCommentDecorOptions {
  livePreview: boolean;
  focused: boolean;
  lspComments?: readonly CommentDecorInput[];
  excludedSpans?: readonly CommentSpan[];
}

interface PendingDeco {
  from: number;
  to: number;
  deco: Decoration;
  isReplace?: boolean;
}

const OPEN_FENCE_RE = /^( {0,3})(`{3,}|~{3,})(.*)$/;
const CLOSING_FENCE_RE = /^( {0,3})(`{3,}|~{3,})[ \t]*$/;
const HORIZONTAL_WS_RE = /^[ \t]*$/;

const hideInlineDeco = Decoration.replace({});
const hideBlockDeco = Decoration.replace({ block: true });

function isClosingFence(
  lineText: string,
  fenceChar: string,
  minLength: number,
): boolean {
  const match = CLOSING_FENCE_RE.exec(lineText);
  if (!match) return false;
  const seq = match[2];
  return seq[0] === fenceChar && seq.length >= minLength;
}

function isHorizontalSpace(ch: string | undefined): boolean {
  return ch === " " || ch === "\t";
}

function isMathBoundarySpace(ch: string | undefined): boolean {
  return (
    ch === undefined || ch === " " || ch === "\t" || ch === "\n" || ch === "\r"
  );
}

function isAsciiDigit(ch: string | undefined): boolean {
  if (!ch) return false;
  const code = ch.charCodeAt(0);
  return code >= 48 && code <= 57;
}

function isBlankLineAfterNewline(text: string, nlPos: number): boolean {
  let k = nlPos + 1;
  while (k < text.length && isHorizontalSpace(text[k])) {
    k += 1;
  }
  return k < text.length && text[k] === "\n";
}

function computeLineBlockInfo(
  doc: Text,
  from: number,
  to: number,
): { isBlock: boolean; blockFrom: number; blockTo: number } {
  const startLine = doc.lineAt(from);
  const endLine = doc.lineAt(to);
  const before = doc.sliceString(startLine.from, from);
  const after = doc.sliceString(to, endLine.to);
  const isBlock = HORIZONTAL_WS_RE.test(before) && HORIZONTAL_WS_RE.test(after);
  return {
    isBlock,
    blockFrom: startLine.from,
    blockTo: endLine.to,
  };
}

/**
 * Checks whether a Notist LSP `EditorDecor.kind` value represents a comment.
 * Accepts both tagged object variants (`{ type: "comment" }` / `{ type: "Comment" }`)
 * and plain string variants (`"comment"` / `"Comment"`).
 */
export function isLspCommentDecorKind(kind: unknown): boolean {
  if (typeof kind === "string") {
    return kind.toLowerCase() === "comment";
  }
  if (typeof kind === "object" && kind !== null && "type" in kind) {
    const type = (kind as { type?: unknown }).type;
    return typeof type === "string" && type.toLowerCase() === "comment";
  }
  return false;
}

/**
 * Scans a CodeMirror `Text` document for Obsidian-style `%% ... %%` comments
 * (both inline and multi-line block), skipping CommonMark fenced code blocks,
 * inline code spans, block/inline math (`$$ ... $$` / `$ ... $`), escaped
 * `\%%` sequences, and any optional pre-identified excluded spans (such as
 * Notist LSP code/widget/attribute spans).
 */
export function findMarkdownComments(
  doc: Text,
  excludedSpans: readonly CommentSpan[] = [],
): MarkdownCommentRange[] {
  const text = doc.toString();
  const len = text.length;
  const comments: MarkdownCommentRange[] = [];

  const sortedExcluded =
    excludedSpans.length > 0
      ? excludedSpans
          .map((s) => ({
            from: Math.max(0, Math.min(s.from, len)),
            to: Math.max(0, Math.min(s.to, len)),
          }))
          .filter((s) => s.to > s.from)
          .sort((a, b) => a.from - b.from || b.to - a.to)
      : [];
  let exIdx = 0;

  let i = 0;
  let atLineStart = true;

  while (i < len) {
    while (exIdx < sortedExcluded.length && sortedExcluded[exIdx].to <= i) {
      exIdx += 1;
    }
    if (
      exIdx < sortedExcluded.length &&
      sortedExcluded[exIdx].from <= i &&
      i < sortedExcluded[exIdx].to
    ) {
      const target = sortedExcluded[exIdx].to;
      atLineStart = target > 0 && text[target - 1] === "\n";
      i = target;
      continue;
    }

    if (atLineStart) {
      const nl = text.indexOf("\n", i);
      const lineEnd = nl === -1 ? len : nl;
      const lineText = text.slice(i, lineEnd);
      const fenceMatch = OPEN_FENCE_RE.exec(lineText);
      if (fenceMatch) {
        const seq = fenceMatch[2];
        const fenceChar = seq[0];
        const info = fenceMatch[3];
        if (!(fenceChar === "`" && info.includes("`"))) {
          // Skip the entire fenced code block until matching closing fence or EOF.
          i = nl === -1 ? len : nl + 1;
          while (i < len) {
            const nextNl = text.indexOf("\n", i);
            const nextEnd = nextNl === -1 ? len : nextNl;
            const nextLine = text.slice(i, nextEnd);
            i = nextNl === -1 ? len : nextNl + 1;
            if (isClosingFence(nextLine, fenceChar, seq.length)) {
              break;
            }
          }
          atLineStart = true;
          continue;
        }
      }
      atLineStart = false;
    }

    const ch = text[i];

    if (ch === "\n") {
      i += 1;
      atLineStart = true;
      continue;
    }

    // Backslash escape: handles `\%%`, `\\%%`, `\` before backtick or dollar.
    if (ch === "\\") {
      if (i + 1 < len && text[i + 1] === "\n") {
        i += 2;
        atLineStart = true;
      } else {
        i = Math.min(i + 2, len);
      }
      continue;
    }

    // CommonMark inline code span (exact matching backtick run, within paragraph).
    if (ch === "`") {
      let tickEnd = i + 1;
      while (tickEnd < len && text[tickEnd] === "`") {
        tickEnd += 1;
      }
      const tickLen = tickEnd - i;

      let j = tickEnd;
      let closedAt = -1;
      while (j < len) {
        if (text[j] === "\n") {
          if (isBlankLineAfterNewline(text, j)) break;
          j += 1;
          continue;
        }
        if (text[j] === "`") {
          let closeEnd = j + 1;
          while (closeEnd < len && text[closeEnd] === "`") {
            closeEnd += 1;
          }
          if (closeEnd - j === tickLen) {
            closedAt = closeEnd;
            break;
          }
          j = closeEnd;
          continue;
        }
        j += 1;
      }

      i = closedAt !== -1 ? closedAt : tickEnd;
      continue;
    }

    // Display math (`$$ ... $$`, single-line or multi-line).
    if (ch === "$" && text[i + 1] === "$") {
      let j = i + 2;
      let closedAt = -1;
      while (j < len) {
        if (text[j] === "\\") {
          j += 2;
          continue;
        }
        if (text[j] === "$" && text[j + 1] === "$") {
          closedAt = j + 2;
          break;
        }
        j += 1;
      }
      i = closedAt !== -1 ? closedAt : i + 2;
      continue;
    }

    // Inline math (`$ ... $`), currency-safe (`$5 and $10` won't open math).
    if (ch === "$") {
      if (!isMathBoundarySpace(text[i + 1])) {
        let j = i + 1;
        let closedAt = -1;
        while (j < len) {
          if (text[j] === "\n") {
            if (isBlankLineAfterNewline(text, j)) break;
            j += 1;
            continue;
          }
          if (text[j] === "\\") {
            j += 2;
            continue;
          }
          if (text[j] === "$") {
            if (text[j + 1] === "$") {
              j += 2;
              continue;
            }
            if (
              !isMathBoundarySpace(text[j - 1]) &&
              !isAsciiDigit(text[j + 1])
            ) {
              closedAt = j + 1;
              break;
            }
          }
          j += 1;
        }
        if (closedAt !== -1) {
          i = closedAt;
          continue;
        }
      }
      i += 1;
      continue;
    }

    // Obsidian-style `%% ... %%` comment.
    if (ch === "%" && text[i + 1] === "%") {
      let j = i + 2;
      let closeFrom = -1;
      while (j < len - 1) {
        if (text[j] === "\\") {
          j += 2;
          continue;
        }
        if (text[j] === "%" && text[j + 1] === "%") {
          closeFrom = j;
          break;
        }
        j += 1;
      }

      if (closeFrom !== -1) {
        const from = i;
        const to = closeFrom + 2;
        const block = computeLineBlockInfo(doc, from, to);
        comments.push({
          from,
          to,
          openFrom: from,
          openTo: from + 2,
          closeFrom,
          closeTo: to,
          ...block,
        });
        i = to;
        continue;
      }

      i += 2;
      continue;
    }

    i += 1;
  }

  return comments;
}

/**
 * Returns true if `[from, to]` is completely contained inside any comment range.
 */
export function isRangeInsideComments(
  comments: readonly CommentSpan[],
  from: number,
  to: number,
): boolean {
  for (const c of comments) {
    if (c.from > from) break;
    if (c.from <= from && to <= c.to) {
      return true;
    }
  }
  return false;
}

/**
 * Merges LSP-provided comment decors with local `%% ... %%` fallback matches.
 * LSP comment ranges take precedence; local fallback comments that overlap an
 * LSP comment or fall strictly inside an excluded LSP span (e.g. code block,
 * inline code, widget slot, or Notist attribute) are skipped.
 */
export function resolveCommentDecorItems(
  doc: Text,
  lspComments: readonly CommentDecorInput[] = [],
  excludedSpans: readonly CommentSpan[] = [],
): ResolvedCommentDecor[] {
  const docLen = doc.length;
  const clamp = (n: number) => Math.max(0, Math.min(n, docLen));
  const resolved: ResolvedCommentDecor[] = [];

  for (const item of lspComments) {
    const from = clamp(item.from);
    const to = clamp(item.to);
    if (to <= from) continue;

    let markers: CommentSpan[] = [];
    if (item.markers && item.markers.length > 0) {
      markers = item.markers
        .map((m) => ({
          from: Math.max(from, clamp(m.from)),
          to: Math.min(to, clamp(m.to)),
        }))
        .filter((m) => m.to > m.from);
    } else if (
      to - from >= 4 &&
      doc.sliceString(from, from + 2) === "%%" &&
      doc.sliceString(to - 2, to) === "%%"
    ) {
      markers = [
        { from, to: from + 2 },
        { from: to - 2, to },
      ];
    }

    const block = computeLineBlockInfo(doc, from, to);
    resolved.push({
      from,
      to,
      markers,
      ...block,
    });
  }

  const skipSpans: CommentSpan[] = [
    ...excludedSpans,
    ...resolved.map((c) => ({ from: c.from, to: c.to })),
  ];
  const localComments = findMarkdownComments(doc, skipSpans);
  for (const local of localComments) {
    const overlapsLsp = resolved.some(
      (lsp) => lsp.from < local.to && local.from < lsp.to,
    );
    if (overlapsLsp) continue;

    resolved.push({
      from: local.from,
      to: local.to,
      markers: [
        { from: local.openFrom, to: local.openTo },
        { from: local.closeFrom, to: local.closeTo },
      ],
      isBlock: local.isBlock,
      blockFrom: local.blockFrom,
      blockTo: local.blockTo,
    });
  }

  resolved.sort((a, b) => a.from - b.from || a.to - b.to);

  // Deduplicate any accidental overlaps while keeping earlier spans.
  const deduped: ResolvedCommentDecor[] = [];
  let lastTo = -1;
  for (const item of resolved) {
    if (item.from < lastTo) continue;
    deduped.push(item);
    lastTo = item.to;
  }

  return deduped;
}

function isRangeTouched(
  state: EditorState,
  focused: boolean,
  from: number,
  to: number,
): boolean {
  if (!focused) return false;
  for (const range of state.selection.ranges) {
    if (range.from <= to && range.to >= from) {
      return true;
    }
  }
  return false;
}

/**
 * Pure helper that builds CodeMirror 6 decorations for `%% ... %%` comments.
 * - In Live Preview mode: hides untouched comments (inline replace or zero-height
 *   block replace for standalone lines) and reveals muted source when the cursor
 *   or selection touches the comment.
 * - In Source mode: always displays muted gray styling without hiding.
 */
export function buildCommentDecorations(
  state: EditorState,
  options: BuildCommentDecorOptions,
): DecorationSet {
  const comments = resolveCommentDecorItems(
    state.doc,
    options.lspComments,
    options.excludedSpans,
  );
  if (comments.length === 0) return Decoration.none;

  const pending: PendingDeco[] = [];

  for (const c of comments) {
    const touchFrom = c.isBlock ? c.blockFrom : c.from;
    const touchTo = c.isBlock ? c.blockTo : c.to;
    const active =
      !options.livePreview ||
      isRangeTouched(state, options.focused, touchFrom, touchTo);

    if (!active) {
      if (c.isBlock) {
        pending.push({
          from: c.blockFrom,
          to: c.blockTo,
          deco: hideBlockDeco,
          isReplace: true,
        });
      } else {
        pending.push({
          from: c.from,
          to: c.to,
          deco: hideInlineDeco,
          isReplace: true,
        });
      }
      continue;
    }

    pending.push({
      from: c.from,
      to: c.to,
      deco: Decoration.mark({ class: "cm-md-comment" }),
    });
    for (const m of c.markers) {
      if (m.to > m.from) {
        pending.push({
          from: m.from,
          to: m.to,
          deco: Decoration.mark({ class: "cm-md-comment-marker" }),
        });
      }
    }
  }

  pending.sort(
    (a, b) =>
      a.from - b.from || a.deco.startSide - b.deco.startSide || a.to - b.to,
  );

  const builder = new RangeSetBuilder<Decoration>();
  let lastReplaceTo = -1;
  for (const item of pending) {
    if (item.isReplace) {
      if (item.from < lastReplaceTo) continue;
      lastReplaceTo = item.to;
    }
    builder.add(item.from, item.to, item.deco);
  }
  return builder.finish();
}

function computeUncommentRemovals(
  doc: Text,
  comment: MarkdownCommentRange,
): {
  openFrom: number;
  openTo: number;
  closeFrom: number;
  closeTo: number;
} {
  const startLine = doc.lineAt(comment.from);
  const endLine = doc.lineAt(comment.to);

  // Check if opening `%%` sits alone on its own line in a multi-line comment.
  const openStandaloneLine =
    endLine.number > startLine.number &&
    HORIZONTAL_WS_RE.test(doc.sliceString(startLine.from, comment.from)) &&
    HORIZONTAL_WS_RE.test(doc.sliceString(comment.openTo, startLine.to));

  let openFrom = comment.openFrom;
  let openTo = comment.openTo;
  if (openStandaloneLine) {
    openFrom = startLine.from;
    openTo = Math.min(doc.length, startLine.to + 1);
  } else if (
    comment.openTo < comment.closeFrom &&
    doc.sliceString(comment.openTo, comment.openTo + 1) === " "
  ) {
    openTo = comment.openTo + 1;
  }

  // Check if closing `%%` sits alone on its own line in a multi-line comment.
  const closeStandaloneLine =
    endLine.number > startLine.number &&
    HORIZONTAL_WS_RE.test(doc.sliceString(endLine.from, comment.closeFrom)) &&
    HORIZONTAL_WS_RE.test(doc.sliceString(comment.to, endLine.to));

  let closeFrom = comment.closeFrom;
  let closeTo = comment.closeTo;
  if (closeStandaloneLine) {
    closeFrom = Math.max(openTo, endLine.from - 1);
    closeTo = endLine.to;
  } else if (
    comment.closeFrom > openTo &&
    doc.sliceString(comment.closeFrom - 1, comment.closeFrom) === " "
  ) {
    closeFrom = comment.closeFrom - 1;
  }

  return { openFrom, openTo, closeFrom, closeTo };
}

function buildRangeWithDirection(
  original: SelectionRange,
  from: number,
  to: number,
): SelectionRange {
  return original.anchor <= original.head
    ? EditorSelection.range(from, to)
    : EditorSelection.range(to, from);
}

function uncommentChangesForRange(
  doc: Text,
  comment: MarkdownCommentRange,
  range: SelectionRange,
): { changes: ChangeSpec[]; range: SelectionRange } {
  const { openFrom, openTo, closeFrom, closeTo } = computeUncommentRemovals(
    doc,
    comment,
  );
  const changes: ChangeSpec[] = [];
  if (openTo > openFrom) {
    changes.push({ from: openFrom, to: openTo, insert: "" });
  }
  if (closeTo > closeFrom) {
    changes.push({ from: closeFrom, to: closeTo, insert: "" });
  }

  const openRemoved = openTo - openFrom;
  const closeRemoved = closeTo - closeFrom;
  const mapPos = (pos: number): number => {
    let next = pos;
    if (pos > openFrom) {
      next -= Math.min(pos - openFrom, openRemoved);
    }
    if (pos > closeFrom) {
      next -= Math.min(pos - closeFrom, closeRemoved);
    }
    return Math.max(0, next);
  };

  if (range.empty) {
    return {
      changes,
      range: EditorSelection.cursor(mapPos(range.head)),
    };
  }

  const newFrom = mapPos(Math.max(range.from, openTo));
  const newTo = mapPos(Math.min(range.to, closeFrom));
  return {
    changes,
    range: buildRangeWithDirection(
      range,
      Math.min(newFrom, newTo),
      Math.max(newFrom, newTo),
    ),
  };
}

function findTrimmedBounds(
  doc: Text,
  from: number,
  to: number,
): { from: number; to: number } | null {
  const text = doc.sliceString(from, to);
  let start = 0;
  let end = text.length;
  while (start < end && /\s/.test(text[start])) start += 1;
  while (end > start && /\s/.test(text[end - 1])) end -= 1;
  if (start >= end) return null;
  return { from: from + start, to: from + end };
}

/**
 * Computes the CodeMirror 6 transaction spec for toggling Obsidian-style
 * `%% ... %%` comments across all active selection ranges (`Mod-/`).
 */
export function buildToggleMarkdownCommentTransaction(
  state: EditorState,
): TransactionSpec | null {
  if (state.readOnly) return null;
  const doc = state.doc;
  const comments = findMarkdownComments(doc);

  return state.changeByRange((range) => {
    if (range.empty) {
      const pos = range.head;

      // 1. Cursor inside an existing `%% ... %%` comment -> unwrap it.
      const containing = comments.find((c) => c.from <= pos && pos <= c.to);
      if (containing) {
        return uncommentChangesForRange(doc, containing, range);
      }

      const line = doc.lineAt(pos);
      const lineText = line.text;

      // 2. Empty or whitespace-only line -> insert `%%  %%` and place cursor in middle.
      if (HORIZONTAL_WS_RE.test(lineText)) {
        const insertAt = line.to;
        return {
          changes: { from: insertAt, to: insertAt, insert: "%%  %%" },
          range: EditorSelection.cursor(insertAt + 3),
        };
      }

      const indentMatch = /^[ \t]*/.exec(lineText);
      const indentLen = indentMatch ? indentMatch[0].length : 0;
      const contentFrom = line.from + indentLen;
      const trimmedEnd = line.from + lineText.trimEnd().length;

      // 3. Cursor in leading indent of a line whose entire content is a single comment -> unwrap.
      const wholeLineComment = comments.find(
        (c) => c.from === contentFrom && c.to === trimmedEnd,
      );
      if (wholeLineComment) {
        return uncommentChangesForRange(doc, wholeLineComment, range);
      }

      // 4. Otherwise wrap current line content while preserving leading indentation.
      const nextCursor = pos >= contentFrom ? pos + 3 : pos;
      return {
        changes: [
          { from: contentFrom, to: contentFrom, insert: "%% " },
          { from: line.to, to: line.to, insert: " %%" },
        ],
        range: EditorSelection.cursor(nextCursor),
      };
    }

    // Non-empty selection: check if already wrapped by a single `%% ... %%` comment.
    const trimmed = findTrimmedBounds(doc, range.from, range.to);
    if (trimmed) {
      const exactMatch = comments.find(
        (c) => c.from === trimmed.from && c.to === trimmed.to,
      );
      if (exactMatch) {
        return uncommentChangesForRange(doc, exactMatch, range);
      }

      // Also unwrap if selection sits immediately inside an enclosing `%% ... %%`
      // (e.g. toggling `Mod-/` twice on the same selection).
      const enclosing = comments.find(
        (c) =>
          c.from <= trimmed.from &&
          trimmed.to <= c.to &&
          doc.sliceString(c.openTo, trimmed.from).trim() === "" &&
          doc.sliceString(trimmed.to, c.closeFrom).trim() === "",
      );
      if (enclosing) {
        return uncommentChangesForRange(doc, enclosing, range);
      }
    }

    const startLine = doc.lineAt(range.from);
    const endLine = doc.lineAt(range.to);

    // Single-line selection
    if (startLine.number === endLine.number) {
      if (range.from === startLine.from && range.to === startLine.to) {
        if (HORIZONTAL_WS_RE.test(startLine.text)) {
          return {
            changes: { from: startLine.to, to: startLine.to, insert: "%%  %%" },
            range: EditorSelection.cursor(startLine.to + 3),
          };
        }
        const indentMatch = /^[ \t]*/.exec(startLine.text);
        const indentLen = indentMatch ? indentMatch[0].length : 0;
        const contentFrom = startLine.from + indentLen;
        return {
          changes: [
            { from: contentFrom, to: contentFrom, insert: "%% " },
            { from: startLine.to, to: startLine.to, insert: " %%" },
          ],
          range: buildRangeWithDirection(
            range,
            contentFrom + 3,
            startLine.to + 3,
          ),
        };
      }

      return {
        changes: [
          { from: range.from, to: range.from, insert: "%% " },
          { from: range.to, to: range.to, insert: " %%" },
        ],
        range: buildRangeWithDirection(range, range.from + 3, range.to + 3),
      };
    }

    // Multi-line selection: detect whole-line selection (including Shift+Down ending at col 0).
    const endsAtLineStart =
      range.to === endLine.from && endLine.number > startLine.number;
    const effectiveEndLine = endsAtLineStart
      ? doc.line(endLine.number - 1)
      : endLine;
    const effectiveTo = endsAtLineStart ? effectiveEndLine.to : range.to;

    const startsWholeLine = HORIZONTAL_WS_RE.test(
      doc.sliceString(startLine.from, range.from),
    );
    const endsWholeLine =
      endsAtLineStart ||
      HORIZONTAL_WS_RE.test(doc.sliceString(effectiveTo, effectiveEndLine.to));

    if (startsWholeLine && endsWholeLine) {
      return {
        changes: [
          { from: startLine.from, to: startLine.from, insert: "%%\n" },
          {
            from: effectiveEndLine.to,
            to: effectiveEndLine.to,
            insert: "\n%%",
          },
        ],
        range: buildRangeWithDirection(
          range,
          startLine.from + 3,
          effectiveEndLine.to + 3,
        ),
      };
    }

    // Partial mid-line multi-line selection -> inline wrap.
    return {
      changes: [
        { from: range.from, to: range.from, insert: "%% " },
        { from: range.to, to: range.to, insert: " %%" },
      ],
      range: buildRangeWithDirection(range, range.from + 3, range.to + 3),
    };
  });
}

/**
 * CodeMirror 6 command for `Mod-/` to toggle Obsidian-style `%% ... %%` comments.
 */
export const toggleMarkdownComment: Command = (view) => {
  const spec = buildToggleMarkdownCommentTransaction(view.state);
  if (!spec) return false;
  view.dispatch(
    view.state.update(spec, {
      scrollIntoView: true,
      userEvent: "input",
    }),
  );
  return true;
};

/**
 * High-precedence `Mod-/` keybinding for Markdown and Notist editors,
 * overriding CM6's default `toggleComment` (`<!-- -->` / `//`).
 */
export const markdownCommentKeymap: Extension = Prec.high(
  keymap.of([
    {
      key: "Mod-/",
      run: toggleMarkdownComment,
    },
  ]),
);

/**
 * Quiet muted styling for revealed / source-view `%% ... %%` comments.
 * Adapts automatically to light and dark themes via Celestite CSS tokens.
 */
export const markdownCommentTheme: Extension = EditorView.theme({
  ".cm-md-comment, .cm-md-comment span": {
    color: "var(--syn-comment, var(--text-muted))",
    fontWeight: "400",
    textDecoration: "none",
  },
  ".cm-md-comment .cm-md-comment-marker, .cm-md-comment-marker": {
    color: "var(--text-muted)",
    fontFamily: "var(--font-mono)",
    fontSize: "0.86em",
    fontWeight: "400",
    opacity: "0.85",
  },
});

const setCommentFocusEffect = StateEffect.define<boolean>();

function isWindowBlurForView(view: EditorView): boolean {
  return (
    typeof document !== "undefined" &&
    !document.hasFocus() &&
    document.activeElement === view.contentDOM
  );
}

/**
 * Source-view extension for `%% ... %%` comments: always displays muted gray
 * styling without hiding and binds `Mod-/` comment toggling.
 */
export function createMarkdownCommentSourceExtension(): Extension {
  const decorProvider = EditorView.decorations.compute(["doc"], (state) =>
    buildCommentDecorations(state, { livePreview: false, focused: true }),
  );
  return [decorProvider, markdownCommentTheme, markdownCommentKeymap];
}

/**
 * Live Preview extension for `%% ... %%` comments in the Markdown view:
 * hides inline and standalone-block comments when the cursor is outside and
 * reveals muted source when the cursor enters or selects the comment.
 */
export function createMarkdownCommentLivePreviewExtension(): Extension {
  const focusField = StateField.define<boolean>({
    create: () => false,
    update(value, tr) {
      for (const effect of tr.effects) {
        if (effect.is(setCommentFocusEffect)) {
          return effect.value;
        }
      }
      return value;
    },
  });

  const decorProvider = EditorView.decorations.compute(
    [focusField, "selection", "doc"],
    (state) =>
      buildCommentDecorations(state, {
        livePreview: true,
        focused: state.field(focusField),
      }),
  );

  const focusHandlers = EditorView.domEventHandlers({
    focus(_event, view) {
      if (!view.state.field(focusField)) {
        view.dispatch({ effects: setCommentFocusEffect.of(true) });
      }
    },
    blur(_event, view) {
      if (isWindowBlurForView(view)) return;
      if (view.state.field(focusField)) {
        view.dispatch({ effects: setCommentFocusEffect.of(false) });
      }
    },
  });

  const focusSyncPlugin = ViewPlugin.fromClass(
    class {
      private destroyed = false;
      private readonly onWindowFocus: () => void;

      constructor(private readonly view: EditorView) {
        this.onWindowFocus = () => {
          queueMicrotask(() => {
            if (this.destroyed) return;
            if (
              typeof document !== "undefined" &&
              document.hasFocus() &&
              !this.view.hasFocus &&
              this.view.state.field(focusField)
            ) {
              this.view.dispatch({ effects: setCommentFocusEffect.of(false) });
            }
          });
        };
        if (typeof window !== "undefined") {
          window.addEventListener("focus", this.onWindowFocus);
        }

        if (view.hasFocus && !view.state.field(focusField)) {
          queueMicrotask(() => {
            if (
              !this.destroyed &&
              this.view.hasFocus &&
              !this.view.state.field(focusField)
            ) {
              this.view.dispatch({ effects: setCommentFocusEffect.of(true) });
            }
          });
        }
      }

      destroy() {
        this.destroyed = true;
        if (typeof window !== "undefined") {
          window.removeEventListener("focus", this.onWindowFocus);
        }
      }
    },
  );

  return [
    focusField,
    decorProvider,
    focusHandlers,
    focusSyncPlugin,
    markdownCommentTheme,
    markdownCommentKeymap,
  ];
}
