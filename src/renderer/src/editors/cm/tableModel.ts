import type { Text } from "@codemirror/state";
import { analyzeListContext, measureIndentColumns } from "./listLayout";

export type TableAlign = "none" | "left" | "center" | "right";

export interface ParsedTableCell {
  /** Exact offset immediately after the opening `|` (or row start) */
  rawFrom: number;
  /** Exact offset immediately before the closing `|` (or row end) */
  rawTo: number;
  /** Trimmed cell content start offset */
  contentFrom: number;
  /** Trimmed cell content end offset */
  contentTo: number;
  /** Raw trimmed source text inside the cell */
  rawText: string;
  /** Unescaped text (`\|` -> `|`) suitable for cell-level editing */
  text: string;
}

export interface ParsedTableRow {
  lineNumber: number;
  from: number;
  to: number;
  isHeader: boolean;
  hasLeadingPipe: boolean;
  hasTrailingPipe: boolean;
  cells: ParsedTableCell[];
}

export interface ParsedPipeTable {
  from: number;
  to: number;
  startLine: number;
  endLine: number;
  indent: string;
  /** Enclosing list nesting depth (`0` for top-level, `1` inside depth-0 list item, etc.) */
  listDepth: number;
  delimiterLineNumber: number;
  delimiterFrom: number;
  delimiterTo: number;
  alignments: TableAlign[];
  /** `rows[0]` is always the header row; `rows[1..]` are body rows */
  rows: ParsedTableRow[];
  columnCount: number;
}

export interface TextChangeSpec {
  from: number;
  to: number;
  insert: string;
}

export interface ExtractedMarkdownImage {
  alt: string;
  src: string;
  title: string | null;
}

const DELIMITER_CELL_RE = /^:?-+:?$/;

/**
 * Splits a single GFM table row into cell slices, ignoring escaped pipes (`\|`).
 *
 * `maxIndentCols` defaults to `3` (top-level CommonMark non-code indent limit)
 * and is widened by `findPipeTables` to `baseIndent + 3` when nested inside a
 * list item so 2nd+ level list tables are parsed cleanly.
 */
export function splitTableRowCells(
  lineText: string,
  lineFrom: number,
  maxIndentCols = 3,
): {
  indent: string;
  indentCols: number;
  hasLeadingPipe: boolean;
  hasTrailingPipe: boolean;
  cells: ParsedTableCell[];
} | null {
  const trimmed = lineText.trim();
  if (!trimmed || !trimmed.includes("|")) return null;

  const { cols: indentCols, length: indentLen } =
    measureIndentColumns(lineText);
  let start = indentLen;
  const indent = lineText.slice(0, start);
  // Indented code block relative to current container is not a table
  if (indentCols > maxIndentCols) return null;

  let end = lineText.length;
  while (
    end > start &&
    (lineText[end - 1] === " " || lineText[end - 1] === "\t")
  ) {
    end -= 1;
  }

  let hasLeadingPipe = false;
  if (lineText[start] === "|") {
    hasLeadingPipe = true;
    start += 1;
  }

  let hasTrailingPipe = false;
  if (end > start && lineText[end - 1] === "|") {
    // Check that the trailing pipe is not escaped (`\|`)
    let backslashes = 0;
    for (let k = end - 2; k >= start && lineText[k] === "\\"; k--) {
      backslashes += 1;
    }
    if (backslashes % 2 === 0) {
      hasTrailingPipe = true;
      end -= 1;
    }
  }

  const cells: ParsedTableCell[] = [];
  let cellStart = start;

  for (let i = start; i < end; i++) {
    if (lineText[i] === "\\") {
      i += 1;
      continue;
    }
    if (lineText[i] === "|") {
      cells.push(makeCell(lineText, lineFrom, cellStart, i));
      cellStart = i + 1;
    }
  }
  cells.push(makeCell(lineText, lineFrom, cellStart, end));

  if (cells.length === 0) return null;
  // Require at least one pipe delimiter (either outer pipes or inner separator)
  if (!hasLeadingPipe && !hasTrailingPipe && cells.length < 2) return null;

  return { indent, indentCols, hasLeadingPipe, hasTrailingPipe, cells };
}

