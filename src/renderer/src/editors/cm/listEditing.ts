import { completionStatus } from "@codemirror/autocomplete";
import { isolateHistory } from "@codemirror/commands";
import {
  EditorSelection,
  Prec,
  Text,
  type ChangeSpec,
  type Extension,
} from "@codemirror/state";
import { keymap, type Command, type EditorView } from "@codemirror/view";
import { measureIndentColumns, stripIndentColumns } from "./listLayout";
import { findMarkdownComments } from "./markdownComments";

export type ListItemType = "unordered" | "ordered" | "task";

export interface AnalyzedListLine {
  lineNumber: number;
  from: number;
  to: number;
  text: string;
  kind: "plain" | "blank" | "item" | "continuation";
  inFrontmatter: boolean;
  inFencedCode: boolean;
  inMathBlock: boolean;
  inComment: boolean;
  /** True when this line belongs to a standalone `@Attr` block attached immediately above a list item */
  isLeadingAttr: boolean;
  /** 1-based line number of the owning list item when `isLeadingAttr` is true, else `null` */
  attrTargetLine: number | null;
  /**
   * 1-based first line owned by this item (includes immediately-preceding
   * same-indent `@Attr` lines for `kind === "item"`; equals `lineNumber` otherwise).
   */
  startLine: number;

  indentLen: number;
  indentCols: number;
  depth: number;
  enclosingDepth: number;
  baseIndent: number;
  contentCol: number;
  parentLine: number | null;
  endLine: number;

  listType: ListItemType | null;
  bullet: "-" | "*" | "+" | null;
  orderNumber: number | null;
  orderDelimiter: "." | ")" | null;
  taskChecked: boolean | null;

  markerFrom: number;
  markerEnd: number;
  afterMarkerWs: number;
  taskFrom: number;
  contentFrom: number;
  isEmpty: boolean;
}

interface StackEntry {
  lineNumber: number;
  indentCols: number;
  contentCol: number;
}

interface CandidateAttrBlock {
  startLine: number;
  endLine: number;
  indentCols: number;
  parentLine: number | null;
}

const FRONTMATTER_OPEN_RE = /^---[ \t]*$/;
const FRONTMATTER_CLOSE_RE = /^(?:---|\.\.\.)[ \t]*$/;
const THEMATIC_BREAK_RE =
  /^(?:\*(?:[ \t]*\*){2,}|-(?:[ \t]*-){2,}|_(?:[ \t]*_){2,})[ \t]*$/;
const UNORDERED_MARKER_RE = /^([-*+])(?:([ \t]+)|$)/;
const ORDERED_MARKER_RE = /^(\d{1,9})([.)])(?:([ \t]+)|$)/;
const TASK_CHECKBOX_RE = /^\[([ xX])\](?:([ \t]+)|$)/;
const OPEN_FENCE_RE = /^(`{3,}|~{3,})(.*)$/;
const CLOSE_FENCE_RE = /^(`{3,}|~{3,})[ \t]*$/;
const MATH_FENCE_RE = /^\$\$[ \t]*$/;
const ATTR_HEAD_RE =
  /^@([A-Za-z_][A-Za-z0-9_]*(?:(?:\.|::)[A-Za-z_][A-Za-z0-9_]*)*)/;

function findCommentBlockLines(doc: Text): Set<number> {
  const commentLines = new Set<number>();
  const comments = findMarkdownComments(doc);
  for (const c of comments) {
    const startLn = doc.lineAt(c.from).number;
    const endPos = c.to > c.from ? c.to - 1 : c.from;
    const endLn = doc.lineAt(endPos).number;
    for (let ln = startLn; ln <= endLn; ln++) {
      const line = doc.line(ln);
      const { length: indentLen } = measureIndentColumns(line.text);
      const contentStart = line.from + indentLen;
      const contentEnd = line.from + line.text.trimEnd().length;
      if (
        c.isBlock ||
        (contentStart >= c.from && contentEnd <= c.to) ||
        (ln > startLn && ln < endLn)
      ) {
        commentLines.add(ln);
      }
    }
  }
  return commentLines;
}

/**
 * Scans a standalone Notist `@Attr` block starting on `startLine` at `attrIndentCols`
 * (supports bare `@Stack`, single-line `@Time { ... }` / `@Cue(...)`, stacked inline
 * `@Stack @Time`, and multi-line `@Time {\n  ...\n}` / `@Cue(\n  ...\n)`).
 * Returns the inclusive 1-based closing line number, or `null` if the line is not a
 * valid closed standalone attribute block.
 */
function scanStandaloneAttrBlock(
  doc: Text,
  startLine: number,
  attrIndentCols: number,
  commentLines: ReadonlySet<number>,
): number | null {
  let curLn = startLine;
  let curText = doc.line(curLn).text;
  let pos = measureIndentColumns(curText).length;

  const skipSpaces = () => {
    while (
      pos < curText.length &&
      (curText[pos] === " " || curText[pos] === "\t")
    ) {
      pos += 1;
    }
  };

  while (true) {
    const headMatch = ATTR_HEAD_RE.exec(curText.slice(pos));
    if (!headMatch) return null;
    pos += headMatch[0].length;
    skipSpaces();

    if (pos >= curText.length) {
      return curLn;
    }

    // Optional balanced `(...)` and/or `{...}` argument/body groups.
    const scanBalancedGroup = (openCh: "(" | "{"): boolean => {
      const closeFor = (ch: string): string =>
        ch === "{" ? "}" : ch === "(" ? ")" : "]";
      const delimStack: string[] = [closeFor(openCh)];
      pos += 1;
      let inDoubleQuote = false;

      while (delimStack.length > 0) {
        if (pos >= curText.length) {
          curLn += 1;
          if (curLn > doc.lines) return false;
          if (commentLines.has(curLn)) return false;
          curText = doc.line(curLn).text;
          const nextIndent = measureIndentColumns(curText);
          const nextRest = curText.slice(nextIndent.length);
          if (nextRest.length > 0) {
            if (nextIndent.cols < attrIndentCols) return false;
            if (OPEN_FENCE_RE.test(nextRest) || MATH_FENCE_RE.test(nextRest)) {
              return false;
            }
          }
          pos = 0;
          continue;
        }

        const ch = curText[pos]!;
        if (inDoubleQuote) {
          if (ch === "\\") {
            pos += 2;
            continue;
          }
          if (ch === '"') {
            inDoubleQuote = false;
          }
          pos += 1;
          continue;
        }

        if (ch === '"') {
          inDoubleQuote = true;
          pos += 1;
          continue;
        }

        if (ch === "/" && curText[pos + 1] === "/") {
          pos = curText.length;
          continue;
        }

        if (ch === "{" || ch === "(" || ch === "[") {
          delimStack.push(closeFor(ch));
          pos += 1;
          continue;
        }

        if (ch === "}" || ch === ")" || ch === "]") {
          if (delimStack[delimStack.length - 1] !== ch) return false;
          delimStack.pop();
          pos += 1;
          continue;
        }

        pos += 1;
      }

      return true;
    };

    if (curText[pos] === "(") {
      if (!scanBalancedGroup("(")) return null;
      skipSpaces();
      if (pos < curText.length && curText[pos] === "{") {
        if (!scanBalancedGroup("{")) return null;
        skipSpaces();
      }
    } else if (curText[pos] === "{") {
      if (!scanBalancedGroup("{")) return null;
      skipSpaces();
    } else if (curText[pos] === "@") {
      // Bare attr followed by another `@Attr` on the same line (e.g. `@Stack @Time`)
      continue;
    } else {
      // Trailing prose (e.g. `@alice please check this`) is NOT a standalone `@Attr`
      return null;
    }

    if (pos >= curText.length) {
      return curLn;
    }

    if (curText[pos] === "@") {
      continue;
    }

    return null;
  }
}

function measureSpacesAfter(
  str: string,
  startCol: number,
): { cols: number; length: number } {
  let cols = startCol;
  let i = 0;
  while (i < str.length) {
    const ch = str[i];
    if (ch === " ") {
      cols += 1;
      i += 1;
    } else if (ch === "\t") {
      cols += 4 - (cols % 4);
      i += 1;
    } else {
      break;
    }
  }
  return { cols: cols - startCol, length: i };
}

function findFrontmatterEndLine(doc: Text): number {
  if (doc.lines < 2) return 0;
  if (!FRONTMATTER_OPEN_RE.test(doc.line(1).text)) return 0;
  for (let ln = 2; ln <= doc.lines; ln++) {
    if (FRONTMATTER_CLOSE_RE.test(doc.line(ln).text)) {
      return ln;
    }
  }
  return 0;
}

/**
 * Pure synchronous CommonMark-aware list analyzer over a CM6 `Text` document.
 * Detects YAML frontmatter, fenced code blocks, math blocks, comment blocks,
 * unordered/ordered/task items, immediately-preceding same-indent `@Attr` lines,
 * continuation lines, and exact subtree `startLine`..`endLine` ranges without LSP delay.
 */
