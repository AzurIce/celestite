import katex from "katex";

export type MarkdownTableAlign = "left" | "center" | "right" | null;

export interface MarkdownListItem {
  text: string;
  checked?: boolean;
  children?: MarkdownBlock[];
  /** 0-based inclusive source line start */
  startLine?: number;
  /** 0-based inclusive source line end */
  endLine?: number;
}

export type MarkdownBlock =
  | {
      kind: "code";
      lang: string;
      text: string;
      startLine?: number;
      endLine?: number;
    }
  | { kind: "math"; tex: string; startLine?: number; endLine?: number }
  | {
      kind: "heading";
      level: number;
      text: string;
      startLine?: number;
      endLine?: number;
    }
  | {
      kind: "list";
      ordered: boolean;
      start: number;
      items: MarkdownListItem[];
      startLine?: number;
      endLine?: number;
    }
  | {
      kind: "blockquote";
      lines: string[];
      blocks: MarkdownBlock[];
      startLine?: number;
      endLine?: number;
    }
  | {
      kind: "table";
      headers: string[];
      alignments: MarkdownTableAlign[];
      rows: string[][];
      startLine?: number;
      endLine?: number;
    }
  | { kind: "hr"; startLine?: number; endLine?: number }
  | { kind: "paragraph"; text: string; startLine?: number; endLine?: number };

export type MarkdownInlineToken =
  | { kind: "text"; text: string }
  | { kind: "code"; text: string }
  | { kind: "math"; tex: string; display: boolean }
  | {
      kind: "link";
      label: MarkdownInlineToken[];
      rawLabel: string;
      href: string;
    }
  | { kind: "wikilink"; target: string; label: string }
  | { kind: "strong"; children: MarkdownInlineToken[] }
  | { kind: "em"; children: MarkdownInlineToken[] }
  | { kind: "del"; children: MarkdownInlineToken[] };

export interface RenderedLatexResult {
  html: string;
  hasError: boolean;
}

