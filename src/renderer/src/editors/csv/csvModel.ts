export type CsvDelimiter = "," | "\t" | ";" | "|";

export type CsvLineEnding = "\n" | "\r\n";

export interface CsvDocument {
  rows: string[][];
  columnCount: number;
  delimiter: CsvDelimiter;
  lineEnding: CsvLineEnding;
  hasBom: boolean;
  trailingNewline: boolean;
}

export interface CsvSortState {
  col: number;
  direction: "asc" | "desc";
}

export interface CsvDelimiterOption {
  value: CsvDelimiter;
  label: string;
  shortLabel: string;
}

export const CSV_DELIMITER_OPTIONS: readonly CsvDelimiterOption[] = [
  { value: ",", label: "Comma (,)", shortLabel: "," },
  { value: "\t", label: "Tab (⇥)", shortLabel: "Tab" },
  { value: ";", label: "Semicolon (;)", shortLabel: ";" },
  { value: "|", label: "Pipe (|)", shortLabel: "|" },
];

const CANDIDATE_DELIMITERS: readonly CsvDelimiter[] = [",", "\t", ";", "|"];
const NUMERIC_RE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

export function getColumnLabel(index: number): string {
  let n = index;
  let label = "";
  while (n >= 0) {
    label = String.fromCharCode((n % 26) + 65) + label;
    n = Math.floor(n / 26) - 1;
  }
  return label;
}

export function getDelimiterLabel(delimiter: CsvDelimiter): string {
  return (
    CSV_DELIMITER_OPTIONS.find((opt) => opt.value === delimiter)?.label ??
    `Delimiter (${delimiter})`
  );
}

/**
 * Detect the most likely field delimiter by sampling up to 25 logical lines
 * outside double-quoted regions. `.tsv` files always default to tab.
 */
export function detectDelimiter(
  rawText: string,
  fileName?: string,
): CsvDelimiter {
  if (fileName && fileName.toLowerCase().endsWith(".tsv")) {
    return "\t";
  }

  const text = rawText.startsWith("\uFEFF") ? rawText.slice(1) : rawText;
  if (!text) return ",";

  const maxLines = 25;
  const countsByDelim = new Map<CsvDelimiter, number[]>();
  for (const delim of CANDIDATE_DELIMITERS) {
    countsByDelim.set(delim, []);
  }

  let inQuotes = false;
  let lineHasContent = false;
  let lineCounts: Record<CsvDelimiter, number> = {
    ",": 0,
    "\t": 0,
    ";": 0,
    "|": 0,
  };
  let sampledLines = 0;

  const flushLine = () => {
    if (!lineHasContent) return;
    for (const delim of CANDIDATE_DELIMITERS) {
      countsByDelim.get(delim)!.push(lineCounts[delim]);
    }
    sampledLines += 1;
    lineHasContent = false;
    lineCounts = { ",": 0, "\t": 0, ";": 0, "|": 0 };
  };

  for (let i = 0; i < text.length && sampledLines < maxLines; i += 1) {
    const ch = text[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          i += 1;
        } else {
          inQuotes = false;
        }
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
      lineHasContent = true;
      continue;
    }

    if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && text[i + 1] === "\n") {
        i += 1;
      }
      flushLine();
      continue;
    }

    if (ch !== " ") {
      lineHasContent = true;
    }
    if (ch === "," || ch === "\t" || ch === ";" || ch === "|") {
      lineCounts[ch] += 1;
      lineHasContent = true;
    }
  }
  if (sampledLines < maxLines) {
    flushLine();
  }

  if (sampledLines === 0) return ",";

  let bestDelim: CsvDelimiter = ",";
  let bestScore = 0;

  for (const delim of CANDIDATE_DELIMITERS) {
    const counts = countsByDelim.get(delim)!;
    const nonZero = counts.filter((c) => c > 0);
    if (nonZero.length === 0) continue;

    const total = nonZero.reduce((sum, c) => sum + c, 0);
    const mean = total / counts.length;
    const freqMap = new Map<number, number>();
    for (const c of nonZero) {
      freqMap.set(c, (freqMap.get(c) ?? 0) + 1);
    }
    let modalCount = 0;
    for (const freq of freqMap.values()) {
      if (freq > modalCount) modalCount = freq;
    }

    // Consistency across lines outweighs raw count so stray commas inside
    // semicolon-delimited text don't beat a consistent delimiter.
    const consistency = modalCount / counts.length;
    const coverage = nonZero.length / counts.length;
    const score =
      counts.length === 1
        ? total
        : consistency * coverage * (10 + Math.min(mean, 20));

    if (score > bestScore) {
      bestScore = score;
      bestDelim = delim;
    }
  }

  return bestDelim;
}

function detectLineEnding(text: string): CsvLineEnding {
  const crlfIdx = text.indexOf("\r\n");
  if (crlfIdx !== -1) return "\r\n";
  return "\n";
}