export function analyzeListLines(doc: Text): AnalyzedListLine[] {
  const result: AnalyzedListLine[] = new Array(doc.lines);
  const stack: StackEntry[] = [];
  const frontmatterEnd = findFrontmatterEndLine(doc);
  const commentLines = findCommentBlockLines(doc);
  const candidateAttrs = new Map<number, CandidateAttrBlock>();

  let openFence: {
    char: string;
    length: number;
    baseIndent: number;
    indentCols: number;
    enclosingDepth: number;
  } | null = null;
  let inMathBlock = false;
  let mathBaseIndent = 0;
  let mathEnclosingDepth = 0;

  const markStackEndLine = (ln: number) => {
    for (const entry of stack) {
      result[entry.lineNumber - 1]!.endLine = ln;
    }
  };

  for (let ln = 1; ln <= doc.lines; ln++) {
    const line = doc.line(ln);
    const text = line.text;
    const { cols: indentCols, length: indentLen } = measureIndentColumns(text);
    const rest = text.slice(indentLen);

    if (ln <= frontmatterEnd) {
      result[ln - 1] = {
        lineNumber: ln,
        from: line.from,
        to: line.to,
        text,
        kind: "plain",
        inFrontmatter: true,
        inFencedCode: false,
        inMathBlock: false,
        inComment: false,
        isLeadingAttr: false,
        attrTargetLine: null,
        startLine: ln,
        indentLen,
        indentCols,
        depth: 0,
        enclosingDepth: 0,
        baseIndent: 0,
        contentCol: 0,
        parentLine: null,
        endLine: ln,
        listType: null,
        bullet: null,
        orderNumber: null,
        orderDelimiter: null,
        taskChecked: null,
        markerFrom: line.from + indentLen,
        markerEnd: line.from + indentLen,
        afterMarkerWs: line.from + indentLen,
        taskFrom: line.from + indentLen,
        contentFrom: line.from + indentLen,
        isEmpty: rest.length === 0,
      };
      continue;
    }

    // If a non-blank line dedents past the enclosing list item of an open fence or
    // math block, the list item terminates and closes the inner block.
    if (
      openFence &&
      openFence.enclosingDepth > 0 &&
      rest.length > 0 &&
      indentCols < openFence.baseIndent
    ) {
      openFence = null;
    }
    if (
      inMathBlock &&
      mathEnclosingDepth > 0 &&
      rest.length > 0 &&
      indentCols < mathBaseIndent
    ) {
      inMathBlock = false;
    }

    if (openFence) {
      const enclosingDepth = stack.length;
      const top = enclosingDepth > 0 ? stack[enclosingDepth - 1]! : null;
      const baseIndent = top ? top.contentCol : 0;
      const closeMatch = CLOSE_FENCE_RE.exec(rest);
      const maxCloseIndent =
        openFence.baseIndent === 0
          ? 3
          : Math.max(openFence.baseIndent, openFence.indentCols) + 3;
      const isClose =
        closeMatch !== null &&
        closeMatch[1]![0] === openFence.char &&
        closeMatch[1]!.length >= openFence.length &&
        indentCols <= maxCloseIndent;

      if (rest.length > 0) {
        markStackEndLine(ln);
      }

      result[ln - 1] = {
        lineNumber: ln,
        from: line.from,
        to: line.to,
        text,
        kind: enclosingDepth > 0 ? "continuation" : "plain",
        inFrontmatter: false,
        inFencedCode: true,
        inMathBlock: false,
        inComment: false,
        isLeadingAttr: false,
        attrTargetLine: null,
        startLine: ln,
        indentLen,
        indentCols,
        depth: enclosingDepth,
        enclosingDepth,
        baseIndent,
        contentCol: baseIndent,
        parentLine: top ? top.lineNumber : null,
        endLine: ln,
        listType: null,
        bullet: null,
        orderNumber: null,
        orderDelimiter: null,
        taskChecked: null,
        markerFrom: line.from + indentLen,
        markerEnd: line.from + indentLen,
        afterMarkerWs: line.from + indentLen,
        taskFrom: line.from + indentLen,
        contentFrom: line.from + indentLen,
        isEmpty: rest.length === 0,
      };
      if (isClose) {
        openFence = null;
      }
      continue;
    }

    if (inMathBlock) {
      const enclosingDepth = stack.length;
      const top = enclosingDepth > 0 ? stack[enclosingDepth - 1]! : null;
      const baseIndent = top ? top.contentCol : 0;
      const maxMathIndent = mathBaseIndent + 3;
      const isClose = MATH_FENCE_RE.test(rest) && indentCols <= maxMathIndent;

      if (rest.length > 0) {
        markStackEndLine(ln);
      }

      result[ln - 1] = {
        lineNumber: ln,
        from: line.from,
        to: line.to,
        text,
        kind: enclosingDepth > 0 ? "continuation" : "plain",
        inFrontmatter: false,
        inFencedCode: false,
        inMathBlock: true,
        inComment: false,
        isLeadingAttr: false,
        attrTargetLine: null,
        startLine: ln,
        indentLen,
        indentCols,
        depth: enclosingDepth,
        enclosingDepth,
        baseIndent,
        contentCol: baseIndent,
        parentLine: top ? top.lineNumber : null,
        endLine: ln,
        listType: null,
        bullet: null,
        orderNumber: null,
        orderDelimiter: null,
        taskChecked: null,
        markerFrom: line.from + indentLen,
        markerEnd: line.from + indentLen,
        afterMarkerWs: line.from + indentLen,
        taskFrom: line.from + indentLen,
        contentFrom: line.from + indentLen,
        isEmpty: rest.length === 0,
      };
      if (isClose) {
        inMathBlock = false;
      }
      continue;
    }

    if (commentLines.has(ln)) {
      if (rest.length > 0) {
        while (
          stack.length > 0 &&
          stack[stack.length - 1]!.contentCol > indentCols
        ) {
          stack.pop();
        }
      }
      const enclosingDepth = stack.length;
      const top = enclosingDepth > 0 ? stack[enclosingDepth - 1]! : null;
      const baseIndent = top ? top.contentCol : 0;
      if (rest.length > 0) {
        markStackEndLine(ln);
      }
      result[ln - 1] = {
        lineNumber: ln,
        from: line.from,
        to: line.to,
        text,
        kind:
          rest.length === 0
            ? "blank"
            : enclosingDepth > 0
              ? "continuation"
              : "plain",
        inFrontmatter: false,
        inFencedCode: false,
        inMathBlock: false,
        inComment: true,
        isLeadingAttr: false,
        attrTargetLine: null,
        startLine: ln,
        indentLen,
        indentCols,
        depth: enclosingDepth,
        enclosingDepth,
        baseIndent,
        contentCol: baseIndent,
        parentLine: top ? top.lineNumber : null,
        endLine: ln,
        listType: null,
        bullet: null,
        orderNumber: null,
        orderDelimiter: null,
        taskChecked: null,
        markerFrom: line.from + indentLen,
        markerEnd: line.from + indentLen,
        afterMarkerWs: line.from + indentLen,
        taskFrom: line.from + indentLen,
        contentFrom: line.from + indentLen,
        isEmpty: rest.length === 0,
      };
      continue;
    }

    if (rest.length === 0) {
      const enclosingDepth = stack.length;
      const top = enclosingDepth > 0 ? stack[enclosingDepth - 1]! : null;
      const baseIndent = top ? top.contentCol : 0;
      result[ln - 1] = {
        lineNumber: ln,
        from: line.from,
        to: line.to,
        text,
        kind: "blank",
        inFrontmatter: false,
        inFencedCode: false,
        inMathBlock: false,
        inComment: false,
        isLeadingAttr: false,
        attrTargetLine: null,
        startLine: ln,
        indentLen,
        indentCols,
        depth: enclosingDepth,
        enclosingDepth,
        baseIndent,
        contentCol: baseIndent,
        parentLine: top ? top.lineNumber : null,
        endLine: ln,
        listType: null,
        bullet: null,
        orderNumber: null,
        orderDelimiter: null,
        taskChecked: null,
        markerFrom: line.from + indentLen,
        markerEnd: line.from + indentLen,
        afterMarkerWs: line.from + indentLen,
        taskFrom: line.from + indentLen,
        contentFrom: line.from + indentLen,
        isEmpty: true,
      };
      continue;
    }

    while (
      stack.length > 0 &&
      stack[stack.length - 1]!.contentCol > indentCols
    ) {
      stack.pop();
    }

    const enclosingDepth = stack.length;
    const top = enclosingDepth > 0 ? stack[enclosingDepth - 1]! : null;
    const baseIndent = top ? top.contentCol : 0;
    const parentLine = top ? top.lineNumber : null;
    const relIndent = indentCols - baseIndent;

    if (relIndent <= 3) {
      const fenceMatch = OPEN_FENCE_RE.exec(rest);
      if (fenceMatch) {
        const seq = fenceMatch[1]!;
        const info = fenceMatch[2]!;
        if (!(seq[0] === "`" && info.includes("`"))) {
          openFence = {
            char: seq[0]!,
            length: seq.length,
            baseIndent,
            indentCols,
            enclosingDepth,
          };
          markStackEndLine(ln);
          result[ln - 1] = {
            lineNumber: ln,
            from: line.from,
            to: line.to,
            text,
            kind: enclosingDepth > 0 ? "continuation" : "plain",
            inFrontmatter: false,
            inFencedCode: true,
            inMathBlock: false,
            inComment: false,
            isLeadingAttr: false,
            attrTargetLine: null,
            startLine: ln,
            indentLen,
            indentCols,
            depth: enclosingDepth,
            enclosingDepth,
            baseIndent,
            contentCol: baseIndent,
            parentLine,
            endLine: ln,
            listType: null,
            bullet: null,
            orderNumber: null,
            orderDelimiter: null,
            taskChecked: null,
            markerFrom: line.from + indentLen,
            markerEnd: line.from + indentLen,
            afterMarkerWs: line.from + indentLen,
            taskFrom: line.from + indentLen,
            contentFrom: line.from + indentLen,
            isEmpty: false,
          };
          continue;
        }
      }

      if (MATH_FENCE_RE.test(rest)) {
        inMathBlock = true;
        mathBaseIndent = baseIndent;
        mathEnclosingDepth = enclosingDepth;
        markStackEndLine(ln);
        result[ln - 1] = {
          lineNumber: ln,
          from: line.from,
          to: line.to,
          text,
          kind: enclosingDepth > 0 ? "continuation" : "plain",
          inFrontmatter: false,
          inFencedCode: false,
          inMathBlock: true,
          inComment: false,
          isLeadingAttr: false,
          attrTargetLine: null,
          startLine: ln,
          indentLen,
          indentCols,
          depth: enclosingDepth,
          enclosingDepth,
          baseIndent,
          contentCol: baseIndent,
          parentLine,
          endLine: ln,
          listType: null,
          bullet: null,
          orderNumber: null,
          orderDelimiter: null,
          taskChecked: null,
          markerFrom: line.from + indentLen,
          markerEnd: line.from + indentLen,
          afterMarkerWs: line.from + indentLen,
          taskFrom: line.from + indentLen,
          contentFrom: line.from + indentLen,
          isEmpty: false,
        };
        continue;
      }
    }

    if (rest.startsWith("@")) {
      const attrEndLine = scanStandaloneAttrBlock(
        doc,
        ln,
        indentCols,
        commentLines,
      );
      if (attrEndLine !== null) {
        candidateAttrs.set(attrEndLine, {
          startLine: ln,
          endLine: attrEndLine,
          indentCols,
          parentLine,
        });
        for (let k = ln; k <= attrEndLine; k++) {
          const kLine = doc.line(k);
          const kText = kLine.text;
          const { cols: kIndentCols, length: kIndentLen } =
            measureIndentColumns(kText);
          const kRest = kText.slice(kIndentLen);
          if (kRest.length > 0) {
            markStackEndLine(k);
          }
          result[k - 1] = {
            lineNumber: k,
            from: kLine.from,
            to: kLine.to,
            text: kText,
            kind: enclosingDepth > 0 ? "continuation" : "plain",
            inFrontmatter: false,
            inFencedCode: false,
            inMathBlock: false,
            inComment: false,
            isLeadingAttr: false,
            attrTargetLine: null,
            startLine: k,
            indentLen: kIndentLen,
            indentCols: kIndentCols,
            depth: enclosingDepth,
            enclosingDepth,
            baseIndent,
            contentCol: baseIndent,
            parentLine,
            endLine: k,
            listType: null,
            bullet: null,
            orderNumber: null,
            orderDelimiter: null,
            taskChecked: null,
            markerFrom: kLine.from + kIndentLen,
            markerEnd: kLine.from + kIndentLen,
            afterMarkerWs: kLine.from + kIndentLen,
            taskFrom: kLine.from + kIndentLen,
            contentFrom: kLine.from + kIndentLen,
            isEmpty: kRest.length === 0,
          };
        }
        ln = attrEndLine;
        continue;
      }
    }

    if (relIndent <= 3 && !THEMATIC_BREAK_RE.test(rest)) {
      const unorderedMatch = UNORDERED_MARKER_RE.exec(rest);
      const orderedMatch = unorderedMatch ? null : ORDERED_MARKER_RE.exec(rest);

      if (unorderedMatch || orderedMatch) {
        const markerToken = unorderedMatch
          ? unorderedMatch[1]!
          : `${orderedMatch![1]!}${orderedMatch![2]!}`;
        const wsAfter = unorderedMatch
          ? (unorderedMatch[2] ?? "")
          : (orderedMatch![3] ?? "");
        const markerEndCol = indentCols + markerToken.length;
        const afterInfo = measureSpacesAfter(wsAfter, markerEndCol);
        const isEmptyAfterMarker =
          rest.length === markerToken.length + wsAfter.length;
        // CommonMark §5.2: empty item or 5+ spaces after marker -> contentCol = markerEnd + 1
        const paddingCols =
          isEmptyAfterMarker || afterInfo.cols === 0 || afterInfo.cols >= 5
            ? 1
            : afterInfo.cols;
        const contentCol = markerEndCol + paddingCols;

        const markerFrom = line.from + indentLen;
        const markerEnd = markerFrom + markerToken.length;
        const afterMarkerWs = markerEnd + wsAfter.length;

        const afterMarkerRest = rest.slice(markerToken.length + wsAfter.length);
        const taskMatch =
          wsAfter.length > 0 ? TASK_CHECKBOX_RE.exec(afterMarkerRest) : null;
        const taskChecked = taskMatch
          ? taskMatch[1]!.toLowerCase() === "x"
          : null;
        const taskFrom = afterMarkerWs;
        const contentFrom = taskMatch
          ? afterMarkerWs + taskMatch[0].length
          : afterMarkerWs;

        const contentText = text.slice(contentFrom - line.from);
        const isEmpty = contentText.trim().length === 0;

        const bullet = unorderedMatch
          ? (unorderedMatch[1] as "-" | "*" | "+")
          : null;
        const orderNumber = orderedMatch
          ? Number.parseInt(orderedMatch[1]!, 10)
          : null;
        const orderDelimiter = orderedMatch
          ? (orderedMatch[2] as "." | ")")
          : null;
        const listType: ListItemType =
          taskChecked !== null
            ? "task"
            : orderNumber !== null
              ? "ordered"
              : "unordered";

        markStackEndLine(ln);

        result[ln - 1] = {
          lineNumber: ln,
          from: line.from,
          to: line.to,
          text,
          kind: "item",
          inFrontmatter: false,
          inFencedCode: false,
          inMathBlock: false,
          inComment: false,
          isLeadingAttr: false,
          attrTargetLine: null,
          startLine: ln,
          indentLen,
          indentCols,
          depth: enclosingDepth,
          enclosingDepth,
          baseIndent,
          contentCol,
          parentLine,
          endLine: ln,
          listType,
          bullet,
          orderNumber,
          orderDelimiter,
          taskChecked,
          markerFrom,
          markerEnd,
          afterMarkerWs,
          taskFrom,
          contentFrom,
          isEmpty,
        };

        stack.push({
          lineNumber: ln,
          indentCols,
          contentCol,
        });
        continue;
      }
    }

    markStackEndLine(ln);
    result[ln - 1] = {
      lineNumber: ln,
      from: line.from,
      to: line.to,
      text,
      kind: enclosingDepth > 0 ? "continuation" : "plain",
      inFrontmatter: false,
      inFencedCode: false,
      inMathBlock: false,
      inComment: false,
      isLeadingAttr: false,
      attrTargetLine: null,
      startLine: ln,
      indentLen,
      indentCols,
      depth: enclosingDepth,
      enclosingDepth,
      baseIndent,
      contentCol: baseIndent,
      parentLine,
      endLine: ln,
      listType: null,
      bullet: null,
      orderNumber: null,
      orderDelimiter: null,
      taskChecked: null,
      markerFrom: line.from + indentLen,
      markerEnd: line.from + indentLen,
      afterMarkerWs: line.from + indentLen,
      taskFrom: line.from + indentLen,
      contentFrom: line.from + indentLen,
      isEmpty: false,
    };
  }

  // Attach contiguous same-indent standalone `@Attr` blocks immediately above
  // each list item so indent/outdent/move/renumber operations keep them linked.
  if (candidateAttrs.size > 0) {
    for (let ln = 1; ln <= doc.lines; ln++) {
      const item = result[ln - 1]!;
      if (item.kind !== "item") continue;
      let cursor = ln - 1;
      while (cursor >= 1) {
        const block = candidateAttrs.get(cursor);
        if (
          !block ||
          block.indentCols !== item.indentCols ||
          block.parentLine !== item.parentLine
        ) {
          break;
        }
        for (let k = block.startLine; k <= block.endLine; k++) {
          const attrLine = result[k - 1]!;
          attrLine.isLeadingAttr = true;
          attrLine.attrTargetLine = ln;
        }
        item.startLine = block.startLine;
        cursor = block.startLine - 1;
      }
    }
  }

  return result;
}