const TABLE_SEP_CELL_RE = /^:?-{3,}:?$/;
const HR_RE = /^(?:\s*[-*_]\s*){3,}$/;
const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})([^\n]*)$/;
const HEADING_RE = /^ {0,3}(#{1,6})\s+(.+?)\s*#*\s*$/;
const BLOCKQUOTE_RE = /^ {0,3}>\s?/;
const UNORDERED_ITEM_RE = /^( *)([-*+])\s+(.*)$/;
const ORDERED_ITEM_RE = /^( *)(\d+)([.)])\s+(.*)$/;
const TASK_PREFIX_RE = /^\[([ xX])\]\s+(.*)$/;
const ESCAPABLE_PUNCT_RE = /^[\\`*_{}[\]()#+\-.!~$|<>]/;
const SHELL_VAR_PATH_RE = /^[A-Z_][A-Z0-9_]*(?:[/:\-.].*)?$/;
const CURRENCY_LIKE_BODY_RE =
  /^\d[\d,.]*(?:\s*(?:[-–—~,/]|[a-zA-Z]{0,4})\s*)*$/;

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function isWhitespace(ch: string | undefined): boolean {
  return ch === " " || ch === "\t" || ch === "\n" || ch === "\r";
}

function isAsciiWordChar(ch: string | undefined): boolean {
  if (!ch) return false;
  const code = ch.charCodeAt(0);
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95
  );
}

function isAsciiDigit(ch: string | undefined): boolean {
  if (!ch) return false;
  const code = ch.charCodeAt(0);
  return code >= 48 && code <= 57;
}

function isAsciiUpperOrUnderscore(ch: string | undefined): boolean {
  if (!ch) return false;
  const code = ch.charCodeAt(0);
  return (code >= 65 && code <= 90) || code === 95;
}

function countIndent(line: string): number {
  let width = 0;
  for (let i = 0; i < line.length; i += 1) {
    if (line[i] === " ") width += 1;
    else if (line[i] === "\t") width += 2;
    else break;
  }
  return width;
}

function stripIndent(line: string, spaces: number): string {
  let remaining = spaces;
  let i = 0;
  while (i < line.length && remaining > 0) {
    if (line[i] === " ") {
      remaining -= 1;
      i += 1;
    } else if (line[i] === "\t") {
      remaining = Math.max(0, remaining - 2);
      i += 1;
    } else {
      break;
    }
  }
  return line.slice(i);
}

/**
 * Splits a GFM table row into cells while preserving `|` inside inline code
 * spans (`` `a|b` ``) and LaTeX math spans (`$|x|$`, `$\|v\|$`).
 */
function splitTableRow(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith("|")) trimmed = trimmed.slice(1);
  if (trimmed.endsWith("|") && !trimmed.endsWith("\\|")) {
    trimmed = trimmed.slice(0, -1);
  }

  const cells: string[] = [];
  let current = "";
  let i = 0;
  const len = trimmed.length;

  while (i < len) {
    const ch = trimmed[i]!;

    if (ch === "\\" && i + 1 < len) {
      const next = trimmed[i + 1]!;
      if (next === "|") {
        current += "|";
      } else {
        current += ch + next;
      }
      i += 2;
      continue;
    }

    if (ch === "`") {
      let tickLen = 1;
      while (i + tickLen < len && trimmed[i + tickLen] === "`") tickLen += 1;
      const closeIdx = findClosingBackticks(trimmed, i + tickLen, tickLen);
      if (closeIdx !== -1) {
        current += trimmed.slice(i, closeIdx + tickLen);
        i = closeIdx + tickLen;
        continue;
      }
    }

    if (ch === "$") {
      if (trimmed[i + 1] === "$") {
        const closeIdx = findUnescapedDelim(trimmed, i + 2, "$$");
        if (closeIdx !== -1) {
          current += trimmed.slice(i, closeIdx + 2);
          i = closeIdx + 2;
          continue;
        }
      } else {
        const inlineMath = matchInlineDollarMath(trimmed, i);
        if (inlineMath) {
          current += trimmed.slice(i, inlineMath.end);
          i = inlineMath.end;
          continue;
        }
      }
    }

    if (ch === "|") {
      cells.push(current.trim());
      current = "";
      i += 1;
      continue;
    }

    current += ch;
    i += 1;
  }

  cells.push(current.trim());
  return cells;
}

function parseTableAlignments(line: string): MarkdownTableAlign[] | null {
  if (!line.includes("|")) return null;
  const cells = splitTableRow(line);
  if (cells.length === 0) return null;
  const alignments: MarkdownTableAlign[] = [];
  for (const cell of cells) {
    const clean = cell.trim();
    if (!TABLE_SEP_CELL_RE.test(clean)) return null;
    const left = clean.startsWith(":");
    const right = clean.endsWith(":");
    if (left && right) alignments.push("center");
    else if (right) alignments.push("right");
    else if (left) alignments.push("left");
    else alignments.push(null);
  }
  return alignments;
}

