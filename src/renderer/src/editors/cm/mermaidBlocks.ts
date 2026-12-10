import type { Text } from "@codemirror/state";

export interface MermaidBlockRange {
  /** Start offset of the opening fence line */
  from: number;
  /** End offset of the closing fence line */
  to: number;
  /** 1-based line number of the opening fence */
  startLine: number;
  /** 1-based line number of the closing fence */
  endLine: number;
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

const OPEN_FENCE_RE = /^( {0,3})(`{3,}|~{3,})(.*)$/;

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
): boolean {
  const match = /^( {0,3})(`{3,}|~{3,})[ \t]*$/.exec(lineText);
  if (!match) return false;
  const seq = match[2];
  return seq[0] === fenceChar && seq.length >= minLength;
}

function stripIndent(line: string, maxSpaces: number): string {
  if (maxSpaces <= 0) return line;
  let i = 0;
  while (i < maxSpaces && i < line.length && line[i] === " ") {
    i += 1;
  }
  return i > 0 ? line.slice(i) : line;
}

/**
 * Scans a CodeMirror `Text` document for closed CommonMark fenced code blocks
 * whose language info string is `mermaid` (case-insensitive).
 *
 * Properly tracks outer fences of any length (e.g. ````markdown) so nested
 * ```mermaid examples inside a larger code block are ignored.
 */
export function findMermaidBlocks(doc: Text): MermaidBlockRange[] {
  const blocks: MermaidBlockRange[] = [];

  let openFence: {
    char: string;
    length: number;
    indent: number;
    isMermaid: boolean;
    startLine: number;
    from: number;
    openFenceTo: number;
  } | null = null;

  for (let ln = 1; ln <= doc.lines; ln++) {
    const line = doc.line(ln);
    const text = line.text;

    if (!openFence) {
      const match = OPEN_FENCE_RE.exec(text);
      if (!match) continue;
      const indent = match[1].length;
      const seq = match[2];
      const info = match[3];
      const char = seq[0];
      // Per CommonMark, backtick fence info strings cannot contain backticks
      if (char === "`" && info.includes("`")) continue;

      openFence = {
        char,
        length: seq.length,
        indent,
        isMermaid: isMermaidInfoString(info),
        startLine: ln,
        from: line.from,
        openFenceTo: line.to,
      };
      continue;
    }

    if (isClosingFence(text, openFence.char, openFence.length)) {
      if (openFence.isMermaid) {
        const bodyLines: string[] = [];
        for (let bodyLn = openFence.startLine + 1; bodyLn < ln; bodyLn++) {
          bodyLines.push(stripIndent(doc.line(bodyLn).text, openFence.indent));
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