/**
 * Returns the contiguous sibling list (array of 1-based item line numbers) that
 * contains `itemLine`, separated by at most blank lines at the same `parentLine`.
 */
function getSiblingGroup(
  lines: readonly AnalyzedListLine[],
  itemLine: number,
): number[] {
  const item = lines[itemLine - 1];
  if (!item || item.kind !== "item") return [];

  const parentLine = item.parentLine;
  const startScan = parentLine !== null ? parentLine + 1 : 1;
  const endScan =
    parentLine !== null ? lines[parentLine - 1]!.endLine : lines.length;

  let group: number[] = [];
  let found = false;

  for (let ln = startScan; ln <= endScan; ln++) {
    const cur = lines[ln - 1]!;
    if (cur.kind === "blank") continue;
    if (
      cur.isLeadingAttr &&
      cur.attrTargetLine !== null &&
      lines[cur.attrTargetLine - 1]!.parentLine === parentLine
    ) {
      continue;
    }
    if (cur.kind === "item" && cur.parentLine === parentLine) {
      group.push(ln);
      if (ln === itemLine) {
        found = true;
      }
      ln = cur.endLine;
    } else {
      if (found) return group;
      group = [];
    }
  }

  return found ? group : [];
}

/**
 * Returns the contiguous ordered sibling run (same `parentLine` and same
 * `orderDelimiter`) containing `itemLine`.
 */