function parseMathBlockAt(
  lines: readonly string[],
  startIndex: number,
): { tex: string; nextIndex: number } | null {
  const trimmed = lines[startIndex]!.trim();

  if (trimmed.startsWith("$$")) {
    const rest = trimmed.slice(2);
    // Single-line `$$ ... $$`
    if (rest.length >= 2 && rest.endsWith("$$")) {
      const inner = rest.slice(0, -2).trim();
      if (inner.length > 0) {
        return { tex: inner, nextIndex: startIndex + 1 };
      }
    }
    // Multi-line `$$` ... `$$`
    const bodyLines: string[] = [];
    if (rest.trim().length > 0) {
      bodyLines.push(rest);
    }
    let j = startIndex + 1;
    while (j < lines.length) {
      const cur = lines[j]!;
      const curTrim = cur.trim();
      if (curTrim === "$$") {
        return { tex: bodyLines.join("\n").trim(), nextIndex: j + 1 };
      }
      if (curTrim.endsWith("$$") && !curTrim.endsWith("\\$$")) {
        const before = cur.replace(/\$\$\s*$/, "");
        if (before.trim().length > 0) bodyLines.push(before);
        return { tex: bodyLines.join("\n").trim(), nextIndex: j + 1 };
      }
      bodyLines.push(cur);
      j += 1;
    }
    return null;
  }

  if (trimmed.startsWith("\\[")) {
    const rest = trimmed.slice(2);
    if (rest.endsWith("\\]") && !rest.endsWith("\\\\]")) {
      const inner = rest.slice(0, -2).trim();
      if (inner.length > 0) {
        return { tex: inner, nextIndex: startIndex + 1 };
      }
    }
    const bodyLines: string[] = [];
    if (rest.trim().length > 0) {
      bodyLines.push(rest);
    }
    let j = startIndex + 1;
    while (j < lines.length) {
      const cur = lines[j]!;
      const curTrim = cur.trim();
      if (curTrim === "\\]") {
        return { tex: bodyLines.join("\n").trim(), nextIndex: j + 1 };
      }
      if (curTrim.endsWith("\\]") && !curTrim.endsWith("\\\\]")) {
        const before = cur.replace(/\\\]\s*$/, "");
        if (before.trim().length > 0) bodyLines.push(before);
        return { tex: bodyLines.join("\n").trim(), nextIndex: j + 1 };
      }
      bodyLines.push(cur);
      j += 1;
    }
    return null;
  }

  return null;
}

function isBlockStart(lines: readonly string[], index: number): boolean {
  const line = lines[index]!;
  if (!line.trim()) return true;
  if (FENCE_OPEN_RE.test(line)) return true;
  if (parseMathBlockAt(lines, index) !== null) return true;
  if (HEADING_RE.test(line)) return true;
  if (UNORDERED_ITEM_RE.test(line)) return true;
  if (ORDERED_ITEM_RE.test(line)) return true;
  if (BLOCKQUOTE_RE.test(line)) return true;
  if (HR_RE.test(line)) return true;
  if (
    index + 1 < lines.length &&
    line.includes("|") &&
    parseTableAlignments(lines[index + 1]!) !== null
  ) {
    return true;
  }
  return false;
}