/**
 * Parse RFC 4180 CSV/TSV text into a structured `CsvDocument`.
 */
export function parseCsv(
  rawText: string,
  options?: {
    delimiter?: CsvDelimiter;
    fileName?: string;
  },
): CsvDocument {
  const hasBom = rawText.startsWith("\uFEFF");
  const text = hasBom ? rawText.slice(1) : rawText;
  const lineEnding = detectLineEnding(text);
  const delimiter =
    options?.delimiter ?? detectDelimiter(text, options?.fileName);

  if (text.length === 0) {
    return {
      rows: [],
      columnCount: 0,
      delimiter,
      lineEnding,
      hasBom,
      trailingNewline: false,
    };
  }

  const trailingNewline = text.endsWith("\n") || text.endsWith("\r");
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  let fieldStart = true;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;

    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (fieldStart && ch === '"') {
      inQuotes = true;
      fieldStart = false;
      continue;
    }

    if (ch === delimiter) {
      row.push(field);
      field = "";
      fieldStart = true;
      continue;
    }

    if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && text[i + 1] === "\n") {
        i += 1;
      }
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
      fieldStart = true;
      continue;
    }

    field += ch;
    fieldStart = false;
  }

  // Push final row unless the file ended cleanly right after a line break
  if (!fieldStart || row.length > 0 || field.length > 0) {
    row.push(field);
    rows.push(row);
  }

  let columnCount = 0;
  for (const r of rows) {
    if (r.length > columnCount) columnCount = r.length;
  }

  return {
    rows,
    columnCount,
    delimiter,
    lineEnding,
    hasBom,
    trailingNewline,
  };
}

export function serializeCsvField(
  value: string,
  delimiter: CsvDelimiter,
): string {
  if (
    value.includes(delimiter) ||
    value.includes('"') ||
    value.includes("\n") ||
    value.includes("\r")
  ) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
}

export function serializeCsv(doc: CsvDocument): string {
  const prefix = doc.hasBom ? "\uFEFF" : "";
  if (doc.rows.length === 0) {
    return prefix;
  }

  const lines = doc.rows.map((row) =>
    row
      .map((cell) => serializeCsvField(cell, doc.delimiter))
      .join(doc.delimiter),
  );
  const body = lines.join(doc.lineEnding);
  return `${prefix}${body}${doc.trailingNewline ? doc.lineEnding : ""}`;
}

export function isNumericValue(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  if (!NUMERIC_RE.test(trimmed)) return false;
  return Number.isFinite(Number(trimmed));
}

export function detectNumericColumns(
  rows: readonly (readonly string[])[],
  startRow: number,
  columnCount: number,
): boolean[] {
  const result = new Array<boolean>(columnCount).fill(false);
  const sampleEnd = Math.min(rows.length, startRow + 200);

  for (let col = 0; col < columnCount; col += 1) {
    let nonEmpty = 0;
    let numeric = 0;
    for (let r = startRow; r < sampleEnd; r += 1) {
      const cell = rows[r]?.[col] ?? "";
      if (!cell.trim()) continue;
      nonEmpty += 1;
      if (isNumericValue(cell)) numeric += 1;
    }
    result[col] = nonEmpty > 0 && numeric / nonEmpty >= 0.85;
  }

  return result;
}

function measureVisualLength(text: string): number {
  const firstLine = text.split(/\r?\n/, 1)[0] ?? "";
  let units = 0;
  for (let i = 0; i < firstLine.length; i += 1) {
    const code = firstLine.charCodeAt(i);
    // Treat CJK / full-width characters as ~1.75 Latin chars
    units += code > 0x2e7f ? 1.75 : 1;
  }
  return units;
}

export function estimateColumnWidths(
  rows: readonly (readonly string[])[],
  columnCount: number,
  hasHeader: boolean,
): number[] {
  const MIN_WIDTH = 88;
  const MAX_WIDTH = 320;
  const sampleEnd = Math.min(rows.length, 200);
  const widths = new Array<number>(columnCount).fill(MIN_WIDTH);

  for (let col = 0; col < columnCount; col += 1) {
    let maxUnits = hasHeader ? 4 : getColumnLabel(col).length + 2;
    for (let r = 0; r < sampleEnd; r += 1) {
      const cell = rows[r]?.[col] ?? "";
      const len = measureVisualLength(cell);
      if (len > maxUnits) maxUnits = len;
    }
    const px = Math.round(maxUnits * 7.6 + 34);
    widths[col] = Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, px));
  }

  return widths;
}

/**
 * Compute visible data row indices (referencing `rows`), applying optional
 * substring filtering and column sorting.
 */