function makeCell(
  lineText: string,
  lineFrom: number,
  rawStart: number,
  rawEnd: number,
): ParsedTableCell {
  let contentStart = rawStart;
  while (
    contentStart < rawEnd &&
    (lineText[contentStart] === " " || lineText[contentStart] === "\t")
  ) {
    contentStart += 1;
  }
  let contentEnd = rawEnd;
  while (
    contentEnd > contentStart &&
    (lineText[contentEnd - 1] === " " || lineText[contentEnd - 1] === "\t")
  ) {
    contentEnd -= 1;
  }
  const rawText = lineText.slice(contentStart, contentEnd);
  return {
    rawFrom: lineFrom + rawStart,
    rawTo: lineFrom + rawEnd,
    contentFrom: lineFrom + contentStart,
    contentTo: lineFrom + contentEnd,
    rawText,
    text: unescapeTableCellText(rawText),
  };
}

function parseDelimiterRow(
  lineText: string,
  lineFrom: number,
  maxIndentCols = 3,
): TableAlign[] | null {
  const split = splitTableRowCells(lineText, lineFrom, maxIndentCols);
  if (!split) return null;

  const alignments: TableAlign[] = [];
  for (const cell of split.cells) {
    const token = cell.rawText;
    if (!DELIMITER_CELL_RE.test(token)) return null;
    const left = token.startsWith(":");
    const right = token.endsWith(":");
    if (left && right) alignments.push("center");
    else if (left) alignments.push("left");
    else if (right) alignments.push("right");
    else alignments.push("none");
  }
  return alignments.length > 0 ? alignments : null;
}