function parseListAt(
  lines: readonly string[],
  startIndex: number,
  ordered: boolean,
  lineOffset = 0,
): { block: Extract<MarkdownBlock, { kind: "list" }>; nextIndex: number } {
  const firstMatch = ordered
    ? ORDERED_ITEM_RE.exec(lines[startIndex]!)!
    : UNORDERED_ITEM_RE.exec(lines[startIndex]!)!;
  const baseIndent = firstMatch[1]!.length;
  const startNum = ordered ? Number.parseInt(firstMatch[2]!, 10) || 1 : 1;
  const items: MarkdownListItem[] = [];
  let i = startIndex;

  while (i < lines.length) {
    const line = lines[i]!;
    if (!line.trim()) {
      // Allow a single blank line between items of the same list
      let look = i + 1;
      while (look < lines.length && !lines[look]!.trim()) look += 1;
      if (look >= lines.length) break;
      const nextMatch = ordered
        ? ORDERED_ITEM_RE.exec(lines[look]!)
        : UNORDERED_ITEM_RE.exec(lines[look]!);
      if (nextMatch && nextMatch[1]!.length === baseIndent) {
        i = look;
        continue;
      }
      break;
    }

    const itemMatch = ordered
      ? ORDERED_ITEM_RE.exec(line)
      : UNORDERED_ITEM_RE.exec(line);
    if (!itemMatch || itemMatch[1]!.length !== baseIndent) {
      break;
    }

    const itemStart = i;
    const rawText = ordered ? itemMatch[4]! : itemMatch[3]!;
    const markerContentIndent = ordered
      ? itemMatch[1]!.length + itemMatch[2]!.length + itemMatch[3]!.length + 1
      : itemMatch[1]!.length + 2;

    let itemText = rawText;
    let checked: boolean | undefined;
    if (!ordered) {
      const taskMatch = TASK_PREFIX_RE.exec(rawText);
      if (taskMatch) {
        checked = taskMatch[1]!.toLowerCase() === "x";
        itemText = taskMatch[2]!;
      }
    }

    i += 1;
    const childStart = i;
    const childLines: string[] = [];

    while (i < lines.length) {
      const nextLine = lines[i]!;
      if (!nextLine.trim()) {
        // Keep blank line only if followed by indented content belonging to this item
        let look = i + 1;
        while (look < lines.length && !lines[look]!.trim()) look += 1;
        if (
          look < lines.length &&
          countIndent(lines[look]!) >=
            Math.max(baseIndent + 2, markerContentIndent)
        ) {
          childLines.push("");
          i += 1;
          continue;
        }
        break;
      }

      const nextIndent = countIndent(nextLine);
      if (nextIndent > baseIndent) {
        childLines.push(
          stripIndent(nextLine, Math.min(nextIndent, markerContentIndent)),
        );
        i += 1;
        continue;
      }

      break;
    }

    const item: MarkdownListItem = {
      text: itemText.trim(),
      startLine: lineOffset + itemStart,
      endLine: lineOffset + Math.max(itemStart, i - 1),
    };
    if (checked !== undefined) {
      item.checked = checked;
    }
    if (childLines.length > 0) {
      const hasStructuredChild = childLines.some(
        (l) =>
          UNORDERED_ITEM_RE.test(l) ||
          ORDERED_ITEM_RE.test(l) ||
          FENCE_OPEN_RE.test(l) ||
          BLOCKQUOTE_RE.test(l) ||
          l.trim().startsWith("$$") ||
          l.trim().startsWith("\\["),
      );
      if (hasStructuredChild) {
        item.children = parseMarkdownBlocks(
          childLines.join("\n"),
          lineOffset + childStart,
        );
      } else {
        const cont = childLines.join("\n").trim();
        if (cont) {
          item.text = item.text ? `${item.text}\n${cont}` : cont;
        }
      }
    }
    items.push(item);
  }

  return {
    block: {
      kind: "list",
      ordered,
      start: startNum,
      items,
      startLine: lineOffset + startIndex,
      endLine: lineOffset + Math.max(startIndex, i - 1),
    },
    nextIndex: i,
  };
}