function getOrderedRun(
  lines: readonly AnalyzedListLine[],
  itemLine: number,
): number[] {
  const item = lines[itemLine - 1];
  if (!item || item.kind !== "item" || item.orderNumber === null) return [];

  const siblings = getSiblingGroup(lines, itemLine);
  const idx = siblings.indexOf(itemLine);
  if (idx < 0) return [];

  const delim = item.orderDelimiter;
  let start = idx;
  while (start > 0) {
    const prev = lines[siblings[start - 1]! - 1]!;
    if (prev.orderNumber !== null && prev.orderDelimiter === delim) {
      start -= 1;
    } else {
      break;
    }
  }

  let end = idx;
  while (end + 1 < siblings.length) {
    const next = lines[siblings[end + 1]! - 1]!;
    if (next.orderNumber !== null && next.orderDelimiter === delim) {
      end += 1;
    } else {
      break;
    }
  }

  return siblings.slice(start, end + 1);
}

/**
 * Checks whether `parentLine` already ends with a child ordered list of `delimiter`
 * (no interrupting non-ordered item or plain block after it).
 */
function parentEndsWithOrderedRun(
  lines: readonly AnalyzedListLine[],
  parentLine: number,
  delimiter: "." | ")",
): boolean {
  const parent = lines[parentLine - 1];
  if (!parent || parent.kind !== "item") return false;
  if (parent.endLine <= parentLine) return false;

  let lastDirectChild: AnalyzedListLine | null = null;
  for (let ln = parentLine + 1; ln <= parent.endLine; ln++) {
    const cur = lines[ln - 1]!;
    if (cur.kind === "blank") continue;
    if (
      cur.isLeadingAttr &&
      cur.attrTargetLine !== null &&
      lines[cur.attrTargetLine - 1]!.parentLine === parentLine
    ) {
      continue;
    }
    if (cur.kind === "item" && cur.parentLine === parentLine) {
      lastDirectChild = cur;
      ln = cur.endLine;
    } else {
      lastDirectChild = null;
    }
  }

  return (
    lastDirectChild !== null &&
    lastDirectChild.orderNumber !== null &&
    lastDirectChild.orderDelimiter === delimiter
  );
}

function shiftLineText(text: string, deltaCols: number): string {
  if (deltaCols === 0 || text.length === 0) return text;
  if (deltaCols > 0) {
    return " ".repeat(deltaCols) + text;
  }
  return stripIndentColumns(text, -deltaCols);
}

function replaceOrderedNumber(
  lineText: string,
  indentLen: number,
  oldDigitsLen: number,
  newNumber: number,
): string {
  return (
    lineText.slice(0, indentLen) +
    String(newNumber) +
    lineText.slice(indentLen + oldDigitsLen)
  );
}

interface RenumberResult {
  lines: string[];
  /** Per 1-based line number: character length change in that line's own ordered number */
  markerDigitDelta: Map<number, number>;
  /** Per 1-based line number: extra indent columns shifted due to an ancestor's digit-width change */
  ancestorWidthShift: Map<number, number>;
}

/**
 * Normalizes ordered list runs touching any line in `seedLines`.
 * If an ordered item's digit width changes (e.g. `9.` <-> `10.`), shifts its
 * owned subtree/continuation lines by the exact width delta so CommonMark nesting
 * remains 100% valid.
 */
function renumberOrderedRuns(
  rawLines: string[],
  seedLines: Iterable<number>,
  preferredStartByLine: Map<number, number> = new Map(),
): RenumberResult {
  const nextLines = rawLines.slice();
  const markerDigitDelta = new Map<number, number>();
  const ancestorWidthShift = new Map<number, number>();

  const analyzed = analyzeListLines(Text.of(nextLines));
  const visitedRuns = new Set<string>();

  for (const seed of seedLines) {
    if (seed < 1 || seed > analyzed.length) continue;
    const item = analyzed[seed - 1]!;
    if (item.kind !== "item" || item.orderNumber === null) continue;

    const run = getOrderedRun(analyzed, seed);
    if (run.length === 0) continue;

    const runKey = `${run[0]}:${run[run.length - 1]}`;
    if (visitedRuns.has(runKey)) continue;
    visitedRuns.add(runKey);

    let startNum: number | undefined;
    for (const ln of run) {
      if (preferredStartByLine.has(ln)) {
        startNum = preferredStartByLine.get(ln)!;
        break;
      }
    }
    if (startNum === undefined) {
      startNum = analyzed[run[0]! - 1]!.orderNumber ?? 1;
    }

    for (let i = 0; i < run.length; i++) {
      const ln = run[i]!;
      const cur = analyzed[ln - 1]!;
      const expected = startNum + i;
      if (cur.orderNumber === expected) continue;

      const oldDigits = String(cur.orderNumber!);
      const newDigits = String(expected);
      const widthDelta = newDigits.length - oldDigits.length;

      nextLines[ln - 1] = replaceOrderedNumber(
        nextLines[ln - 1]!,
        cur.indentLen,
        oldDigits.length,
        expected,
      );
      markerDigitDelta.set(ln, (markerDigitDelta.get(ln) ?? 0) + widthDelta);

      if (widthDelta !== 0 && cur.endLine > ln) {
        for (let childLn = ln + 1; childLn <= cur.endLine; childLn++) {
          const childText = nextLines[childLn - 1]!;
          if (childText.length === 0) continue;
          nextLines[childLn - 1] = shiftLineText(childText, widthDelta);
          ancestorWidthShift.set(
            childLn,
            (ancestorWidthShift.get(childLn) ?? 0) + widthDelta,
          );
        }
      }
    }
  }

  return { lines: nextLines, markerDigitDelta, ancestorWidthShift };
}

function getSelectedLineRange(
  doc: Text,
  from: number,
  to: number,
): { startLine: number; endLine: number } {
  const startLine = doc.lineAt(from).number;
  if (to <= from) {
    return { startLine, endLine: startLine };
  }
  const endLineObj = doc.lineAt(to);
  if (to === endLineObj.from && endLineObj.number > startLine) {
    return { startLine, endLine: endLineObj.number - 1 };
  }
  return { startLine, endLine: endLineObj.number };
}

function collectSelectedRootItems(
  lines: readonly AnalyzedListLine[],
  startLine: number,
  endLine: number,
): number[] {
  const selectedItems = new Set<number>();
  for (let ln = startLine; ln <= endLine; ln++) {
    const info = lines[ln - 1]!;
    if (info.kind === "item") {
      selectedItems.add(ln);
    }
  }

  const roots: number[] = [];
  for (const ln of selectedItems) {
    let cur = lines[ln - 1]!.parentLine;
    let hasSelectedAncestor = false;
    while (cur !== null) {
      if (selectedItems.has(cur)) {
        hasSelectedAncestor = true;
        break;
      }
      cur = lines[cur - 1]!.parentLine;
    }
    if (!hasSelectedAncestor) {
      roots.push(ln);
    }
  }

  roots.sort((a, b) => a - b);
  return roots;
}

function docLinesToArray(doc: Text): string[] {
  const out: string[] = new Array(doc.lines);
  for (let ln = 1; ln <= doc.lines; ln++) {
    out[ln - 1] = doc.line(ln).text;
  }
  return out;
}

function buildSameLineCountChanges(
  doc: Text,
  nextLines: readonly string[],
): ChangeSpec[] {
  const changes: ChangeSpec[] = [];
  for (let ln = 1; ln <= doc.lines; ln++) {
    const line = doc.line(ln);
    const nextText = nextLines[ln - 1]!;
    if (nextText !== line.text) {
      changes.push({ from: line.from, to: line.to, insert: nextText });
    }
  }
  return changes;
}