function isTableTerminatorLine(lineText: string, baseIndent: number): boolean {
  const { cols: indentCols, length: indentLen } =
    measureIndentColumns(lineText);
  const rest = lineText.slice(indentLen);
  if (!rest.trim()) return true;
  if (indentCols < baseIndent) return true;
  if (indentCols - baseIndent <= 3) {
    if (/^#{1,6}(?:[ \t]|$)/.test(rest)) return true;
    if (/^(?:`{3,}|~{3,})/.test(rest)) return true;
    if (/^>/.test(rest)) return true;
    if (/^(?:[-*_][ \t]*){3,}$/.test(rest)) return true;
  }
  return false;
}

/**
 * Scans a CodeMirror `Text` document for GFM Pipe Tables (including tables
 * nested inside 1st/2nd/3rd+ level lists) while skipping fenced code blocks
 * and `$$` math blocks.
 */
export function findPipeTables(doc: Text): ParsedPipeTable[] {
  const tables: ParsedPipeTable[] = [];
  const listCtx = analyzeListContext(doc);

  let ln = 1;
  while (ln <= doc.lines) {
    const info = listCtx[ln - 1]!;
    if (info.inFencedCode || info.inMathBlock || info.kind === "item") {
      ln += 1;
      continue;
    }

    const line = doc.line(ln);
    const text = line.text;
    const baseIndent = info.baseIndent;
    const maxIndentCols = baseIndent + 3;

    // Need at least a header row + delimiter row
    if (ln + 1 <= doc.lines) {
      const delimInfo = listCtx[ln]!;
      const headerSplit = splitTableRowCells(text, line.from, maxIndentCols);
      if (
        headerSplit &&
        !delimInfo.inFencedCode &&
        !delimInfo.inMathBlock &&
        delimInfo.kind !== "item"
      ) {
        const delimLine = doc.line(ln + 1);
        const alignments = parseDelimiterRow(
          delimLine.text,
          delimLine.from,
          maxIndentCols,
        );
        if (alignments && alignments.length === headerSplit.cells.length) {
          const columnCount = alignments.length;
          const rows: ParsedTableRow[] = [
            {
              lineNumber: ln,
              from: line.from,
              to: line.to,
              isHeader: true,
              hasLeadingPipe: headerSplit.hasLeadingPipe,
              hasTrailingPipe: headerSplit.hasTrailingPipe,
              cells: headerSplit.cells,
            },
          ];

          let endLine = ln + 1;
          let endOffset = delimLine.to;

          let bodyLn = ln + 2;
          while (bodyLn <= doc.lines) {
            const bInfo = listCtx[bodyLn - 1]!;
            if (
              bInfo.inFencedCode ||
              bInfo.inMathBlock ||
              bInfo.kind === "item"
            ) {
              break;
            }
            const bLine = doc.line(bodyLn);
            if (isTableTerminatorLine(bLine.text, baseIndent)) break;
            const bSplit = splitTableRowCells(
              bLine.text,
              bLine.from,
              maxIndentCols,
            );
            if (!bSplit) break;

            rows.push({
              lineNumber: bodyLn,
              from: bLine.from,
              to: bLine.to,
              isHeader: false,
              hasLeadingPipe: bSplit.hasLeadingPipe,
              hasTrailingPipe: bSplit.hasTrailingPipe,
              cells: bSplit.cells,
            });
            endLine = bodyLn;
            endOffset = bLine.to;
            bodyLn += 1;
          }

          tables.push({
            from: line.from,
            to: endOffset,
            startLine: ln,
            endLine,
            indent: headerSplit.indent,
            listDepth: info.enclosingDepth,
            delimiterLineNumber: ln + 1,
            delimiterFrom: delimLine.from,
            delimiterTo: delimLine.to,
            alignments,
            rows,
            columnCount,
          });

          ln = endLine + 1;
          continue;
        }
      }
    }

    ln += 1;
  }

  return tables;
}

export function unescapeTableCellText(raw: string): string {
  return raw.replace(/\\\|/g, "|");
}

/**
 * Maps an offset in unescaped cell text (`|` instead of `\|`) back to the
 * corresponding offset in the raw Markdown cell text (`\|`).
 */
export function mapUnescapedCellOffsetToRaw(
  rawText: string,
  unescapedOffset: number,
): number {
  const target = Math.max(0, Math.floor(unescapedOffset));
  let rawIdx = 0;
  let unescapedIdx = 0;
  while (rawIdx < rawText.length && unescapedIdx < target) {
    if (rawText[rawIdx] === "\\" && rawText[rawIdx + 1] === "|") {
      rawIdx += 2;
    } else {
      rawIdx += 1;
    }
    unescapedIdx += 1;
  }
  return rawIdx;
}

export interface MappedCellDocRange {
  from: number;
  to: number;
  anchor: number;
  head: number;
}

/**
 * Maps a `<textarea>` selection range `(startOffset, endOffset)` inside a table
 * cell back to exact document offsets `[from, to]` (plus directional `anchor`
 * and `head`), handling `\|` escapes and clamping leading/trailing whitespace
 * that `escapeTableCellText` trims on write-back.
 */
export function mapCellTextRangeToDocRange(
  cell: Pick<ParsedTableCell, "contentFrom" | "contentTo" | "rawText" | "text">,
  startOffset: number,
  endOffset: number,
  options?: {
    cellValue?: string;
    direction?: "forward" | "backward" | "none" | null;
  },
): MappedCellDocRange {
  const isBackward =
    options?.direction === "backward" || startOffset > endOffset;
  const lo = Math.min(startOffset, endOffset);
  const hi = Math.max(startOffset, endOffset);

  const value = options?.cellValue ?? cell.text;
  const leadingWs = value.length - value.trimStart().length;
  const trimmedLen = value.trim().length;

  const adjStart = Math.max(0, Math.min(lo - leadingWs, trimmedLen));
  const adjEnd = Math.max(adjStart, Math.min(hi - leadingWs, trimmedLen));

  const rawStart = mapUnescapedCellOffsetToRaw(cell.rawText, adjStart);
  const rawEnd = mapUnescapedCellOffsetToRaw(cell.rawText, adjEnd);

  const from = Math.max(
    cell.contentFrom,
    Math.min(cell.contentFrom + rawStart, cell.contentTo),
  );
  const to = Math.max(
    from,
    Math.min(cell.contentFrom + rawEnd, cell.contentTo),
  );

  return {
    from,
    to,
    anchor: isBackward ? to : from,
    head: isBackward ? from : to,
  };
}

/**
 * Normalizes edited cell text for GFM Pipe Table serialization:
 * - Collapses newlines into spaces (GFM rows are single-line)
 * - Escapes any unescaped `|` as `\|`
 */
export function escapeTableCellText(input: string): string {
  const singleLine = input.replace(/\r?\n+/g, " ").trim();
  let out = "";
  let backslashes = 0;
  for (let i = 0; i < singleLine.length; i++) {
    const ch = singleLine[i];
    if (ch === "\\") {
      backslashes += 1;
      out += ch;
    } else if (ch === "|") {
      if (backslashes % 2 === 0) {
        out += "\\|";
      } else {
        out += "|";
      }
      backslashes = 0;
    } else {
      backslashes = 0;
      out += ch;
    }
  }
  return out;
}

function formatAlignMarker(align: TableAlign): string {
  switch (align) {
    case "left":
      return ":---";
    case "center":
      return ":---:";
    case "right":
      return "---:";
    default:
      return "---";
  }
}

function serializePipeRow(indent: string, cells: string[]): string {
  return `${indent}| ${cells.join(" | ")} |`;
}

function getNormalizedRowRawCells(
  row: ParsedTableRow,
  columnCount: number,
): string[] {
  const out: string[] = [];
  for (let c = 0; c < columnCount; c++) {
    out.push(row.cells[c]?.rawText ?? "");
  }
  return out;
}

/**
 * Builds the minimal CM6 change to update a single cell `(rowIdx, colIdx)`.
 */
export function buildCellEditChange(
  table: ParsedPipeTable,
  rowIdx: number,
  colIdx: number,
  nextText: string,
): TextChangeSpec | null {
  const row = table.rows[rowIdx];
  if (!row || colIdx < 0 || colIdx >= table.columnCount) return null;

  const escaped = escapeTableCellText(nextText);
  const existing = row.cells[colIdx];

  if (existing) {
    if (existing.rawText === escaped) return null;
    // Keep clean single-space padding inside pipes
    const replacement = escaped ? ` ${escaped} ` : " ";
    return {
      from: existing.rawFrom,
      to: existing.rawTo,
      insert: replacement,
    };
  }

  // Row had fewer cells than `columnCount`: rewrite that single row normalized
  const cells = getNormalizedRowRawCells(row, table.columnCount);
  cells[colIdx] = escaped;
  return {
    from: row.from,
    to: row.to,
    insert: serializePipeRow(table.indent, cells),
  };
}

/**
 * Inserts an empty body row right after `afterRowIdx` (`0` = right below delimiter).
 */
export function buildInsertRowChange(
  table: ParsedPipeTable,
  afterRowIdx: number,
): TextChangeSpec {
  const emptyRow = serializePipeRow(
    table.indent,
    Array.from({ length: table.columnCount }, () => ""),
  );
  if (afterRowIdx <= 0 || table.rows.length <= 1) {
    return {
      from: table.delimiterTo,
      to: table.delimiterTo,
      insert: `\n${emptyRow}`,
    };
  }
  const clampedIdx = Math.min(afterRowIdx, table.rows.length - 1);
  const targetRow = table.rows[clampedIdx];
  return {
    from: targetRow.to,
    to: targetRow.to,
    insert: `\n${emptyRow}`,
  };
}

/**
 * Deletes a body row (`rowIdx >= 1`). Header row (`0`) cannot be deleted individually.
 */
export function buildDeleteRowChange(
  doc: Text,
  table: ParsedPipeTable,
  rowIdx: number,
): TextChangeSpec | null {
  if (rowIdx < 1 || rowIdx >= table.rows.length) return null;
  const row = table.rows[rowIdx];
  // Remove preceding newline + row text
  const removeFrom = row.from > 0 ? row.from - 1 : row.from;
  const removeTo = row.from === 0 && row.to < doc.length ? row.to + 1 : row.to;
  return { from: removeFrom, to: removeTo, insert: "" };
}

/**
 * Inserts an empty column across header, delimiter, and every body row after `afterColIdx`.
 */
export function buildInsertColumnChange(
  table: ParsedPipeTable,
  afterColIdx: number,
): TextChangeSpec {
  const insertAt = Math.max(0, Math.min(afterColIdx + 1, table.columnCount));
  const lines: string[] = [];

  const headerCells = getNormalizedRowRawCells(
    table.rows[0],
    table.columnCount,
  );
  headerCells.splice(insertAt, 0, "");
  lines.push(serializePipeRow(table.indent, headerCells));

  const nextAligns = [...table.alignments];
  nextAligns.splice(insertAt, 0, "none");
  lines.push(serializePipeRow(table.indent, nextAligns.map(formatAlignMarker)));

  for (let r = 1; r < table.rows.length; r++) {
    const cells = getNormalizedRowRawCells(table.rows[r], table.columnCount);
    cells.splice(insertAt, 0, "");
    lines.push(serializePipeRow(table.indent, cells));
  }

  return { from: table.from, to: table.to, insert: lines.join("\n") };
}

/**
 * Deletes column `colIdx` across the entire table (no-op if only 1 column remains).
 */
export function buildDeleteColumnChange(
  table: ParsedPipeTable,
  colIdx: number,
): TextChangeSpec | null {
  if (table.columnCount <= 1 || colIdx < 0 || colIdx >= table.columnCount) {
    return null;
  }
  const lines: string[] = [];

  const headerCells = getNormalizedRowRawCells(
    table.rows[0],
    table.columnCount,
  );
  headerCells.splice(colIdx, 1);
  lines.push(serializePipeRow(table.indent, headerCells));

  const nextAligns = [...table.alignments];
  nextAligns.splice(colIdx, 1);
  lines.push(serializePipeRow(table.indent, nextAligns.map(formatAlignMarker)));

  for (let r = 1; r < table.rows.length; r++) {
    const cells = getNormalizedRowRawCells(table.rows[r], table.columnCount);
    cells.splice(colIdx, 1);
    lines.push(serializePipeRow(table.indent, cells));
  }

  return { from: table.from, to: table.to, insert: lines.join("\n") };
}

/**
 * Updates the alignment marker for `colIdx` in the delimiter row.
 */
export function buildSetColumnAlignChange(
  table: ParsedPipeTable,
  colIdx: number,
  align: TableAlign,
): TextChangeSpec | null {
  if (colIdx < 0 || colIdx >= table.columnCount) return null;
  if (table.alignments[colIdx] === align) return null;
  const nextAligns = [...table.alignments];
  nextAligns[colIdx] = align;
  return {
    from: table.delimiterFrom,
    to: table.delimiterTo,
    insert: serializePipeRow(table.indent, nextAligns.map(formatAlignMarker)),
  };
}

/**
 * Parses a single Markdown image destination + optional title inside `(...)`.
 */
export function parseMarkdownImageDestination(inner: string): {
  src: string;
  title: string | null;
} | null {
  const trimmed = inner.trim();
  if (!trimmed) return null;

  let src = "";
  let rest = "";

  if (trimmed.startsWith("<")) {
    const closeAngle = trimmed.indexOf(">");
    if (closeAngle < 0) return null;
    src = trimmed.slice(1, closeAngle).trim();
    rest = trimmed.slice(closeAngle + 1).trim();
  } else {
    const wsIdx = trimmed.search(/[ \t]/);
    if (wsIdx < 0) {
      src = trimmed;
    } else {
      src = trimmed.slice(0, wsIdx);
      rest = trimmed.slice(wsIdx).trim();
    }
  }

  if (!src) return null;

  let title: string | null = null;
  if (rest.length >= 2) {
    const first = rest[0];
    const last = rest[rest.length - 1];
    if (
      (first === '"' && last === '"') ||
      (first === "'" && last === "'") ||
      (first === "(" && last === ")")
    ) {
      title = rest.slice(1, -1);
    }
  }

  return { src, title };
}

/**
 * Extracts Markdown `![alt](src)` images from a raw cell snippet (used for
 * showing an image preview strip while editing a cell in-place).
 */
export function extractMarkdownImages(text: string): ExtractedMarkdownImage[] {
  const images: ExtractedMarkdownImage[] = [];
  let i = 0;

  while (i < text.length) {
    if (text[i] === "\\") {
      i += 2;
      continue;
    }
    if (text[i] === "`") {
      let ticks = 1;
      while (i + ticks < text.length && text[i + ticks] === "`") ticks += 1;
      const close = text.indexOf("`".repeat(ticks), i + ticks);
      if (close >= 0) {
        i = close + ticks;
        continue;
      }
      i += ticks;
      continue;
    }
    if (text[i] === "!" && text[i + 1] === "[") {
      const altStart = i + 2;
      let j = altStart;
      let bracketDepth = 1;
      while (j < text.length && bracketDepth > 0) {
        if (text[j] === "\\") {
          j += 2;
          continue;
        }
        if (text[j] === "[") bracketDepth += 1;
        else if (text[j] === "]") bracketDepth -= 1;
        j += 1;
      }
      if (bracketDepth === 0 && text[j] === "(") {
        const alt = text.slice(altStart, j - 1);
        let k = j + 1;
        let parenDepth = 1;
        while (k < text.length && parenDepth > 0) {
          if (text[k] === "\\") {
            k += 2;
            continue;
          }
          if (text[k] === "(") parenDepth += 1;
          else if (text[k] === ")") parenDepth -= 1;
          k += 1;
        }
        if (parenDepth === 0) {
          const dest = parseMarkdownImageDestination(text.slice(j + 1, k - 1));
          if (dest) {
            images.push({ alt, src: dest.src, title: dest.title });
          }
          i = k;
          continue;
        }
      }
    }
    i += 1;
  }

  return images;
}