export function parseMarkdownBlocks(
  source: string,
  lineOffset = 0,
): MarkdownBlock[] {
  const lines = source.split(/\r?\n/);
  const blocks: MarkdownBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    if (!line.trim()) {
      i += 1;
      continue;
    }

    const blockStart = i;
    const fenceMatch = FENCE_OPEN_RE.exec(line);
    if (fenceMatch) {
      const fenceChars = fenceMatch[1]!;
      const fenceChar = fenceChars[0]!;
      const fenceLen = fenceChars.length;
      const lang = (fenceMatch[2] ?? "").trim().split(/\s+/)[0] ?? "";
      const codeLines: string[] = [];
      const closeRe = new RegExp(`^ {0,3}${fenceChar}{${fenceLen},}\\s*$`);
      i += 1;
      while (i < lines.length && !closeRe.test(lines[i]!)) {
        codeLines.push(lines[i]!);
        i += 1;
      }
      if (i < lines.length) i += 1;
      blocks.push({
        kind: "code",
        lang,
        text: codeLines.join("\n"),
        startLine: lineOffset + blockStart,
        endLine: lineOffset + Math.max(blockStart, i - 1),
      });
      continue;
    }

    const mathBlock = parseMathBlockAt(lines, i);
    if (mathBlock) {
      if (mathBlock.tex) {
        blocks.push({
          kind: "math",
          tex: mathBlock.tex,
          startLine: lineOffset + blockStart,
          endLine: lineOffset + Math.max(blockStart, mathBlock.nextIndex - 1),
        });
      }
      i = mathBlock.nextIndex;
      continue;
    }

    const headingMatch = HEADING_RE.exec(line);
    if (headingMatch) {
      blocks.push({
        kind: "heading",
        level: headingMatch[1]!.length,
        text: headingMatch[2]!.trim(),
        startLine: lineOffset + blockStart,
        endLine: lineOffset + blockStart,
      });
      i += 1;
      continue;
    }

    if (HR_RE.test(line)) {
      blocks.push({
        kind: "hr",
        startLine: lineOffset + blockStart,
        endLine: lineOffset + blockStart,
      });
      i += 1;
      continue;
    }

    // GFM table
    if (i + 1 < lines.length && line.includes("|")) {
      const alignments = parseTableAlignments(lines[i + 1]!);
      if (alignments) {
        const headers = splitTableRow(line);
        i += 2;
        const rows: string[][] = [];
        while (
          i < lines.length &&
          lines[i]!.trim() &&
          lines[i]!.includes("|")
        ) {
          rows.push(splitTableRow(lines[i]!));
          i += 1;
        }
        blocks.push({
          kind: "table",
          headers,
          alignments,
          rows,
          startLine: lineOffset + blockStart,
          endLine: lineOffset + Math.max(blockStart, i - 1),
        });
        continue;
      }
    }

    // Blockquote
    if (BLOCKQUOTE_RE.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length && BLOCKQUOTE_RE.test(lines[i]!)) {
        quoteLines.push(lines[i]!.replace(BLOCKQUOTE_RE, ""));
        i += 1;
      }
      blocks.push({
        kind: "blockquote",
        lines: quoteLines,
        blocks: parseMarkdownBlocks(
          quoteLines.join("\n"),
          lineOffset + blockStart,
        ),
        startLine: lineOffset + blockStart,
        endLine: lineOffset + Math.max(blockStart, i - 1),
      });
      continue;
    }

    if (UNORDERED_ITEM_RE.test(line)) {
      const parsed = parseListAt(lines, i, false, lineOffset);
      blocks.push(parsed.block);
      i = parsed.nextIndex;
      continue;
    }

    if (ORDERED_ITEM_RE.test(line)) {
      const parsed = parseListAt(lines, i, true, lineOffset);
      blocks.push(parsed.block);
      i = parsed.nextIndex;
      continue;
    }

    const paraLines: string[] = [];
    while (i < lines.length && !isBlockStart(lines, i)) {
      paraLines.push(lines[i]!);
      i += 1;
    }
    if (paraLines.length === 0) {
      paraLines.push(lines[i]!);
      i += 1;
    }
    blocks.push({
      kind: "paragraph",
      text: paraLines.join("\n"),
      startLine: lineOffset + blockStart,
      endLine: lineOffset + Math.max(blockStart, i - 1),
    });
  }

  return blocks;
}

function findClosingBackticks(
  text: string,
  from: number,
  tickLen: number,
): number {
  let i = from;
  while (i < text.length) {
    if (text[i] === "`") {
      let run = 1;
      while (i + run < text.length && text[i + run] === "`") run += 1;
      if (run === tickLen) return i;
      i += run;
      continue;
    }
    i += 1;
  }
  return -1;
}

function findUnescapedDelim(text: string, from: number, delim: string): number {
  let i = from;
  while (i <= text.length - delim.length) {
    if (text[i] === "\\") {
      if (text.startsWith(delim, i)) {
        return i;
      }
      i += 2;
      continue;
    }
    if (text.startsWith(delim, i)) {
      return i;
    }
    i += 1;
  }
  return -1;
}

/**
 * Matches inline `$...$` LaTeX math at `start` (where `text[start] === "$"`).
 * Applies Pandoc/KaTeX boundary rules so currency ranges (`$20 ~ $50`, `$20~$50`,
 * `$20-$50`), shell variables (`$HOME`, `$HOME/$PATH`, `$FOO:$BAR`), and stray
 * dollar signs are never misclassified as math.
 */