function computeLineOffsetInText(
  lines: readonly string[],
  lineNumber: number,
  col: number,
): number {
  let offset = 0;
  for (let i = 0; i < lineNumber - 1; i++) {
    offset += lines[i]!.length + 1;
  }
  const lineLen = lines[lineNumber - 1]?.length ?? 0;
  return offset + Math.max(0, Math.min(col, lineLen));
}

function mapColumnAfterShift(
  origLine: AnalyzedListLine,
  origCol: number,
  indentShiftChars: number,
  digitWidthDelta: number,
): number {
  const oldIndentLen = origLine.indentLen;
  if (origCol < oldIndentLen) {
    return Math.max(0, origCol + indentShiftChars);
  }
  if (origLine.kind === "item" && origLine.orderNumber !== null) {
    const oldDigitsLen = String(origLine.orderNumber).length;
    const oldDigitsEndCol = oldIndentLen + oldDigitsLen;
    if (origCol <= oldDigitsEndCol) {
      const newIndentLen = Math.max(0, oldIndentLen + indentShiftChars);
      const newDigitsLen = Math.max(1, oldDigitsLen + digitWidthDelta);
      return Math.max(
        0,
        Math.min(newIndentLen + newDigitsLen, origCol + indentShiftChars),
      );
    }
    return Math.max(0, origCol + indentShiftChars + digitWidthDelta);
  }
  return Math.max(0, origCol + indentShiftChars);
}

/**
 * `Tab`: adaptive CommonMark list indentation with first-item protection,
 * subtree + continuation linkage, multi-line selection support, and ordered
 * list renumbering.
 */
export const indentListItems: Command = (view: EditorView): boolean => {
  if (view.composing || view.state.readOnly) return false;
  const { state } = view;
  if (state.selection.ranges.length !== 1) return false;

  const sel = state.selection.main;
  const { doc } = state;
  const { startLine, endLine } = getSelectedLineRange(doc, sel.from, sel.to);
  const lines = analyzeListLines(doc);

  let hasItem = false;
  for (let ln = startLine; ln <= endLine; ln++) {
    const info = lines[ln - 1]!;
    if (
      info.inFrontmatter ||
      info.inFencedCode ||
      info.inComment ||
      (info.kind === "plain" && !info.isLeadingAttr)
    ) {
      return false;
    }
    if (info.kind === "item") {
      hasItem = true;
    }
  }
  if (!hasItem) return false;

  const roots = collectSelectedRootItems(lines, startLine, endLine);
  if (roots.length === 0) return false;

  // Map each root to its nearest preceding non-selected sibling.
  const rootSet = new Set(roots);
  const rootPlans: Array<{
    startLine: number;
    rootLine: number;
    endLine: number;
    prevSiblingLine: number;
    deltaCols: number;
  }> = [];

  for (const rootLine of roots) {
    const item = lines[rootLine - 1]!;
    const siblings = getSiblingGroup(lines, rootLine);
    const idx = siblings.indexOf(rootLine);
    let prevSiblingLine: number | null = null;
    for (let i = idx - 1; i >= 0; i--) {
      const cand = siblings[i]!;
      if (!rootSet.has(cand)) {
        prevSiblingLine = cand;
        break;
      }
    }

    if (prevSiblingLine === null) {
      // First item in its level: reject meaningless indent so Tab never turns
      // a top-level item into an indented code block.
      return true;
    }

    const prevSibling = lines[prevSiblingLine - 1]!;
    const deltaCols = prevSibling.contentCol - item.indentCols;
    if (deltaCols <= 0) {
      return true;
    }

    rootPlans.push({
      startLine: item.startLine,
      rootLine,
      endLine: item.endLine,
      prevSiblingLine,
      deltaCols,
    });
  }

  // Record original ordered run seeds & preferred start numbers BEFORE shifting.
  const renumberSeeds = new Set<number>();
  const preferredStarts = new Map<number, number>();
  const newChildRunStarts = new Set<number>();

  for (const plan of rootPlans) {
    const item = lines[plan.rootLine - 1]!;
    if (item.orderNumber !== null && item.orderDelimiter !== null) {
      const origRun = getOrderedRun(lines, plan.rootLine);
      const origStart =
        origRun.length > 0
          ? (lines[origRun[0]! - 1]!.orderNumber ?? 1)
          : item.orderNumber;
      for (const ln of origRun) {
        renumberSeeds.add(ln);
        if (!rootSet.has(ln)) {
          preferredStarts.set(ln, origStart);
        }
      }
      if (
        !parentEndsWithOrderedRun(
          lines,
          plan.prevSiblingLine,
          item.orderDelimiter,
        )
      ) {
        newChildRunStarts.add(plan.rootLine);
      }
    }
  }

  for (const ln of newChildRunStarts) {
    preferredStarts.set(ln, 1);
  }

  const nextLines = docLinesToArray(doc);
  const directShiftByLine = new Map<number, number>();

  for (const plan of rootPlans) {
    for (let ln = plan.startLine; ln <= plan.endLine; ln++) {
      const text = nextLines[ln - 1]!;
      if (text.length === 0) continue;
      nextLines[ln - 1] = shiftLineText(text, plan.deltaCols);
      directShiftByLine.set(
        ln,
        (directShiftByLine.get(ln) ?? 0) + plan.deltaCols,
      );
    }
  }

  const renumbered = renumberOrderedRuns(
    nextLines,
    renumberSeeds,
    preferredStarts,
  );
  const changes = buildSameLineCountChanges(doc, renumbered.lines);
  if (changes.length === 0) return true;

  const mapPos = (pos: number): number => {
    const lineObj = doc.lineAt(pos);
    const ln = lineObj.number;
    const origLine = lines[ln - 1]!;
    const origCol = pos - lineObj.from;
    const oldText = lineObj.text;
    const shiftedIndent =
      (directShiftByLine.get(ln) ?? 0) +
      (renumbered.ancestorWidthShift.get(ln) ?? 0);
    const newText = renumbered.lines[ln - 1]!;
    const newIndentLen = measureIndentColumns(newText).length;
    const indentCharDelta =
      oldText.length === 0 ? 0 : newIndentLen - origLine.indentLen;
    const digitDelta = renumbered.markerDigitDelta.get(ln) ?? 0;
    const newCol =
      shiftedIndent === 0 && digitDelta === 0
        ? origCol
        : mapColumnAfterShift(origLine, origCol, indentCharDelta, digitDelta);
    return computeLineOffsetInText(renumbered.lines, ln, newCol);
  };

  const newAnchor = mapPos(sel.anchor);
  const newHead = mapPos(sel.head);

  view.dispatch({
    changes,
    selection: EditorSelection.single(newAnchor, newHead),
    scrollIntoView: true,
    userEvent: "input.indent",
    annotations: isolateHistory.of("full"),
  });
  return true;
};

/**
 * `Shift+Tab`: outdent list item(s) + subtree/continuation blocks to parent's
 * indent column, with top-level no-op protection and ordered list renumbering.
 */
export const outdentListItems: Command = (view: EditorView): boolean => {
  if (view.composing || view.state.readOnly) return false;
  const { state } = view;
  if (state.selection.ranges.length !== 1) return false;

  const sel = state.selection.main;
  const { doc } = state;
  const { startLine, endLine } = getSelectedLineRange(doc, sel.from, sel.to);
  const lines = analyzeListLines(doc);

  let hasItem = false;
  for (let ln = startLine; ln <= endLine; ln++) {
    const info = lines[ln - 1]!;
    if (
      info.inFrontmatter ||
      info.inFencedCode ||
      info.inComment ||
      (info.kind === "plain" && !info.isLeadingAttr)
    ) {
      return false;
    }
    if (info.kind === "item") {
      hasItem = true;
    }
  }
  if (!hasItem) return false;

  const roots = collectSelectedRootItems(lines, startLine, endLine);
  if (roots.length === 0) return false;

  return performOutdentOnRoots(view, lines, roots, sel.anchor, sel.head, false);
};

