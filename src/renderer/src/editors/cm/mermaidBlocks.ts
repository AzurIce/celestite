import type { Text } from "@codemirror/state";
import {
  analyzeListContext,
  measureIndentColumns,
  stripIndentColumns,
} from "./listLayout";

export interface MermaidBlockRange {
  /** Start offset of the opening fence line */
  from: number;
  /** End offset of the closing fence line */
  to: number;
  /** 1-based line number of the opening fence */
  startLine: number;
  /** 1-based line number of the closing fence */
  endLine: number;
  /** Enclosing list nesting depth (`0` for top-level, `1` inside depth-0 list item, etc.) */
  listDepth: number;
  /** Offset where the diagram body starts (first char of line after opening fence, or openFenceTo if adjacent) */
  contentFrom: number;
  /** Offset where the diagram body ends */
  contentTo: number;
  /** Raw Mermaid source inside the fenced block */
  source: string;
  /** Opening fence line offsets */
  openFenceFrom: number;
  openFenceTo: number;
  /** Closing fence line offsets */
  closeFenceFrom: number;
  closeFenceTo: number;
}

const FENCE_OPEN_TOKEN_RE = /^(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE_TOKEN_RE = /^(`{3,}|~{3,})[ \t]*$/;

export function isMermaidInfoString(info: string): boolean {
  const trimmed = info.trim();
  if (!trimmed) return false;
  const lang = trimmed.split(/[\s{]/, 1)[0]?.toLowerCase() ?? "";
  return lang === "mermaid";
}

function isClosingFence(
  lineText: string,
  fenceChar: string,
  minLength: number,
  maxIndentCols: number,
): boolean {
  const { cols, length } = measureIndentColumns(lineText);
  if (cols > maxIndentCols) return false;
  const match = FENCE_CLOSE_TOKEN_RE.exec(lineText.slice(length));
  if (!match) return false;
  const seq = match[1]!;
  return seq[0] === fenceChar && seq.length >= minLength;
}

/**
 * Scans a CodeMirror `Text` document for closed CommonMark fenced code blocks
 * whose language info string is `mermaid` (case-insensitive), including blocks
 * nested inside 1st/2nd/3rd+ level lists.
 *
 * Properly tracks outer fences of any length (e.g. ````markdown) so nested
 * ```mermaid examples inside a larger code block are ignored.
 */
export function findMermaidBlocks(doc: Text): MermaidBlockRange[] {
  const blocks: MermaidBlockRange[] = [];
  const listCtx = analyzeListContext(doc);

  let openFence: {
    char: string;
    length: number;
    indentCols: number;
    baseIndent: number;
    listDepth: number;
    isMermaid: boolean;
    startLine: number;
    from: number;
    openFenceTo: number;
  } | null = null;

  for (let ln = 1; ln <= doc.lines; ln++) {
    const line = doc.line(ln);
    const text = line.text;

    if (!openFence) {
      const info = listCtx[ln - 1]!;
      const { cols: indentCols, length: indentLen } =
        measureIndentColumns(text);
      const baseIndent = info.baseIndent;
      // Reject indented code blocks relative to enclosing list container
      if (indentCols - baseIndent > 3) continue;

      const match = FENCE_OPEN_TOKEN_RE.exec(text.slice(indentLen));
      if (!match) continue;
      const seq = match[1]!;
      const fenceInfo = match[2]!;
      const char = seq[0]!;
      // Per CommonMark, backtick fence info strings cannot contain backticks
      if (char === "`" && fenceInfo.includes("`")) continue;

      openFence = {
        char,
        length: seq.length,
        indentCols,
        baseIndent,
        listDepth: info.enclosingDepth,
        isMermaid: isMermaidInfoString(fenceInfo),
        startLine: ln,
        from: line.from,
        openFenceTo: line.to,
      };
      continue;
    }

    const maxCloseIndent =
      openFence.baseIndent === 0
        ? 3
        : Math.max(openFence.baseIndent, openFence.indentCols) + 3;

    if (
      isClosingFence(text, openFence.char, openFence.length, maxCloseIndent)
    ) {
      if (openFence.isMermaid) {
        const bodyLines: string[] = [];
        for (let bodyLn = openFence.startLine + 1; bodyLn < ln; bodyLn++) {
          bodyLines.push(
            stripIndentColumns(doc.line(bodyLn).text, openFence.indentCols),
          );
        }

        const hasBodyLines = ln > openFence.startLine + 1;
        const contentFrom = hasBodyLines
          ? doc.line(openFence.startLine + 1).from
          : openFence.openFenceTo;
        const contentTo = hasBodyLines
          ? doc.line(ln - 1).to
          : openFence.openFenceTo;

        blocks.push({
          from: openFence.from,
          to: line.to,
          startLine: openFence.startLine,
          endLine: ln,
          listDepth: openFence.listDepth,
          contentFrom,
          contentTo,
          source: bodyLines.join("\n"),
          openFenceFrom: openFence.from,
          openFenceTo: openFence.openFenceTo,
          closeFenceFrom: line.from,
          closeFenceTo: line.to,
        });
      }
      openFence = null;
    }
  }

  return blocks;
}

/**
 * Computes a fast set of line numbers belonging to closed Mermaid blocks.
 * Used by `markdownPreview.ts` so standard code-block line classes yield to
 * the Mermaid card styling.
 */
export function getMermaidBlockStartOffsets(doc: Text): Set<number> {
  const blocks = findMermaidBlocks(doc);
  const starts = new Set<number>();
  for (const b of blocks) {
    starts.add(b.from);
  }
  return starts;
}