function matchInlineDollarMath(
  text: string,
  start: number,
): { tex: string; end: number } | null {
  if (text[start] !== "$") return null;
  if (text[start + 1] === "$") return null;
  if (start + 1 >= text.length || isWhitespace(text[start + 1])) return null;
  // Do not start mid-identifier (e.g. `foo$bar$`)
  if (start > 0 && isAsciiWordChar(text[start - 1])) return null;

  let i = start + 1;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === "\\") {
      i += 2;
      continue;
    }
    // Disallow blank lines inside inline math
    if (ch === "\n" && text[i + 1] === "\n") {
      return null;
    }
    if (ch === "$") {
      // Closing `$` must not be preceded by whitespace and must not be `$$`
      if (i === start + 1 || isWhitespace(text[i - 1])) {
        return null;
      }
      if (text[i + 1] === "$") {
        return null;
      }
      const nextCh = text[i + 1];
      const tex = text.slice(start + 1, i);

      // Currency guard: `$20~$50`, `$20-$50`, `$5,$10` (closing `$` followed by digit)
      if (isAsciiDigit(nextCh)) {
        return null;
      }
      // Currency range fallback even when followed by punctuation if body is purely currency-like
      if (CURRENCY_LIKE_BODY_RE.test(tex) && /[-–—~,/]$/.test(tex.trimEnd())) {
        return null;
      }
      // Shell env var guard: `$HOME/$PATH`, `$FOO:$BAR`
      if (isAsciiUpperOrUnderscore(nextCh) && SHELL_VAR_PATH_RE.test(tex)) {
        return null;
      }

      return { tex, end: i + 1 };
    }
    i += 1;
  }

  return null;
}

function matchMarkdownLink(
  text: string,
  start: number,
): { rawLabel: string; href: string; end: number } | null {
  if (text[start] !== "[") return null;

  // Find matching `]` respecting nested brackets, escapes, and inline code
  let depth = 0;
  let i = start;
  let labelEnd = -1;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "`") {
      let ticks = 1;
      while (i + ticks < text.length && text[i + ticks] === "`") ticks += 1;
      const close = findClosingBackticks(text, i + ticks, ticks);
      if (close !== -1) {
        i = close + ticks;
        continue;
      }
    }
    if (ch === "[") {
      depth += 1;
    } else if (ch === "]") {
      depth -= 1;
      if (depth === 0) {
        labelEnd = i;
        break;
      }
    }
    i += 1;
  }

  if (labelEnd === -1 || text[labelEnd + 1] !== "(") return null;

  const rawLabel = text.slice(start + 1, labelEnd);
  if (!rawLabel) return null;

  // Find matching `)` respecting balanced parentheses in URLs
  let p = labelEnd + 2;
  let parenDepth = 0;
  while (p < text.length) {
    const ch = text[p]!;
    if (ch === "\\") {
      p += 2;
      continue;
    }
    if (ch === "\n" || ch === "\r") return null;
    if (ch === "(") {
      parenDepth += 1;
    } else if (ch === ")") {
      if (parenDepth === 0) {
        const rawHref = text.slice(labelEnd + 2, p).trim();
        if (!rawHref) return null;
        // Strip optional angle brackets `<...>` and optional title `"..."`
        let href = rawHref;
        if (href.startsWith("<") && href.endsWith(">")) {
          href = href.slice(1, -1).trim();
        } else {
          const spaceIdx = href.search(/\s/);
          if (spaceIdx > 0) {
            href = href.slice(0, spaceIdx);
          }
        }
        if (!href) return null;
        return { rawLabel, href, end: p + 1 };
      }
      parenDepth -= 1;
    }
    p += 1;
  }

  return null;
}

function matchWikilink(
  text: string,
  start: number,
): { target: string; label: string; end: number } | null {
  if (!text.startsWith("[[", start)) return null;
  const closeIdx = text.indexOf("]]", start + 2);
  if (closeIdx === -1) return null;
  const inner = text.slice(start + 2, closeIdx);
  if (!inner || inner.includes("\n") || inner.includes("[")) return null;
  const pipeIdx = inner.indexOf("|");
  const rawTarget = (pipeIdx >= 0 ? inner.slice(0, pipeIdx) : inner).trim();
  const rawLabel = (pipeIdx >= 0 ? inner.slice(pipeIdx + 1) : rawTarget).trim();
  if (!rawTarget) return null;
  return {
    target: rawTarget,
    label: rawLabel || rawTarget,
    end: closeIdx + 2,
  };
}