function performOutdentOnRoots(
  view: EditorView,
  lines: readonly AnalyzedListLine[],
  roots: readonly number[],
  origAnchor: number,
  origHead: number,
  placeCursorAtContentFrom: boolean,
): boolean {
  const { doc } = view.state;
  const rootSet = new Set(roots);

  const plans: Array<{
    startLine: number;
    rootLine: number;
    endLine: number;
    parentLine: number | null;
    deltaCols: number;
  }> = [];

  for (const rootLine of roots) {
    const item = lines[rootLine - 1]!;
    if (item.indentCols === 0) continue;
    const parent =
      item.parentLine !== null ? lines[item.parentLine - 1]! : null;
    const targetCol = parent ? parent.indentCols : 0;
    const deltaCols = targetCol - item.indentCols;
    if (deltaCols >= 0) continue;
    plans.push({
      startLine: item.startLine,
      rootLine,
      endLine: item.endLine,
      parentLine: item.parentLine,
      deltaCols,
    });
  }

  if (plans.length === 0) {
    // Already at top-level 0 indent: safe no-op, never eats content.
    return true;
  }

  const renumberSeeds = new Set<number>();
  const preferredStarts = new Map<number, number>();

  for (const plan of plans) {
    const item = lines[plan.rootLine - 1]!;
    renumberSeeds.add(plan.rootLine);

    if (item.orderNumber !== null) {
      const origRun = getOrderedRun(lines, plan.rootLine);
      const origStart =
        origRun.length > 0
          ? (lines[origRun[0]! - 1]!.orderNumber ?? 1)
          : item.orderNumber;
      for (const ln of origRun) {
        renumberSeeds.add(ln);
        if (!rootSet.has(ln)) {
          preferredStarts.set(ln, origStart);
        }
      }
    }

    // Also renumber the parent's sibling ordered run (target level) if ordered,
    // and any following siblings that may become children of this outdented item.
    if (plan.parentLine !== null) {
      const parent = lines[plan.parentLine - 1]!;
      if (parent.orderNumber !== null) {
        const parentRun = getOrderedRun(lines, plan.parentLine);
        const parentStart =
          parentRun.length > 0
            ? (lines[parentRun[0]! - 1]!.orderNumber ?? 1)
            : parent.orderNumber;
        for (const ln of parentRun) {
          renumberSeeds.add(ln);
          preferredStarts.set(ln, parentStart);
        }
      }

      // Check following siblings of `plan.rootLine` under `plan.parentLine`:
      // after outdenting `rootLine`, those siblings become nested under `rootLine`.
      const siblings = getSiblingGroup(lines, plan.rootLine);
      const idx = siblings.indexOf(plan.rootLine);
      for (let i = idx + 1; i < siblings.length; i++) {
        const sibLn = siblings[i]!;
        const sib = lines[sibLn - 1]!;
        if (sib.orderNumber !== null) {
          renumberSeeds.add(sibLn);
          if (!preferredStarts.has(sibLn)) {
            preferredStarts.set(sibLn, 1);
          }
        }
      }
    }
  }

  const nextLines = docLinesToArray(doc);
  const directShiftByLine = new Map<number, number>();

  for (const plan of plans) {
    for (let ln = plan.startLine; ln <= plan.endLine; ln++) {
      const text = nextLines[ln - 1]!;
      if (text.length === 0) continue;
      nextLines[ln - 1] = shiftLineText(text, plan.deltaCols);
      directShiftByLine.set(
        ln,
        (directShiftByLine.get(ln) ?? 0) + plan.deltaCols,
      );
    }
  }

  const renumbered = renumberOrderedRuns(
    nextLines,
    renumberSeeds,
    preferredStarts,
  );
  const changes = buildSameLineCountChanges(doc, renumbered.lines);
  if (changes.length === 0) return true;

  let newAnchor: number;
  let newHead: number;

  if (placeCursorAtContentFrom && plans.length === 1) {
    const targetLn = plans[0]!.rootLine;
    const afterAnalyzed = analyzeListLines(Text.of(renumbered.lines));
    const afterItem = afterAnalyzed[targetLn - 1]!;
    const pos =
      afterItem.kind === "item"
        ? afterItem.contentFrom
        : computeLineOffsetInText(
            renumbered.lines,
            targetLn,
            renumbered.lines[targetLn - 1]!.length,
          );
    newAnchor = pos;
    newHead = pos;
  } else {
    const mapPos = (pos: number): number => {
      const lineObj = doc.lineAt(pos);
      const ln = lineObj.number;
      const origLine = lines[ln - 1]!;
      const origCol = pos - lineObj.from;
      const oldText = lineObj.text;
      const shiftedIndent =
        (directShiftByLine.get(ln) ?? 0) +
        (renumbered.ancestorWidthShift.get(ln) ?? 0);
      const newText = renumbered.lines[ln - 1]!;
      const newIndentLen = measureIndentColumns(newText).length;
      const indentCharDelta =
        oldText.length === 0 ? 0 : newIndentLen - origLine.indentLen;
      const digitDelta = renumbered.markerDigitDelta.get(ln) ?? 0;
      const newCol =
        shiftedIndent === 0 && digitDelta === 0
          ? origCol
          : mapColumnAfterShift(origLine, origCol, indentCharDelta, digitDelta);
      return computeLineOffsetInText(renumbered.lines, ln, newCol);
    };
    newAnchor = mapPos(origAnchor);
    newHead = mapPos(origHead);
  }

  view.dispatch({
    changes,
    selection: EditorSelection.single(newAnchor, newHead),
    scrollIntoView: true,
    userEvent: placeCursorAtContentFrom ? "delete.backward" : "input.dedent",
    annotations: isolateHistory.of("full"),
  });
  return true;
}

/**
 * `Enter`:
 * - Non-empty list item: continues with same marker & indent (task items always
 *   continue unchecked `- [ ] `, ordered items increment and renumber siblings).
 * - Empty list item: two-stage Notion exit — if `indent > 0`, outdents one level
 *   keeping the marker; if `indent === 0`, clears the marker to a plain paragraph.
 */