export function buildViewRowIndices(
  rows: readonly (readonly string[])[],
  options: {
    hasHeader: boolean;
    filter: string;
    sort: CsvSortState | null;
  },
): number[] {
  const startRow = options.hasHeader && rows.length > 0 ? 1 : 0;
  const query = options.filter.trim().toLowerCase();
  const indices: number[] = [];

  for (let i = startRow; i < rows.length; i += 1) {
    if (query) {
      const row = rows[i]!;
      let matched = false;
      for (let c = 0; c < row.length; c += 1) {
        if (row[c]!.toLowerCase().includes(query)) {
          matched = true;
          break;
        }
      }
      if (!matched) continue;
    }
    indices.push(i);
  }

  const sort = options.sort;
  if (sort) {
    const { col, direction } = sort;
    const mult = direction === "asc" ? 1 : -1;
    indices.sort((aIdx, bIdx) => {
      const aVal = (rows[aIdx]?.[col] ?? "").trim();
      const bVal = (rows[bIdx]?.[col] ?? "").trim();
      const aEmpty = aVal.length === 0;
      const bEmpty = bVal.length === 0;
      if (aEmpty && bEmpty) return aIdx - bIdx;
      // Keep empty values at the bottom regardless of sort direction
      if (aEmpty) return 1;
      if (bEmpty) return -1;

      if (isNumericValue(aVal) && isNumericValue(bVal)) {
        const diff = Number(aVal) - Number(bVal);
        if (diff !== 0) return diff * mult;
        return aIdx - bIdx;
      }

      const cmp = aVal.localeCompare(bVal, undefined, {
        sensitivity: "base",
        numeric: true,
      });
      if (cmp !== 0) return cmp * mult;
      return aIdx - bIdx;
    });
  }

  return indices;
}

function recomputeColumnCount(rows: readonly (readonly string[])[]): number {
  let max = 0;
  for (const r of rows) {
    if (r.length > max) max = r.length;
  }
  return max;
}

export function updateCsvCell(
  doc: CsvDocument,
  rowIdx: number,
  colIdx: number,
  value: string,
): CsvDocument {
  if (rowIdx < 0 || colIdx < 0) return doc;
  const rows = doc.rows.map((r) => [...r]);
  while (rows.length <= rowIdx) {
    rows.push(
      new Array<string>(Math.max(doc.columnCount, colIdx + 1)).fill(""),
    );
  }
  const targetRow = rows[rowIdx]!;
  while (targetRow.length <= colIdx) {
    targetRow.push("");
  }
  targetRow[colIdx] = value;
  return {
    ...doc,
    rows,
    columnCount: recomputeColumnCount(rows),
  };
}

export function insertCsvRow(doc: CsvDocument, atRowIdx: number): CsvDocument {
  const clamped = Math.max(0, Math.min(doc.rows.length, atRowIdx));
  const cols = Math.max(1, doc.columnCount);
  const newRow = new Array<string>(cols).fill("");
  const rows = doc.rows.map((r) => [...r]);
  rows.splice(clamped, 0, newRow);
  return {
    ...doc,
    rows,
    columnCount: recomputeColumnCount(rows),
  };
}

export function deleteCsvRow(doc: CsvDocument, rowIdx: number): CsvDocument {
  if (rowIdx < 0 || rowIdx >= doc.rows.length) return doc;
  const rows = doc.rows.filter((_, idx) => idx !== rowIdx).map((r) => [...r]);
  return {
    ...doc,
    rows,
    columnCount: recomputeColumnCount(rows),
  };
}

export function insertCsvColumn(
  doc: CsvDocument,
  atColIdx: number,
  options?: { headerName?: string; hasHeader?: boolean },
): CsvDocument {
  const cols = Math.max(0, doc.columnCount);
  const clamped = Math.max(0, Math.min(cols, atColIdx));

  if (doc.rows.length === 0) {
    const firstVal = options?.headerName ?? "Column 1";
    return {
      ...doc,
      rows: [[firstVal]],
      columnCount: 1,
    };
  }

  const rows = doc.rows.map((r, rIdx) => {
    const next = [...r];
    while (next.length < clamped) {
      next.push("");
    }
    const val =
      rIdx === 0 && options?.hasHeader ? (options.headerName ?? "") : "";
    next.splice(clamped, 0, val);
    return next;
  });

  return {
    ...doc,
    rows,
    columnCount: recomputeColumnCount(rows),
  };
}

export function deleteCsvColumn(doc: CsvDocument, colIdx: number): CsvDocument {
  if (colIdx < 0 || colIdx >= doc.columnCount) return doc;
  const rows = doc.rows.map((r) => {
    if (colIdx >= r.length) return [...r];
    const next = [...r];
    next.splice(colIdx, 1);
    return next;
  });
  const nextColCount = recomputeColumnCount(rows);
  return {
    ...doc,
    rows: nextColCount === 0 ? [] : rows,
    columnCount: nextColCount,
  };
}