function findInlineDelimiterClose(
  text: string,
  from: number,
  delim: string,
  requireWordBoundary: boolean,
): number {
  let i = from;
  while (i <= text.length - delim.length) {
    const ch = text[i]!;
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "`") {
      let ticks = 1;
      while (i + ticks < text.length && text[i + ticks] === "`") ticks += 1;
      const close = findClosingBackticks(text, i + ticks, ticks);
      if (close !== -1) {
        i = close + ticks;
        continue;
      }
    }
    if (ch === "$") {
      if (text[i + 1] === "$") {
        const close = findUnescapedDelim(text, i + 2, "$$");
        if (close !== -1) {
          i = close + 2;
          continue;
        }
      } else {
        const math = matchInlineDollarMath(text, i);
        if (math) {
          i = math.end;
          continue;
        }
      }
    }
    if (text.startsWith(delim, i)) {
      if (i > from && !isWhitespace(text[i - 1])) {
        const after = text[i + delim.length];
        if (!requireWordBoundary || !isAsciiWordChar(after)) {
          // For single `*` / `_`, avoid matching inside `**` / `__`
          if (
            delim.length === 1 &&
            (after === delim || text[i - 1] === delim)
          ) {
            i += 1;
            continue;
          }
          return i;
        }
      }
    }
    i += 1;
  }
  return -1;
}