export const enterListItem: Command = (view: EditorView): boolean => {
  if (view.composing || view.state.readOnly) return false;
  if (completionStatus(view.state) === "active") return false;

  const { state } = view;
  if (state.selection.ranges.length !== 1) return false;
  const sel = state.selection.main;
  const { doc } = state;

  const startLineObj = doc.lineAt(sel.from);
  const endLineObj = doc.lineAt(sel.to);
  if (startLineObj.number !== endLineObj.number) return false;

  const lines = analyzeListLines(doc);
  const info = lines[startLineObj.number - 1]!;
  if (
    info.inFrontmatter ||
    info.inFencedCode ||
    info.inComment ||
    info.kind !== "item"
  ) {
    return false;
  }

  // Only take over when cursor is at or after the item's content start.
  if (sel.from < info.contentFrom) {
    return false;
  }

  // Empty item: two-stage Notion outdent / exit
  if (info.isEmpty && sel.empty) {
    if (info.indentCols > 0) {
      // Stage 1: outdent one level while preserving a clean list marker
      const parent =
        info.parentLine !== null ? lines[info.parentLine - 1]! : null;
      const targetCol = parent ? parent.indentCols : 0;
      const deltaCols = targetCol - info.indentCols;

      const renumberSeeds = new Set<number>();
      const preferredStarts = new Map<number, number>();
      if (info.orderNumber !== null) {
        const origRun = getOrderedRun(lines, info.lineNumber);
        const origStart =
          origRun.length > 0
            ? (lines[origRun[0]! - 1]!.orderNumber ?? 1)
            : info.orderNumber;
        for (const ln of origRun) {
          renumberSeeds.add(ln);
          if (ln !== info.lineNumber) {
            preferredStarts.set(ln, origStart);
          }
        }
      }
      if (info.parentLine !== null) {
        const parentInfo = lines[info.parentLine - 1]!;
        if (parentInfo.orderNumber !== null) {
          const parentRun = getOrderedRun(lines, info.parentLine);
          const parentStart =
            parentRun.length > 0
              ? (lines[parentRun[0]! - 1]!.orderNumber ?? 1)
              : parentInfo.orderNumber;
          for (const ln of parentRun) {
            renumberSeeds.add(ln);
            preferredStarts.set(ln, parentStart);
          }
        }
      }
      renumberSeeds.add(info.lineNumber);

      const nextLines = docLinesToArray(doc);
      const indentStr = " ".repeat(targetCol);
      if (info.listType === "task") {
        const prefixMarker =
          info.orderNumber !== null
            ? `${info.orderNumber}${info.orderDelimiter ?? "."}`
            : (info.bullet ?? "-");
        nextLines[info.lineNumber - 1] = `${indentStr}${prefixMarker} [ ] `;
      } else if (info.orderNumber !== null) {
        nextLines[info.lineNumber - 1] =
          `${indentStr}${info.orderNumber}${info.orderDelimiter ?? "."} `;
      } else {
        nextLines[info.lineNumber - 1] = `${indentStr}${info.bullet ?? "-"} `;
      }

      for (let ln = info.startLine; ln < info.lineNumber; ln++) {
        const t = nextLines[ln - 1]!;
        if (t.length === 0) continue;
        nextLines[ln - 1] = shiftLineText(t, deltaCols);
      }
      for (let ln = info.lineNumber + 1; ln <= info.endLine; ln++) {
        const t = nextLines[ln - 1]!;
        if (t.length === 0) continue;
        nextLines[ln - 1] = shiftLineText(t, deltaCols);
      }

      const renumbered = renumberOrderedRuns(
        nextLines,
        renumberSeeds,
        preferredStarts,
      );
      const changes = buildSameLineCountChanges(doc, renumbered.lines);
      const cursorPos = computeLineOffsetInText(
        renumbered.lines,
        info.lineNumber,
        renumbered.lines[info.lineNumber - 1]!.length,
      );

      view.dispatch({
        changes,
        selection: EditorSelection.cursor(cursorPos),
        scrollIntoView: true,
        userEvent: "input.dedent",
        annotations: isolateHistory.of("full"),
      });
      return true;
    }

    // Stage 2: top-level empty item -> clear marker to empty normal paragraph
    const renumberSeeds = new Set<number>();
    const preferredStarts = new Map<number, number>();
    if (info.orderNumber !== null) {
      const origRun = getOrderedRun(lines, info.lineNumber);
      const origStart =
        origRun.length > 0
          ? (lines[origRun[0]! - 1]!.orderNumber ?? 1)
          : info.orderNumber;
      for (const ln of origRun) {
        if (ln !== info.lineNumber) {
          renumberSeeds.add(ln);
          preferredStarts.set(ln, origStart);
        }
      }
    }

    const nextLines = docLinesToArray(doc);
    nextLines[info.lineNumber - 1] = "";
    const renumbered = renumberOrderedRuns(
      nextLines,
      renumberSeeds,
      preferredStarts,
    );
    const changes = buildSameLineCountChanges(doc, renumbered.lines);
    const cursorPos = computeLineOffsetInText(
      renumbered.lines,
      info.lineNumber,
      0,
    );

    view.dispatch({
      changes,
      selection: EditorSelection.cursor(cursorPos),
      scrollIntoView: true,
      userEvent: "delete.backward",
      annotations: isolateHistory.of("full"),
    });
    return true;
  }

  // Non-empty list item: split at selection and continue with matching marker
  const indentPrefix = startLineObj.text.slice(0, info.indentLen);
  let nextMarkerPrefix: string;
  if (info.listType === "task") {
    if (info.orderNumber !== null) {
      nextMarkerPrefix = `${indentPrefix}${info.orderNumber + 1}${info.orderDelimiter ?? "."} [ ] `;
    } else {
      nextMarkerPrefix = `${indentPrefix}${info.bullet ?? "-"} [ ] `;
    }
  } else if (info.orderNumber !== null) {
    nextMarkerPrefix = `${indentPrefix}${info.orderNumber + 1}${info.orderDelimiter ?? "."} `;
  } else {
    nextMarkerPrefix = `${indentPrefix}${info.bullet ?? "-"} `;
  }

  const beforeText = doc.sliceString(startLineObj.from, sel.from);
  const afterText = doc.sliceString(sel.to, startLineObj.to);

  if (info.orderNumber === null) {
    // Unordered or unordered task: simple single-change insert
    const insert = `\n${nextMarkerPrefix}`;
    const cursorPos = sel.from + insert.length;
    view.dispatch({
      changes: { from: sel.from, to: sel.to, insert },
      selection: EditorSelection.cursor(cursorPos),
      scrollIntoView: true,
      userEvent: "input",
      annotations: isolateHistory.of("full"),
    });
    return true;
  }

  // Ordered list item: insert new line and renumber subsequent siblings in one atomic tx
  const origRun = getOrderedRun(lines, info.lineNumber);
  const origStart =
    origRun.length > 0
      ? (lines[origRun[0]! - 1]!.orderNumber ?? 1)
      : info.orderNumber;

  const rawLines = docLinesToArray(doc);
  rawLines.splice(
    info.lineNumber - 1,
    1,
    beforeText,
    nextMarkerPrefix + afterText,
  );

  const newItemLine = info.lineNumber + 1;
  const renumberSeeds = new Set<number>([info.lineNumber, newItemLine]);
  const preferredStarts = new Map<number, number>([
    [info.lineNumber, origStart],
    [newItemLine, origStart],
  ]);
  for (const ln of origRun) {
    const shifted = ln > info.lineNumber ? ln + 1 : ln;
    renumberSeeds.add(shifted);
    preferredStarts.set(shifted, origStart);
  }

  const renumbered = renumberOrderedRuns(
    rawLines,
    renumberSeeds,
    preferredStarts,
  );

  const updatedCurrentLine = renumbered.lines[info.lineNumber - 1]!;
  const updatedNewLine = renumbered.lines[newItemLine - 1]!;
  const actualNewPrefixLen = Math.max(
    0,
    updatedNewLine.length - afterText.length,
  );

  const changes: ChangeSpec[] = [];
  for (let origLn = 1; origLn < info.lineNumber; origLn++) {
    const oldLine = doc.line(origLn);
    const updatedText = renumbered.lines[origLn - 1]!;
    if (updatedText !== oldLine.text) {
      changes.push({ from: oldLine.from, to: oldLine.to, insert: updatedText });
    }
  }
  if (updatedCurrentLine === beforeText) {
    changes.push({
      from: sel.from,
      to: sel.to,
      insert: `\n${updatedNewLine.slice(0, actualNewPrefixLen)}`,
    });
  } else {
    changes.push({
      from: startLineObj.from,
      to: startLineObj.to,
      insert: `${updatedCurrentLine}\n${updatedNewLine}`,
    });
  }
  for (let origLn = info.lineNumber + 1; origLn <= doc.lines; origLn++) {
    const oldLine = doc.line(origLn);
    const updatedText = renumbered.lines[origLn]!;
    if (updatedText !== oldLine.text) {
      changes.push({ from: oldLine.from, to: oldLine.to, insert: updatedText });
    }
  }

  const cursorPos = computeLineOffsetInText(
    renumbered.lines,
    newItemLine,
    actualNewPrefixLen,
  );

  view.dispatch({
    changes,
    selection: EditorSelection.cursor(cursorPos),
    scrollIntoView: true,
    userEvent: "input",
    annotations: isolateHistory.of("full"),
  });
  return true;
};

/**
 * `Shift+Enter`: inserts a newline aligned to `item.contentCol` spaces (no bullet)
 * inside a list item or continuation line. On a whitespace-only aligned continuation
 * line, strips trailing spaces on the current line to form a clean loose list block.
 */
export const shiftEnterListItem: Command = (view: EditorView): boolean => {
  if (view.composing || view.state.readOnly) return false;
  const { state } = view;
  if (state.selection.ranges.length !== 1) return false;

  const sel = state.selection.main;
  const { doc } = state;
  const startLineObj = doc.lineAt(sel.from);
  const endLineObj = doc.lineAt(sel.to);
  if (startLineObj.number !== endLineObj.number) return false;

  const lines = analyzeListLines(doc);
  const info = lines[startLineObj.number - 1]!;
  if (info.inFrontmatter || info.inFencedCode || info.inComment) return false;

  if (info.kind === "item") {
    const indent = " ".repeat(info.contentCol);
    const insert = `\n${indent}`;
    view.dispatch({
      changes: { from: sel.from, to: sel.to, insert },
      selection: EditorSelection.cursor(sel.from + insert.length),
      scrollIntoView: true,
      userEvent: "input",
      annotations: isolateHistory.of("full"),
    });
    return true;
  }

  if (info.kind === "continuation" && info.baseIndent > 0) {
    const indent = " ".repeat(info.baseIndent);
    const insert = `\n${indent}`;
    view.dispatch({
      changes: { from: sel.from, to: sel.to, insert },
      selection: EditorSelection.cursor(sel.from + insert.length),
      scrollIntoView: true,
      userEvent: "input",
      annotations: isolateHistory.of("full"),
    });
    return true;
  }

  // Whitespace-only aligned continuation line (e.g. right after first Shift+Enter):
  // clean trailing spaces on current line to produce a clean empty line + aligned indent.
  if (
    info.kind === "blank" &&
    info.enclosingDepth > 0 &&
    info.baseIndent > 0 &&
    info.indentCols >= info.baseIndent
  ) {
    const indent = " ".repeat(info.baseIndent);
    const insert = `\n${indent}`;
    view.dispatch({
      changes: { from: startLineObj.from, to: startLineObj.to, insert },
      selection: EditorSelection.cursor(startLineObj.from + insert.length),
      scrollIntoView: true,
      userEvent: "input",
      annotations: isolateHistory.of("full"),
    });
    return true;
  }

  return false;
};

/**
 * `Backspace` when collapsed cursor sits exactly at `contentFrom`:
 * 1. Task list (`- [ ] `) downgrades to plain list (`- `).
 * 2. Nested unordered/ordered item (`indent > 0`) outdents one level (with subtree & renumbering).
 * 3. Top-level item (`indent === 0`) cleanly removes the full marker to become a plain paragraph.
 */
export const backspaceListItem: Command = (view: EditorView): boolean => {
  if (view.composing || view.state.readOnly) return false;
  const { state } = view;
  if (state.selection.ranges.length !== 1) return false;

  const sel = state.selection.main;
  if (!sel.empty) return false;

  const { doc } = state;
  const lineObj = doc.lineAt(sel.head);
  const lines = analyzeListLines(doc);
  const info = lines[lineObj.number - 1]!;

  if (
    info.inFrontmatter ||
    info.inFencedCode ||
    info.inComment ||
    info.kind !== "item"
  ) {
    return false;
  }
  if (sel.head !== info.contentFrom) {
    return false;
  }

  // 1. Task item -> downgrade to normal list item by removing `[ ] ` / `[x] `
  if (info.listType === "task") {
    view.dispatch({
      changes: { from: info.taskFrom, to: info.contentFrom, insert: "" },
      selection: EditorSelection.cursor(info.taskFrom),
      scrollIntoView: true,
      userEvent: "delete.backward",
      annotations: isolateHistory.of("full"),
    });
    return true;
  }

  // 2. Nested item -> outdent one level (keeping subtree aligned & renumbering ordered lists)
  if (info.indentCols > 0) {
    return performOutdentOnRoots(
      view,
      lines,
      [info.lineNumber],
      sel.head,
      sel.head,
      true,
    );
  }

  // 3. Top-level item -> cleanly remove entire marker to turn into plain paragraph
  const remainingText = doc.sliceString(info.contentFrom, lineObj.to);

  if (info.orderNumber !== null) {
    const origRun = getOrderedRun(lines, info.lineNumber);
    const idxInRun = origRun.indexOf(info.lineNumber);
    const shouldRenumberFollowing =
      remainingText.trim().length === 0 || idxInRun === 0;

    if (shouldRenumberFollowing && origRun.length > 1) {
      const origStart = lines[origRun[0]! - 1]!.orderNumber ?? 1;
      const renumberSeeds = new Set<number>();
      const preferredStarts = new Map<number, number>();
      for (const ln of origRun) {
        if (ln !== info.lineNumber) {
          renumberSeeds.add(ln);
          preferredStarts.set(ln, origStart);
        }
      }

      const nextLines = docLinesToArray(doc);
      nextLines[info.lineNumber - 1] = remainingText;
      const renumbered = renumberOrderedRuns(
        nextLines,
        renumberSeeds,
        preferredStarts,
      );
      const changes = buildSameLineCountChanges(doc, renumbered.lines);
      const cursorPos = computeLineOffsetInText(
        renumbered.lines,
        info.lineNumber,
        0,
      );

      view.dispatch({
        changes,
        selection: EditorSelection.cursor(cursorPos),
        scrollIntoView: true,
        userEvent: "delete.backward",
        annotations: isolateHistory.of("full"),
      });
      return true;
    }
  }

  view.dispatch({
    changes: { from: lineObj.from, to: info.contentFrom, insert: "" },
    selection: EditorSelection.cursor(lineObj.from),
    scrollIntoView: true,
    userEvent: "delete.backward",
    annotations: isolateHistory.of("full"),
  });
  return true;
};

function moveListItem(view: EditorView, direction: -1 | 1): boolean {
  if (view.composing || view.state.readOnly) return false;
  const { state } = view;
  if (state.selection.ranges.length !== 1) return false;

  const sel = state.selection.main;
  const { doc } = state;
  const startLineObj = doc.lineAt(sel.from);
  const endLineObj = doc.lineAt(sel.to);
  if (startLineObj.number !== endLineObj.number) return false;

  const lines = analyzeListLines(doc);
  const info = lines[startLineObj.number - 1]!;
  if (
    info.inFrontmatter ||
    info.inFencedCode ||
    info.inComment ||
    info.kind !== "item"
  ) {
    return false;
  }

  const siblings = getSiblingGroup(lines, info.lineNumber);
  const idx = siblings.indexOf(info.lineNumber);
  if (idx < 0) return false;

  const targetIdx = idx + direction;
  if (targetIdx < 0 || targetIdx >= siblings.length) {
    // At boundary of sibling list: consume key safely so default moveLine doesn't
    // detach the item header from its nested subtree.
    return true;
  }

  const firstItemLine =
    direction === -1 ? siblings[targetIdx]! : info.lineNumber;
  const secondItemLine =
    direction === -1 ? info.lineNumber : siblings[targetIdx]!;

  const firstItem = lines[firstItemLine - 1]!;
  const secondItem = lines[secondItemLine - 1]!;

  const blockAStart = firstItem.startLine;
  const blockAEnd = firstItem.endLine;
  const blockBStart = secondItem.startLine;
  const blockBEnd = secondItem.endLine;
  const firstAttrCount = firstItem.lineNumber - firstItem.startLine;
  const secondAttrCount = secondItem.lineNumber - secondItem.startLine;

  // Record original ordered run start numbers before swapping
  const preferredStarts = new Map<number, number>();
  const origRun =
    info.orderNumber !== null ? getOrderedRun(lines, info.lineNumber) : [];
  const origTargetRun =
    lines[siblings[targetIdx]! - 1]!.orderNumber !== null
      ? getOrderedRun(lines, siblings[targetIdx]!)
      : [];
  const origRunStart =
    origRun.length > 0 ? (lines[origRun[0]! - 1]!.orderNumber ?? 1) : null;
  const origTargetRunStart =
    origTargetRun.length > 0
      ? (lines[origTargetRun[0]! - 1]!.orderNumber ?? 1)
      : null;

  const rawLines = docLinesToArray(doc);
  const blockA = rawLines.slice(blockAStart - 1, blockAEnd);
  const sep = rawLines.slice(blockAEnd, blockBStart - 1);
  const blockB = rawLines.slice(blockBStart - 1, blockBEnd);

  const swapped = [...blockB, ...sep, ...blockA];
  rawLines.splice(blockAStart - 1, blockBEnd - blockAStart + 1, ...swapped);

  const newFirstLine = blockAStart + secondAttrCount;
  const newSecondLine =
    blockAStart + blockB.length + sep.length + firstAttrCount;
  const movedItemNewLine = direction === -1 ? newFirstLine : newSecondLine;

  const renumberSeeds = new Set<number>([newFirstLine, newSecondLine]);
  if (origRunStart !== null) {
    preferredStarts.set(newFirstLine, origRunStart);
    preferredStarts.set(newSecondLine, origRunStart);
  } else if (origTargetRunStart !== null) {
    preferredStarts.set(newFirstLine, origTargetRunStart);
    preferredStarts.set(newSecondLine, origTargetRunStart);
  }

  const renumbered = renumberOrderedRuns(
    rawLines,
    renumberSeeds,
    preferredStarts,
  );

  // Replace minimal changed line span in one atomic transaction
  let firstDiff = 1;
  while (
    firstDiff <= doc.lines &&
    renumbered.lines[firstDiff - 1] === doc.line(firstDiff).text
  ) {
    firstDiff += 1;
  }
  if (firstDiff > doc.lines) return true;

  let lastDiff = doc.lines;
  while (
    lastDiff >= firstDiff &&
    renumbered.lines[lastDiff - 1] === doc.line(lastDiff).text
  ) {
    lastDiff -= 1;
  }

  const changeFrom = doc.line(firstDiff).from;
  const changeTo = doc.line(lastDiff).to;
  const insertText = renumbered.lines.slice(firstDiff - 1, lastDiff).join("\n");

  const movedDigitDelta =
    renumbered.markerDigitDelta.get(movedItemNewLine) ?? 0;
  const origAnchorCol = sel.anchor - startLineObj.from;
  const origHeadCol = sel.head - startLineObj.from;
  const newAnchorCol = mapColumnAfterShift(
    info,
    origAnchorCol,
    0,
    movedDigitDelta,
  );
  const newHeadCol = mapColumnAfterShift(info, origHeadCol, 0, movedDigitDelta);

  const newAnchor = computeLineOffsetInText(
    renumbered.lines,
    movedItemNewLine,
    newAnchorCol,
  );
  const newHead = computeLineOffsetInText(
    renumbered.lines,
    movedItemNewLine,
    newHeadCol,
  );

  view.dispatch({
    changes: { from: changeFrom, to: changeTo, insert: insertText },
    selection: EditorSelection.single(newAnchor, newHead),
    scrollIntoView: true,
    userEvent: "move.line",
    annotations: isolateHistory.of("full"),
  });
  return true;
}

/** `Alt+ArrowUp`: swaps current list item (+ subtree/continuations) with previous sibling. */
export const moveListItemUp: Command = (view: EditorView): boolean =>
  moveListItem(view, -1);

/** `Alt+ArrowDown`: swaps current list item (+ subtree/continuations) with next sibling. */
export const moveListItemDown: Command = (view: EditorView): boolean =>
  moveListItem(view, 1);

/**
 * Notion-style adaptive CommonMark list editing extension for CM6.
 * Mounts at `Prec.high` to cleanly supersede `indentWithTab`, `markdownKeymap`,
 * and default line movement on list lines while returning `false` everywhere else.
 */
export function listEditing(): Extension {
  return Prec.high(
    keymap.of([
      { key: "Tab", run: indentListItems },
      { key: "Shift-Tab", run: outdentListItems },
      { key: "Enter", run: enterListItem },
      { key: "Shift-Enter", run: shiftEnterListItem },
      { key: "Backspace", run: backspaceListItem },
      { key: "Alt-ArrowUp", run: moveListItemUp },
      { key: "Alt-ArrowDown", run: moveListItemDown },
    ]),
  );
}