export function parseInlineMarkdownTokens(
  text: string,
  depth = 0,
): MarkdownInlineToken[] {
  const tokens: MarkdownInlineToken[] = [];
  let plain = "";
  const flushPlain = () => {
    if (plain) {
      tokens.push({ kind: "text", text: plain });
      plain = "";
    }
  };

  let i = 0;
  const len = text.length;

  while (i < len) {
    const ch = text[i]!;

    // 1. LaTeX \(...\) and \[...\] or backslash escapes
    if (ch === "\\" && i + 1 < len) {
      const next = text[i + 1]!;
      if (next === "(") {
        const closeIdx = findUnescapedDelim(text, i + 2, "\\)");
        if (closeIdx !== -1) {
          const tex = text.slice(i + 2, closeIdx).trim();
          if (tex) {
            flushPlain();
            tokens.push({ kind: "math", tex, display: false });
            i = closeIdx + 2;
            continue;
          }
        }
      }
      if (next === "[") {
        const closeIdx = findUnescapedDelim(text, i + 2, "\\]");
        if (closeIdx !== -1) {
          const tex = text.slice(i + 2, closeIdx).trim();
          if (tex) {
            flushPlain();
            tokens.push({ kind: "math", tex, display: true });
            i = closeIdx + 2;
            continue;
          }
        }
      }
      if (ESCAPABLE_PUNCT_RE.test(next)) {
        plain += next;
        i += 2;
        continue;
      }
    }

    // 2. Inline code span (`...` or ``...``)
    if (ch === "`") {
      let tickLen = 1;
      while (i + tickLen < len && text[i + tickLen] === "`") tickLen += 1;
      const closeIdx = findClosingBackticks(text, i + tickLen, tickLen);
      if (closeIdx !== -1) {
        let codeText = text.slice(i + tickLen, closeIdx);
        if (
          codeText.length >= 2 &&
          codeText.startsWith(" ") &&
          codeText.endsWith(" ") &&
          codeText.trim().length > 0
        ) {
          codeText = codeText.slice(1, -1);
        }
        flushPlain();
        tokens.push({ kind: "code", text: codeText });
        i = closeIdx + tickLen;
        continue;
      }
      plain += text.slice(i, i + tickLen);
      i += tickLen;
      continue;
    }

    // 3. Inline/embedded display math `$$...$$` and inline `$...$`
    if (ch === "$") {
      if (text[i + 1] === "$") {
        const closeIdx = findUnescapedDelim(text, i + 2, "$$");
        if (closeIdx !== -1) {
          const tex = text.slice(i + 2, closeIdx).trim();
          if (tex) {
            flushPlain();
            tokens.push({ kind: "math", tex, display: true });
            i = closeIdx + 2;
            continue;
          }
        }
      } else {
        const inlineMath = matchInlineDollarMath(text, i);
        if (inlineMath) {
          flushPlain();
          tokens.push({ kind: "math", tex: inlineMath.tex, display: false });
          i = inlineMath.end;
          continue;
        }
      }
      plain += "$";
      i += 1;
      continue;
    }

    // 4. Wikilink `[[target]]` or `[[target|alias]]`
    if (ch === "[" && text[i + 1] === "[") {
      const wiki = matchWikilink(text, i);
      if (wiki) {
        flushPlain();
        tokens.push({
          kind: "wikilink",
          target: wiki.target,
          label: wiki.label,
        });
        i = wiki.end;
        continue;
      }
    }

    // 5. Markdown link `[label](href)`
    if (ch === "[") {
      const link = matchMarkdownLink(text, i);
      if (link) {
        flushPlain();
        tokens.push({
          kind: "link",
          rawLabel: link.rawLabel,
          label:
            depth < 4
              ? parseInlineMarkdownTokens(link.rawLabel, depth + 1)
              : [{ kind: "text", text: link.rawLabel }],
          href: link.href,
        });
        i = link.end;
        continue;
      }
    }

    // 6. Strong `**...**` or `__...__`
    if (
      depth < 4 &&
      ((ch === "*" && text[i + 1] === "*") ||
        (ch === "_" && text[i + 1] === "_" && !isAsciiWordChar(text[i - 1])))
    ) {
      const delim = ch === "*" ? "**" : "__";
      if (!isWhitespace(text[i + 2])) {
        const closeIdx = findInlineDelimiterClose(
          text,
          i + 2,
          delim,
          ch === "_",
        );
        if (closeIdx !== -1) {
          flushPlain();
          tokens.push({
            kind: "strong",
            children: parseInlineMarkdownTokens(
              text.slice(i + 2, closeIdx),
              depth + 1,
            ),
          });
          i = closeIdx + 2;
          continue;
        }
      }
    }

    // 7. Strikethrough `~~...~~`
    if (depth < 4 && ch === "~" && text[i + 1] === "~") {
      if (!isWhitespace(text[i + 2])) {
        const closeIdx = findInlineDelimiterClose(text, i + 2, "~~", false);
        if (closeIdx !== -1) {
          flushPlain();
          tokens.push({
            kind: "del",
            children: parseInlineMarkdownTokens(
              text.slice(i + 2, closeIdx),
              depth + 1,
            ),
          });
          i = closeIdx + 2;
          continue;
        }
      }
    }

    // 8. Emphasis `*...*` or `_..._`
    if (
      depth < 4 &&
      ((ch === "*" && text[i + 1] !== "*") ||
        (ch === "_" && text[i + 1] !== "_" && !isAsciiWordChar(text[i - 1])))
    ) {
      if (!isWhitespace(text[i + 1])) {
        const closeIdx = findInlineDelimiterClose(text, i + 1, ch, ch === "_");
        if (closeIdx !== -1) {
          flushPlain();
          tokens.push({
            kind: "em",
            children: parseInlineMarkdownTokens(
              text.slice(i + 1, closeIdx),
              depth + 1,
            ),
          });
          i = closeIdx + 1;
          continue;
        }
      }
    }

    plain += ch;
    i += 1;
  }

  flushPlain();
  return tokens;
}

/**
 * Renders a LaTeX math expression to HTML via KaTeX with `throwOnError: false`
 * so malformed formulas degrade gracefully without crashing the chat message.
 */
export function renderLatexMathToHtml(
  tex: string,
  displayMode: boolean,
): RenderedLatexResult {
  const source = tex.trim();
  if (!source) {
    return { html: "", hasError: false };
  }
  try {
    const html = katex.renderToString(source, {
      displayMode,
      throwOnError: false,
      strict: "ignore",
      trust: false,
      output: "htmlAndMathml",
      errorColor: "var(--git-conflict, #cc3333)",
    });
    const hasError = html.includes("katex-error");
    return { html, hasError };
  } catch {
    return {
      html: `<code class="orca-math-fallback">${escapeHtml(source)}</code>`,
      hasError: true,
    };
  }
}
