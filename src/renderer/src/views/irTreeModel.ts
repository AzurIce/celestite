import type { LspDiagnostic } from "../../../shared/lsp";
import { getFileExtension, noteExtensions } from "../../../shared/languages";
import type {
  EditorDecor,
  EditorDocument,
  PreviewWidgetsOutput,
  RenderedPreviewWidgetItem,
  WidgetSlot,
  WidgetSlotKind,
} from "../notist/types";

export interface SourceLineCol {
  /** 1-based line number */
  line: number;
  /** 1-based UTF-16 column */
  column: number;
}

export interface IrSourceRange {
  /** UTF-16 start offset in document (CM6 / LSP / editorDecor) */
  utf16From: number;
  /** UTF-16 end offset in document (CM6 / LSP / editorDecor) */
  utf16To: number;
  /** UTF-8 byte start offset in document (Notist AST / Lowered / Evaluated) */
  utf8Start: number;
  /** UTF-8 byte end offset in document (Notist AST / Lowered / Evaluated) */
  utf8End: number;
  /** 1-based inclusive start line */
  startLine: number;
  /** 1-based UTF-16 start column */
  startColumn: number;
  /** 1-based end line */
  endLine: number;
  /** 1-based UTF-16 end column */
  endColumn: number;
  /** 1-based display end line (trims trailing line break on block spans) */
  displayEndLine: number;
  /** UTF-16 end offset for visual highlight (trims trailing `\r?\n`) */
  highlightUtf16To: number;
  /** 1-based highlight end line */
  highlightEndLine: number;
  /** 1-based UTF-16 highlight end column */
  highlightEndColumn: number;
}

export interface LeadingWhitespaceInfo {
  /** Number of leading whitespace characters (spaces/tabs) before offset on its line */
  count: number;
  /** CommonMark visual column width of those leading whitespace characters (4-col tabs) */
  cols: number;
  /** True when every character from line start up to `utf16Offset` is space or tab */
  allWhitespaceBefore: boolean;
  /** UTF-16 start offset of the line */
  lineFromUtf16: number;
  /** UTF-16 end offset of the line (excluding `\r?\n`) */
  lineToUtf16: number;
}

export interface SourceOffsetIndex {
  readonly text: string;
  readonly totalUtf16: number;
  readonly totalUtf8: number;
  readonly lineCount: number;
  utf8ToUtf16(byteOffset: number): number;
  utf16ToUtf8(utf16Offset: number): number;
  utf16ToLineCol(utf16Offset: number): SourceLineCol;
  utf8ToLineCol(byteOffset: number): SourceLineCol;
  lineColToUtf16(line: number, column: number): number;
  lineColToUtf8(line: number, column: number): number;
  utf8SpanToSourceRange(startByte: number, endByte: number): IrSourceRange;
  utf16SpanToSourceRange(fromUtf16: number, toUtf16: number): IrSourceRange;
  leadingWhitespaceBefore(utf16Offset: number): LeadingWhitespaceInfo;
  sliceUtf16(from: number, to: number): string;
}

/**
 * Builds a fast, exact bidirectional offset index between UTF-8 byte offsets
 * (used by Notist AST / Lowered / Evaluated IR spans), UTF-16 code-unit offsets
 * (used by CM6, LSP, `editorDecor`, and `evalWidgets`), and 1-based line/column.
 */
export function createSourceOffsetIndex(text: string): SourceOffsetIndex {
  const len = text.length;
  const utf16ToUtf8Map = new Uint32Array(len + 1);
  const lineStarts: number[] = [0];

  let bytePos = 0;
  let i = 0;
  while (i < len) {
    const code = text.charCodeAt(i);
    if (code === 0x0a) {
      utf16ToUtf8Map[i] = bytePos;
      bytePos += 1;
      i += 1;
      lineStarts.push(i);
      continue;
    }
    if (code <= 0x7f) {
      utf16ToUtf8Map[i] = bytePos;
      bytePos += 1;
      i += 1;
    } else if (code <= 0x7ff) {
      utf16ToUtf8Map[i] = bytePos;
      bytePos += 2;
      i += 1;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < len) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        // Surrogate pair: 2 UTF-16 code units -> 4 UTF-8 bytes
        utf16ToUtf8Map[i] = bytePos;
        utf16ToUtf8Map[i + 1] = bytePos;
        bytePos += 4;
        i += 2;
      } else {
        // Lone high surrogate encodes as U+FFFD (3 UTF-8 bytes)
        utf16ToUtf8Map[i] = bytePos;
        bytePos += 3;
        i += 1;
      }
    } else {
      // BMP 3-byte UTF-8 (including CJK & punctuation) or lone low surrogate
      utf16ToUtf8Map[i] = bytePos;
      bytePos += 3;
      i += 1;
    }
  }
  utf16ToUtf8Map[len] = bytePos;

  const totalUtf8 = bytePos;
  const lineCount = lineStarts.length;

  const clampUtf16 = (offset: number): number => {
    if (!Number.isFinite(offset) || offset <= 0) return 0;
    if (offset >= len) return len;
    return Math.floor(offset);
  };

  const clampUtf8 = (byteOffset: number): number => {
    if (!Number.isFinite(byteOffset) || byteOffset <= 0) return 0;
    if (byteOffset >= totalUtf8) return totalUtf8;
    return Math.floor(byteOffset);
  };

  const utf8ToUtf16 = (byteOffset: number): number => {
    const target = clampUtf8(byteOffset);
    if (target === 0) return 0;
    if (target === totalUtf8) return len;

    // Binary search for smallest index `lo` with `utf16ToUtf8Map[lo] >= target`
    let lo = 0;
    let hi = len;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (utf16ToUtf8Map[mid]! < target) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }

    if (utf16ToUtf8Map[lo] === target) {
      return lo;
    }

    // `target` landed inside a multi-byte UTF-8 sequence; snap to start of that char
    let k = Math.max(0, lo - 1);
    while (k > 0 && utf16ToUtf8Map[k - 1] === utf16ToUtf8Map[k]) {
      k -= 1;
    }
    return k;
  };

  const utf16ToUtf8 = (utf16Offset: number): number => {
    return utf16ToUtf8Map[clampUtf16(utf16Offset)]!;
  };

  const utf16ToLineCol = (utf16Offset: number): SourceLineCol => {
    const pos = clampUtf16(utf16Offset);
    // Binary search for largest line index with `lineStarts[lo] <= pos`
    let lo = 0;
    let hi = lineCount - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >>> 1;
      if (lineStarts[mid]! <= pos) {
        lo = mid;
      } else {
        hi = mid - 1;
      }
    }
    return {
      line: lo + 1,
      column: pos - lineStarts[lo]! + 1,
    };
  };

  const utf8ToLineCol = (byteOffset: number): SourceLineCol => {
    return utf16ToLineCol(utf8ToUtf16(byteOffset));
  };

  const getLineBounds = (line1Based: number): { from: number; to: number } => {
    const idx = Math.max(
      0,
      Math.min(Math.floor(line1Based) - 1, lineCount - 1),
    );
    const from = lineStarts[idx]!;
    let to = idx + 1 < lineCount ? lineStarts[idx + 1]! - 1 : len;
    if (to > from && text.charCodeAt(to - 1) === 0x0d) {
      to -= 1;
    }
    return { from, to };
  };

  const lineColToUtf16 = (line: number, column: number): number => {
    const { from, to } = getLineBounds(line);
    const colOffset = Math.max(0, Math.floor(column) - 1);
    return Math.min(to, from + colOffset);
  };

  const lineColToUtf8 = (line: number, column: number): number => {
    return utf16ToUtf8(lineColToUtf16(line, column));
  };

  const buildSourceRange = (
    utf16From: number,
    utf16To: number,
    utf8Start: number,
    utf8End: number,
  ): IrSourceRange => {
    const startLC = utf16ToLineCol(utf16From);
    const endLC = utf16ToLineCol(utf16To);

    let highlightTo = utf16To;
    // If a span ends with a newline + optional blank lines / indentation
    // (common in Notist block spans reaching the start of the next block),
    // trim that trailing inter-block whitespace for visual highlight & displayEndLine
    // while keeping raw `utf16To` / `utf8End` exact.
    let probe = highlightTo;
    let sawNewline = false;
    while (probe > utf16From) {
      const ch = text.charCodeAt(probe - 1);
      if (ch === 0x0a || ch === 0x0d) {
        sawNewline = true;
        probe -= 1;
      } else if (ch === 0x20 || ch === 0x09) {
        probe -= 1;
      } else {
        break;
      }
    }
    if (sawNewline && probe > utf16From) {
      highlightTo = probe;
    }
    const highlightEndLC = utf16ToLineCol(highlightTo);
    const displayEndLine =
      highlightTo > utf16From
        ? utf16ToLineCol(highlightTo - 1).line
        : startLC.line;

    return {
      utf16From,
      utf16To,
      utf8Start,
      utf8End,
      startLine: startLC.line,
      startColumn: startLC.column,
      endLine: endLC.line,
      endColumn: endLC.column,
      displayEndLine: Math.max(startLC.line, displayEndLine),
      highlightUtf16To: highlightTo,
      highlightEndLine: highlightEndLC.line,
      highlightEndColumn: highlightEndLC.column,
    };
  };

  const utf8SpanToSourceRange = (
    startByte: number,
    endByte: number,
  ): IrSourceRange => {
    const sByte = clampUtf8(Math.min(startByte, endByte));
    const eByte = clampUtf8(Math.max(startByte, endByte));
    const from16 = utf8ToUtf16(sByte);
    const to16 = Math.max(from16, utf8ToUtf16(eByte));
    return buildSourceRange(from16, to16, sByte, eByte);
  };

  const utf16SpanToSourceRange = (
    fromUtf16: number,
    toUtf16: number,
  ): IrSourceRange => {
    const f = clampUtf16(Math.min(fromUtf16, toUtf16));
    const t = clampUtf16(Math.max(fromUtf16, toUtf16));
    return buildSourceRange(f, t, utf16ToUtf8(f), utf16ToUtf8(t));
  };

  const leadingWhitespaceBefore = (
    utf16Offset: number,
  ): LeadingWhitespaceInfo => {
    const pos = clampUtf16(utf16Offset);
    const { line } = utf16ToLineCol(pos);
    const { from: lineFromUtf16, to: lineToUtf16 } = getLineBounds(line);

    let count = 0;
    let cols = 0;
    let p = lineFromUtf16;
    while (p < pos) {
      const ch = text.charCodeAt(p);
      if (ch === 0x20) {
        count += 1;
        cols += 1;
        p += 1;
      } else if (ch === 0x09) {
        count += 1;
        cols += 4 - (cols % 4);
        p += 1;
      } else {
        break;
      }
    }
    return {
      count,
      cols,
      allWhitespaceBefore: p === pos,
      lineFromUtf16,
      lineToUtf16,
    };
  };

  const sliceUtf16 = (from: number, to: number): string => {
    const f = clampUtf16(from);
    const t = clampUtf16(to);
    return t > f ? text.slice(f, t) : "";
  };

  return {
    text,
    totalUtf16: len,
    totalUtf8,
    lineCount,
    utf8ToUtf16,
    utf16ToUtf8,
    utf16ToLineCol,
    utf8ToLineCol,
    lineColToUtf16,
    lineColToUtf8,
    utf8SpanToSourceRange,
    utf16SpanToSourceRange,
    leadingWhitespaceBefore,
    sliceUtf16,
  };
}

export type IrBadgeTone =
  "block" | "inline" | "call" | "expr" | "attr" | "meta" | "error" | "warn";

export interface IrTreeNode {
  id: string;
  /** Primary constructor / badge label (e.g. "list", "Call", "Paragraph", "list-item") */
  label: string;
  /** Compact single-line summary attributes (e.g. "ordered=false", "fn=components::quality_utility_curve") */
  detail?: string;
  /** Short quiet metadata pills (e.g. "D1", "block", "ws=2") */
  tags?: string[];
  tone: IrBadgeTone;
  range: IrSourceRange | null;
  /** Optional structured metadata for hover tooltip & inspection */
  meta?: Record<string, string | number | boolean>;
  children: IrTreeNode[];
}

export interface LoweredTreeResult {
  nodes: IrTreeNode[];
  symbols: Record<string, string>;
}

export interface EvaluatedTreeResult {
  nodes: IrTreeNode[];
  selector?: string;
  matchCount?: number;
}

export interface EditorMapInput {
  index: SourceOffsetIndex;
  editorDoc: EditorDocument | null;
  widgets: PreviewWidgetsOutput | null;
  diagnostics: readonly LspDiagnostic[];
  lineRange?: { startLine: number; endLine: number };
}

export interface QuerySelectorValidation {
  valid: boolean;
  hint?: string;
}

const VALID_SELECTOR_PREFIXES = new Set([
  "id",
  "tag",
  "ctor",
  "function",
  "level",
]);

/**
 * Validates `notist::query` selector syntax (`<id|tag|ctor|function|level>:<value>`).
 * Empty strings are valid (no selector filter).
 */
export function validateQuerySelector(raw: string): QuerySelectorValidation {
  const trimmed = raw.trim();
  if (!trimmed) return { valid: true };
  const colonIdx = trimmed.indexOf(":");
  if (colonIdx <= 0) {
    return {
      valid: false,
      hint: "Expected <id|tag|ctor|function|level>:<value>",
    };
  }
  const prefix = trimmed.slice(0, colonIdx).trim();
  const value = trimmed.slice(colonIdx + 1).trim();
  if (!VALID_SELECTOR_PREFIXES.has(prefix) || !value) {
    return {
      valid: false,
      hint: "Expected <id|tag|ctor|function|level>:<value>",
    };
  }
  return { valid: true };
}

const INSPECTABLE_EXTENSIONS = new Set([...noteExtensions, "not"]);

export function isNotistInspectablePath(
  relPath: string | null | undefined,
): boolean {
  if (!relPath) return false;
  const ext = getFileExtension(relPath);
  return INSPECTABLE_EXTENSIONS.has(ext);
}

export function formatLineRange(range: IrSourceRange | null): string {
  if (!range) return "";
  if (range.startLine === range.displayEndLine) {
    return `L${range.startLine}`;
  }
  return `L${range.startLine}-L${range.displayEndLine}`;
}

export function formatEvaluatedFunctionName(fnName: string): string {
  const trimmed = fnName.trim();
  if (!trimmed) return "";
  const sepIdx = trimmed.lastIndexOf("::");
  if (sepIdx === -1) return trimmed;
  const fnPart = trimmed.slice(sepIdx + 2);
  const modPart = trimmed.slice(0, sepIdx);
  // Extract concise module segment from paths like:
  // "path+__Notist/components#lib.not" -> "components"
  // "git+https://github.com/AzurIce/notist-components#typst/lib.not" -> "typst"
  const hashIdx = modPart.lastIndexOf("#");
  const afterHash = hashIdx >= 0 ? modPart.slice(hashIdx + 1) : modPart;
  const cleanedAfter = afterHash
    .replace(/\.not$/i, "")
    .replace(/(?:^|\/)lib$/i, "");
  if (cleanedAfter) {
    const seg = cleanedAfter.split("/").filter(Boolean).pop();
    if (seg) return `${seg}::${fnPart}`;
  }
  if (hashIdx >= 0) {
    const beforeHash = modPart.slice(0, hashIdx);
    const seg = beforeHash
      .replace(/^[a-z]+\+/i, "")
      .split("/")
      .filter(Boolean)
      .pop();
    if (seg) return `${seg}::${fnPart}`;
  }
  return fnPart;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

function extractByteSpan(
  v: unknown,
  index: SourceOffsetIndex,
): IrSourceRange | null {
  if (!isRecord(v)) return null;
  const start = v.start;
  const end = v.end;
  if (typeof start === "number" && typeof end === "number") {
    return index.utf8SpanToSourceRange(start, end);
  }
  return null;
}

function unionRanges(
  ranges: readonly (IrSourceRange | null)[],
  index: SourceOffsetIndex,
): IrSourceRange | null {
  let minByte = Infinity;
  let maxByte = -Infinity;
  for (const r of ranges) {
    if (!r) continue;
    if (r.utf8Start < minByte) minByte = r.utf8Start;
    if (r.utf8End > maxByte) maxByte = r.utf8End;
  }
  if (!Number.isFinite(minByte) || !Number.isFinite(maxByte)) return null;
  return index.utf8SpanToSourceRange(minByte, maxByte);
}

function truncateText(raw: string, maxLen = 44): string {
  const singleLine = raw.replace(/\r?\n/g, "↵").replace(/\s+/g, " ");
  if (singleLine.length <= maxLen) return singleLine;
  return `${singleLine.slice(0, maxLen - 1)}…`;
}

function formatQuoted(raw: string, maxLen = 40): string {
  return `"${truncateText(raw, maxLen)}"`;
}

function formatCompactScalar(v: unknown): string {
  if (typeof v === "string") return formatQuoted(v, 30);
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  if (v === null) return "null";
  if (Array.isArray(v)) return `[${v.length}]`;
  if (isRecord(v)) {
    const keys = Object.keys(v);
    if (keys.length === 1) {
      const k = keys[0]!;
      const inner = v[k];
      if (k === "String" && typeof inner === "string") {
        return formatQuoted(inner, 30);
      }
      if (
        (k === "Int" || k === "Float" || k === "Bool") &&
        (typeof inner === "number" || typeof inner === "boolean")
      ) {
        return String(inner);
      }
      if (k === "Null") return "null";
      if (k === "List" && Array.isArray(inner)) return `[${inner.length}]`;
      if (k === "Name" && typeof inner === "string") return inner;
    }
    return `{${keys.length}}`;
  }
  return "";
}

function summarizeAstExpr(expr: unknown): string {
  if (!isRecord(expr)) return formatCompactScalar(expr);
  const kind = isRecord(expr.kind) ? expr.kind : expr;
  if (typeof kind.Name === "string") return kind.Name;
  if (typeof kind.Ident === "string") return kind.Ident;
  if (typeof kind.String === "string") return formatQuoted(kind.String, 26);
  if (typeof kind.Int === "number" || typeof kind.Float === "number") {
    return String(kind.Int ?? kind.Float);
  }
  if (typeof kind.Bool === "boolean") return String(kind.Bool);

  if (Array.isArray(kind.MethodCall)) {
    const [recv, method, args] = kind.MethodCall;
    const recvStr = summarizeAstExpr(recv);
    const methodStr = typeof method === "string" ? method : "?";
    const argCount = Array.isArray(args) ? args.length : 0;
    const argsStr = argCount > 0 ? `(${argCount})` : "()";
    return recvStr
      ? `${recvStr}.${methodStr}${argsStr}`
      : `${methodStr}${argsStr}`;
  }
  if (Array.isArray(kind.Call)) {
    const [callee, args] = kind.Call;
    const calleeStr = summarizeAstExpr(callee);
    const argCount = Array.isArray(args) ? args.length : 0;
    return `${calleeStr}(${argCount > 0 ? argCount : ""})`;
  }
  if (Array.isArray(kind.Field)) {
    const [recv, field] = kind.Field;
    return `${summarizeAstExpr(recv)}.${String(field)}`;
  }
  const firstKey = Object.keys(kind)[0];
  return firstKey ?? "Expr";
}

function normalizeAstInline(
  raw: unknown,
  path: string,
  index: SourceOffsetIndex,
): IrTreeNode {
  if (!isRecord(raw)) {
    return {
      id: path,
      label: "Inline",
      detail: formatCompactScalar(raw),
      tone: "inline",
      range: null,
      children: [],
    };
  }
  const variant = Object.keys(raw)[0] ?? "Inline";
  const payload = raw[variant];

  if (Array.isArray(payload)) {
    const lastSpan = extractByteSpan(payload[payload.length - 1], index);
    if (
      (variant === "Text" ||
        variant === "Math" ||
        variant === "Code" ||
        variant === "Raw") &&
      typeof payload[0] === "string"
    ) {
      return {
        id: path,
        label: variant,
        detail: formatQuoted(payload[0]),
        tone: variant === "Math" ? "call" : "inline",
        range: lastSpan,
        children: [],
      };
    }
    if (
      (variant === "Strong" ||
        variant === "Emph" ||
        variant === "Strike" ||
        variant === "Underline") &&
      Array.isArray(payload[0])
    ) {
      const children = payload[0].map((child, i) =>
        normalizeAstInline(child, `${path}/${i}`, index),
      );
      return {
        id: path,
        label: variant,
        tone: "inline",
        range:
          lastSpan ??
          unionRanges(
            children.map((c) => c.range),
            index,
          ),
        children,
      };
    }
    if (variant === "Expr") {
      const exprNode = payload[0];
      const exprSpan = isRecord(exprNode)
        ? extractByteSpan(exprNode.span, index)
        : null;
      return {
        id: path,
        label: "Expr",
        detail: summarizeAstExpr(exprNode),
        tone: "expr",
        range: lastSpan ?? exprSpan,
        children: [],
      };
    }
    if (variant === "Link" || variant === "Image") {
      const inlines = Array.isArray(payload[0]) ? payload[0] : [];
      const target = typeof payload[1] === "string" ? payload[1] : "";
      const children = inlines.map((c, i) =>
        normalizeAstInline(c, `${path}/${i}`, index),
      );
      return {
        id: path,
        label: variant,
        detail: target ? truncateText(target, 38) : undefined,
        tone: "inline",
        range:
          lastSpan ??
          unionRanges(
            children.map((c) => c.range),
            index,
          ),
        children,
      };
    }
    return {
      id: path,
      label: variant,
      detail: formatCompactScalar(payload[0]),
      tone: "inline",
      range: lastSpan,
      children: [],
    };
  }

  if (isRecord(payload)) {
    const span = extractByteSpan(payload.span, index);
    const inlines = Array.isArray(payload.inlines)
      ? payload.inlines.map((c, i) =>
          normalizeAstInline(c, `${path}/${i}`, index),
        )
      : [];
    const detail =
      variant === "Expr" && payload.expr
        ? summarizeAstExpr(payload.expr)
        : typeof payload.text === "string"
          ? formatQuoted(payload.text)
          : typeof payload.url === "string"
            ? truncateText(payload.url, 38)
            : undefined;
    return {
      id: path,
      label: variant,
      detail,
      tone: variant === "Expr" ? "expr" : "inline",
      range:
        span ??
        unionRanges(
          inlines.map((c) => c.range),
          index,
        ),
      children: inlines,
    };
  }

  return {
    id: path,
    label: variant,
    tone: "inline",
    range: null,
    children: [],
  };
}

function normalizeAstAttr(
  attr: unknown,
  id: string,
  index: SourceOffsetIndex,
  fallbackIndex: number,
): IrTreeNode {
  if (!isRecord(attr)) {
    return {
      id,
      label: "Attr",
      detail: formatCompactScalar(attr) || `attr[${fallbackIndex}]`,
      tone: "attr",
      range: null,
      children: [],
    };
  }

  let detail: string | undefined;
  let span = extractByteSpan(attr.span, index);

  if (typeof attr.name === "string" && attr.name) {
    detail = attr.name;
  } else if (Array.isArray(attr.path)) {
    const joined = attr.path
      .filter((seg): seg is string => typeof seg === "string" && seg.length > 0)
      .join("::");
    if (joined) detail = joined;
  } else if (attr.expr !== undefined) {
    const summarized = summarizeAstExpr(attr.expr);
    if (summarized) detail = summarized;
    if (!span && isRecord(attr.expr)) {
      span = extractByteSpan(attr.expr.span, index);
    }
  } else {
    const keys = Object.keys(attr);
    if (keys.length === 1) {
      const variant = keys[0]!;
      const payload = attr[variant];
      if (Array.isArray(payload)) {
        if (!span) {
          span = extractByteSpan(payload[payload.length - 1], index);
        }
        const first = payload[0];
        if (variant === "Id" && typeof first === "string") {
          detail = `#${first}`;
        } else if (variant === "Class" && typeof first === "string") {
          detail = `.${first}`;
        } else if (variant === "Tag" && typeof first === "string") {
          detail = `@${first}`;
        } else if (typeof first === "string" && first) {
          detail = first;
        } else if (first !== undefined) {
          detail = `${variant}(${summarizeAstExpr(first)})`;
        } else {
          detail = variant;
        }
      } else if (isRecord(payload)) {
        if (!span) {
          span = extractByteSpan(payload.span, index);
        }
        if (typeof payload.name === "string" && payload.name) {
          detail = payload.name;
        } else if (payload.expr !== undefined) {
          detail = summarizeAstExpr(payload.expr);
        } else {
          detail = variant;
        }
      } else if (typeof payload === "string" && payload) {
        detail = payload;
      } else {
        detail = variant;
      }
    }
  }

  return {
    id,
    label: "Attr",
    detail: detail ?? `attr[${fallbackIndex}]`,
    tone: "attr",
    range: span,
    children: [],
  };
}

function formatAstAttrInlineTag(attrNode: IrTreeNode): string {
  const raw = attrNode.detail ?? "Attr";
  return /^[#.@]/.test(raw) ? raw : `@${raw}`;
}

function normalizeAstBlock(
  raw: unknown,
  path: string,
  index: SourceOffsetIndex,
): IrTreeNode {
  if (!isRecord(raw)) {
    return {
      id: path,
      label: "Block",
      detail: formatCompactScalar(raw),
      tone: "block",
      range: null,
      children: [],
    };
  }

  const variant = Object.keys(raw)[0] ?? "Block";
  const payload = raw[variant];

  if (isRecord(payload)) {
    const span = extractByteSpan(payload.span, index);

    if (variant === "List" && Array.isArray(payload.items)) {
      const ordered = Boolean(payload.ordered);
      const start = typeof payload.start === "number" ? payload.start : 1;
      const children: IrTreeNode[] = payload.items.map((itemRaw, idx) => {
        // New Notist AST: first-class `ListItemPiece { attrs, blocks, span }`
        if (isRecord(itemRaw) && Array.isArray(itemRaw.blocks)) {
          const itemSpan = extractByteSpan(itemRaw.span, index);
          const rawAttrs = Array.isArray(itemRaw.attrs) ? itemRaw.attrs : [];
          const attrNodes = rawAttrs.map((attr, aIdx) =>
            normalizeAstAttr(
              attr,
              `${path}/item-${idx}/attr-${aIdx}`,
              index,
              aIdx,
            ),
          );
          const blockNodes = itemRaw.blocks.map((blk, bIdx) =>
            normalizeAstBlock(blk, `${path}/item-${idx}/${bIdx}`, index),
          );
          const itemChildren = [...attrNodes, ...blockNodes];
          const itemDetailParts: string[] = [];
          if (attrNodes.length > 0) {
            itemDetailParts.push(
              attrNodes.map(formatAstAttrInlineTag).join(" "),
            );
          }
          itemDetailParts.push(
            `${blockNodes.length} block${blockNodes.length === 1 ? "" : "s"}`,
          );
          return {
            id: `${path}/item-${idx}`,
            label: "ListItem",
            tags: [`#${idx}`],
            detail: itemDetailParts.join(" · "),
            tone: "block" as const,
            range:
              itemSpan ??
              unionRanges(
                itemChildren.map((c) => c.range),
                index,
              ),
            meta: {
              index: idx,
              blockCount: blockNodes.length,
              ...(attrNodes.length > 0 ? { attrCount: attrNodes.length } : {}),
            },
            children: itemChildren,
          };
        }

        // Legacy Notist AST: bare `BlockPiece[]`
        const itemBlocks = Array.isArray(itemRaw)
          ? itemRaw.map((blk, bIdx) =>
              normalizeAstBlock(blk, `${path}/item-${idx}/${bIdx}`, index),
            )
          : [normalizeAstBlock(itemRaw, `${path}/item-${idx}/0`, index)];
        return {
          id: `${path}/item-${idx}`,
          label: `Item[${idx}]`,
          detail: `${itemBlocks.length} block${itemBlocks.length === 1 ? "" : "s"}`,
          tone: "meta" as const,
          range: unionRanges(
            itemBlocks.map((b) => b.range),
            index,
          ),
          children: itemBlocks,
        };
      });
      const detailParts = [`ordered=${ordered}`];
      if (ordered && start !== 1) detailParts.push(`start=${start}`);
      return {
        id: path,
        label: "List",
        detail: detailParts.join(", "),
        tone: "block",
        range:
          span ??
          unionRanges(
            children.map((c) => c.range),
            index,
          ),
        children,
      };
    }

    if (variant === "Paragraph" && Array.isArray(payload.inlines)) {
      const children = payload.inlines.map((inl, i) =>
        normalizeAstInline(inl, `${path}/${i}`, index),
      );
      return {
        id: path,
        label: "Paragraph",
        tone: "block",
        range:
          span ??
          unionRanges(
            children.map((c) => c.range),
            index,
          ),
        children,
      };
    }

    if (variant === "Heading") {
      const level = typeof payload.level === "number" ? payload.level : 1;
      const children = Array.isArray(payload.inlines)
        ? payload.inlines.map((inl, i) =>
            normalizeAstInline(inl, `${path}/${i}`, index),
          )
        : [];
      return {
        id: path,
        label: "Heading",
        detail: `h${level}`,
        tone: "block",
        range:
          span ??
          unionRanges(
            children.map((c) => c.range),
            index,
          ),
        children,
      };
    }

    if (variant === "Expr") {
      const exprSpan = isRecord(payload.expr)
        ? extractByteSpan(payload.expr.span, index)
        : null;
      return {
        id: path,
        label: "Expr",
        detail: summarizeAstExpr(payload.expr),
        tone: "expr",
        range: span ?? exprSpan,
        children: [],
      };
    }

    if (variant === "Quote" && Array.isArray(payload.blocks)) {
      const children = payload.blocks.map((blk, i) =>
        normalizeAstBlock(blk, `${path}/${i}`, index),
      );
      return {
        id: path,
        label: "Quote",
        tone: "block",
        range:
          span ??
          unionRanges(
            children.map((c) => c.range),
            index,
          ),
        children,
      };
    }

    if (variant === "CodeBlock") {
      const lang = typeof payload.lang === "string" ? payload.lang : "";
      return {
        id: path,
        label: "CodeBlock",
        detail: lang || "plain",
        tone: "block",
        range: span,
        children: [],
      };
    }

    const childBlocks = Array.isArray(payload.blocks)
      ? payload.blocks.map((b, i) =>
          normalizeAstBlock(b, `${path}/${i}`, index),
        )
      : Array.isArray(payload.inlines)
        ? payload.inlines.map((inl, i) =>
            normalizeAstInline(inl, `${path}/${i}`, index),
          )
        : [];
    return {
      id: path,
      label: variant,
      tone: "block",
      range:
        span ??
        unionRanges(
          childBlocks.map((c) => c.range),
          index,
        ),
      children: childBlocks,
    };
  }

  return {
    id: path,
    label: variant,
    detail: formatCompactScalar(payload),
    tone: "block",
    range: null,
    children: [],
  };
}

/**
 * Normalizes `stages.ast` (`{ attrs?, declarations?, blocks? }`) into an `IrTreeNode[]`.
 */
export function buildAstTree(
  astJson: unknown,
  index: SourceOffsetIndex,
): IrTreeNode[] {
  if (!isRecord(astJson)) return [];
  const out: IrTreeNode[] = [];

  if (Array.isArray(astJson.attrs) && astJson.attrs.length > 0) {
    const attrNodes = astJson.attrs.map((attr, idx) =>
      normalizeAstAttr(attr, `ast/attr/${idx}`, index, idx),
    );
    out.push(...attrNodes);
  }

  if (Array.isArray(astJson.declarations) && astJson.declarations.length > 0) {
    for (let i = 0; i < astJson.declarations.length; i++) {
      const decl = astJson.declarations[i];
      if (!isRecord(decl)) continue;
      const variant = Object.keys(decl)[0] ?? "Decl";
      const inner = decl[variant];
      const innerRec = isRecord(inner) ? inner : {};
      const name =
        typeof innerRec.name === "string" ? innerRec.name : undefined;
      const span = extractByteSpan(innerRec.span, index);
      out.push({
        id: `ast/decl/${i}`,
        label: variant,
        detail: name,
        tone: "meta",
        range: span,
        children: [],
      });
    }
  }

  if (Array.isArray(astJson.blocks)) {
    for (let i = 0; i < astJson.blocks.length; i++) {
      out.push(normalizeAstBlock(astJson.blocks[i], `ast/b/${i}`, index));
    }
  }

  return out;
}

const LOWERED_INLINE_BUILTINS = new Set([
  "Text",
  "Strong",
  "Emph",
  "Strike",
  "Underline",
  "Code",
  "Raw",
  "Link",
  "Image",
  "SoftBreak",
  "HardBreak",
  "Math",
]);

function unwrapFragmentItems(
  raw: unknown,
  path: string,
  symbols: Record<string, string>,
  index: SourceOffsetIndex,
): {
  children: IrTreeNode[];
  attrNodes: IrTreeNode[];
  range: IrSourceRange | null;
} | null {
  if (!isRecord(raw)) return null;
  const frag = raw.BlockFragment ?? raw.InlineFragment;
  if (!Array.isArray(frag)) return null;
  const items = Array.isArray(frag[0]) ? frag[0] : [];
  const rawAttrs = Array.isArray(frag[1]) ? frag[1] : [];
  const span = extractByteSpan(frag[2], index);
  const attrNodes = rawAttrs.map((attr, idx) => ({
    ...normalizeLoweredExpr(attr, `${path}/attr-${idx}`, symbols, index),
    tone: "attr" as const,
  }));
  const children = items.map((item, idx) =>
    normalizeLoweredExpr(item, `${path}/${idx}`, symbols, index),
  );
  return {
    children,
    attrNodes,
    range:
      span ??
      unionRanges(
        [...attrNodes.map((a) => a.range), ...children.map((c) => c.range)],
        index,
      ),
  };
}

function summarizeLoweredAttrNode(node: IrTreeNode): string {
  if (node.detail) {
    if (node.detail.startsWith("fn=")) {
      const fnName = node.detail.slice(3).split(" ")[0] ?? "";
      if (fnName) return `@${formatEvaluatedFunctionName(fnName)}`;
    }
    return node.detail;
  }
  return node.label;
}

function normalizeLoweredExpr(
  raw: unknown,
  path: string,
  symbols: Record<string, string>,
  index: SourceOffsetIndex,
): IrTreeNode {
  if (!isRecord(raw)) {
    return {
      id: path,
      label: "Value",
      detail: formatCompactScalar(raw),
      tone: "meta",
      range: null,
      children: [],
    };
  }

  // Call: [callee, args, body, span] (or [callee, args, body, attrs, span])
  if (Array.isArray(raw.Call)) {
    const [callee, argsRaw, bodyRaw] = raw.Call;
    const args = Array.isArray(argsRaw) ? argsRaw : [];
    const spanRaw =
      raw.Call.length >= 5
        ? extractByteSpan(raw.Call[4], index)
          ? raw.Call[4]
          : raw.Call[3]
        : raw.Call[3];
    const callRange = extractByteSpan(spanRaw, index);

    if (isRecord(callee) && Array.isArray(callee.Builtin)) {
      const builtinName = String(callee.Builtin[0] ?? "Builtin");
      const builtinSpan = extractByteSpan(callee.Builtin[1], index);
      const range = callRange ?? builtinSpan;
      const tone: IrBadgeTone = LOWERED_INLINE_BUILTINS.has(builtinName)
        ? "inline"
        : "block";

      // Specialized clean rendering for `List(ordered, start, [ListItem | BlockFragment...])`
      if (builtinName === "List") {
        const ordered =
          isRecord(args[0]) && typeof args[0].Bool === "boolean"
            ? args[0].Bool
            : false;
        const start =
          isRecord(args[1]) && typeof args[1].Int === "number"
            ? args[1].Int
            : 1;
        let listItems: unknown[] =
          isRecord(args[2]) && Array.isArray(args[2].List) ? args[2].List : [];
        if (
          listItems.length === 0 &&
          isRecord(bodyRaw) &&
          Array.isArray(bodyRaw.BlockFragment) &&
          Array.isArray(bodyRaw.BlockFragment[0])
        ) {
          listItems = bodyRaw.BlockFragment[0];
        }
        const children: IrTreeNode[] = listItems.map((itemRaw, idx) => {
          const unwrapped = unwrapFragmentItems(
            itemRaw,
            `${path}/item-${idx}`,
            symbols,
            index,
          );
          if (unwrapped) {
            const itemChildren = [
              ...unwrapped.attrNodes,
              ...unwrapped.children,
            ];
            const detailParts: string[] = [];
            if (unwrapped.attrNodes.length > 0) {
              detailParts.push(
                unwrapped.attrNodes.map(summarizeLoweredAttrNode).join(" "),
              );
            }
            detailParts.push(
              `${unwrapped.children.length} block${unwrapped.children.length === 1 ? "" : "s"}`,
            );
            return {
              id: `${path}/item-${idx}`,
              label: `Item[${idx}]`,
              detail: detailParts.join(" · "),
              tone: "meta" as const,
              range: unwrapped.range,
              children: itemChildren,
            };
          }
          return normalizeLoweredExpr(
            itemRaw,
            `${path}/item-${idx}`,
            symbols,
            index,
          );
        });
        const detailParts = [`ordered=${ordered}`];
        if (ordered && start !== 1) detailParts.push(`start=${start}`);
        return {
          id: path,
          label: "List",
          detail: detailParts.join(", "),
          tone: "block",
          range,
          meta: { builtin: "List", ordered, start },
          children,
        };
      }

      // Specialized clean rendering for `Builtin::ListItem`
      if (builtinName === "ListItem") {
        let bodyUnwrapped = unwrapFragmentItems(
          bodyRaw,
          `${path}/body`,
          symbols,
          index,
        );
        let usedFragArgIdx = -1;
        if (!bodyUnwrapped && bodyRaw == null) {
          for (let i = 0; i < args.length; i++) {
            const candidate = unwrapFragmentItems(
              args[i],
              `${path}/arg-${i}`,
              symbols,
              index,
            );
            if (candidate) {
              bodyUnwrapped = candidate;
              usedFragArgIdx = i;
              break;
            }
          }
        }

        const attrNodes: IrTreeNode[] = [...(bodyUnwrapped?.attrNodes ?? [])];
        const argDetails: string[] = [];

        for (let i = 0; i < args.length; i++) {
          if (i === usedFragArgIdx) continue;
          const arg = args[i];
          if (isRecord(arg) && Array.isArray(arg.List)) {
            if (arg.List.length > 0) {
              for (let aIdx = 0; aIdx < arg.List.length; aIdx++) {
                const attrNode = normalizeLoweredExpr(
                  arg.List[aIdx],
                  `${path}/attr-arg-${i}-${aIdx}`,
                  symbols,
                  index,
                );
                attrNodes.push({ ...attrNode, tone: "attr" });
              }
            }
            continue;
          }
          const scalar = formatCompactScalar(arg);
          if (scalar && !scalar.startsWith("[") && !scalar.startsWith("{")) {
            argDetails.push(scalar);
          }
        }

        const blockChildren: IrTreeNode[] = bodyUnwrapped
          ? bodyUnwrapped.children
          : bodyRaw != null
            ? [normalizeLoweredExpr(bodyRaw, `${path}/body`, symbols, index)]
            : [];
        const children = [...attrNodes, ...blockChildren];
        const detailParts: string[] = [];
        if (attrNodes.length > 0) {
          detailParts.push(attrNodes.map(summarizeLoweredAttrNode).join(" "));
        }
        if (argDetails.length > 0) {
          detailParts.push(argDetails.join(", "));
        }
        detailParts.push(
          `${blockChildren.length} block${blockChildren.length === 1 ? "" : "s"}`,
        );

        return {
          id: path,
          label: "ListItem",
          detail: detailParts.join(" · "),
          tone: "block",
          range:
            range ??
            bodyUnwrapped?.range ??
            unionRanges(
              children.map((c) => c.range),
              index,
            ),
          meta: {
            builtin: "ListItem",
            blockCount: blockChildren.length,
            ...(attrNodes.length > 0 ? { attrCount: attrNodes.length } : {}),
          },
          children,
        };
      }

      if (
        (builtinName === "Text" ||
          builtinName === "Raw" ||
          builtinName === "Code") &&
        isRecord(args[0]) &&
        typeof args[0].String === "string"
      ) {
        return {
          id: path,
          label: builtinName,
          detail: formatQuoted(args[0].String),
          tone: "inline",
          range,
          children: [],
        };
      }

      if (
        builtinName === "Heading" &&
        isRecord(args[0]) &&
        typeof args[0].Int === "number"
      ) {
        const bodyUnwrapped = unwrapFragmentItems(
          bodyRaw,
          `${path}/body`,
          symbols,
          index,
        );
        return {
          id: path,
          label: "Heading",
          detail: `h${args[0].Int}`,
          tone: "block",
          range,
          children: bodyUnwrapped
            ? [...bodyUnwrapped.attrNodes, ...bodyUnwrapped.children]
            : [],
        };
      }

      const bodyUnwrapped = unwrapFragmentItems(
        bodyRaw,
        `${path}/body`,
        symbols,
        index,
      );
      const children: IrTreeNode[] = bodyUnwrapped
        ? [...bodyUnwrapped.attrNodes, ...bodyUnwrapped.children]
        : bodyRaw != null
          ? [normalizeLoweredExpr(bodyRaw, `${path}/body`, symbols, index)]
          : [];
      const scalarArgs = args
        .map((a) => formatCompactScalar(a))
        .filter(
          (s) => s.length > 0 && !s.startsWith("[") && !s.startsWith("{"),
        );
      return {
        id: path,
        label: builtinName,
        detail: scalarArgs.length > 0 ? scalarArgs.join(", ") : undefined,
        tone,
        range,
        children,
      };
    }

    // User / library function call: `{ Function: id }` -> resolve via `symbols`
    if (isRecord(callee) && typeof callee.Function === "number") {
      const fnId = callee.Function;
      const resolved = symbols[String(fnId)];
      const fnLabel = resolved ? resolved : `#${fnId}`;
      const argSummaries = args
        .map((a) => formatCompactScalar(a))
        .filter((s) => s.length > 0);
      const detailParts = [`fn=${fnLabel}`];
      if (argSummaries.length > 0) {
        detailParts.push(`(${truncateText(argSummaries.join(", "), 36)})`);
      }
      const bodyUnwrapped = unwrapFragmentItems(
        bodyRaw,
        `${path}/body`,
        symbols,
        index,
      );
      const children: IrTreeNode[] = bodyUnwrapped
        ? [...bodyUnwrapped.attrNodes, ...bodyUnwrapped.children]
        : bodyRaw != null
          ? [normalizeLoweredExpr(bodyRaw, `${path}/body`, symbols, index)]
          : [];
      return {
        id: path,
        label: "Call",
        detail: detailParts.join(" "),
        tags: [`#${fnId}`],
        tone: "call",
        range: callRange,
        meta: {
          functionId: fnId,
          ...(resolved ? { symbol: resolved } : {}),
        },
        children,
      };
    }

    // Generic expression call
    const calleeStr = formatCompactScalar(callee);
    const bodyUnwrapped = unwrapFragmentItems(
      bodyRaw,
      `${path}/body`,
      symbols,
      index,
    );
    return {
      id: path,
      label: "Call",
      detail: calleeStr || undefined,
      tone: "call",
      range: callRange,
      children: bodyUnwrapped
        ? [...bodyUnwrapped.attrNodes, ...bodyUnwrapped.children]
        : bodyRaw != null
          ? [normalizeLoweredExpr(bodyRaw, `${path}/body`, symbols, index)]
          : [],
    };
  }

  // Standalone BlockFragment / InlineFragment
  const unwrapped = unwrapFragmentItems(raw, path, symbols, index);
  if (unwrapped) {
    const isBlock = "BlockFragment" in raw;
    return {
      id: path,
      label: isBlock ? "BlockFragment" : "InlineFragment",
      tone: isBlock ? "block" : "inline",
      range: unwrapped.range,
      children: [...unwrapped.attrNodes, ...unwrapped.children],
    };
  }

  const variant = Object.keys(raw)[0] ?? "Expr";
  const payload = raw[variant];
  const span = Array.isArray(payload)
    ? extractByteSpan(payload[payload.length - 1], index)
    : isRecord(payload)
      ? extractByteSpan(payload.span, index)
      : null;

  return {
    id: path,
    label: variant,
    detail: formatCompactScalar(payload),
    tone: "expr",
    range: span,
    children: [],
  };
}

/**
 * Normalizes `stages.lowered` (`{ attrs, blocks, symbols }`) into an `IrTreeNode[]`
 * with automatic `Function(id)` -> symbol name resolution.
 */
export function buildLoweredTree(
  loweredJson: unknown,
  index: SourceOffsetIndex,
): LoweredTreeResult {
  if (!isRecord(loweredJson)) {
    return { nodes: [], symbols: {} };
  }

  const symbols: Record<string, string> = {};
  if (isRecord(loweredJson.symbols)) {
    for (const [k, v] of Object.entries(loweredJson.symbols)) {
      if (typeof v === "string") {
        symbols[k] = v;
      }
    }
  }

  const nodes: IrTreeNode[] = [];
  if (Array.isArray(loweredJson.attrs)) {
    for (let i = 0; i < loweredJson.attrs.length; i++) {
      const attrNode = normalizeLoweredExpr(
        loweredJson.attrs[i],
        `low/attr/${i}`,
        symbols,
        index,
      );
      nodes.push({ ...attrNode, tone: "attr" });
    }
  }

  if (Array.isArray(loweredJson.blocks)) {
    for (let i = 0; i < loweredJson.blocks.length; i++) {
      nodes.push(
        normalizeLoweredExpr(
          loweredJson.blocks[i],
          `low/b/${i}`,
          symbols,
          index,
        ),
      );
    }
  }

  return { nodes, symbols };
}

function formatEvaluatedAnnotation(ann: unknown): string {
  if (typeof ann === "string") {
    const trimmed = ann.trim();
    if (!trimmed) return "";
    return trimmed.startsWith("@")
      ? trimmed
      : `@${formatEvaluatedFunctionName(trimmed)}`;
  }
  if (!isRecord(ann)) return formatCompactScalar(ann);
  const rawType =
    typeof ann.$type === "string"
      ? ann.$type
      : typeof ann.type === "string"
        ? ann.type
        : typeof ann.name === "string"
          ? ann.name
          : "";
  const typeLabel = rawType
    ? `@${formatEvaluatedFunctionName(rawType)}`
    : "@ann";
  const fieldsSummary = isRecord(ann.fields)
    ? summarizeEvaluatedProps(ann.fields)
    : isRecord(ann.args)
      ? summarizeEvaluatedProps(ann.args)
      : "";
  return fieldsSummary ? `${typeLabel}(${fieldsSummary})` : typeLabel;
}

function summarizeEvaluatedAnnotations(annotations: unknown): string {
  if (Array.isArray(annotations)) {
    return annotations
      .map(formatEvaluatedAnnotation)
      .filter((s) => s.length > 0)
      .join(" ");
  }
  if (isRecord(annotations)) {
    const parts: string[] = [];
    for (const [k, v] of Object.entries(annotations)) {
      const label = `@${formatEvaluatedFunctionName(k)}`;
      if (isRecord(v)) {
        const fields = summarizeEvaluatedProps(v);
        parts.push(fields ? `${label}(${fields})` : label);
      } else if (v === null || v === undefined || v === true) {
        parts.push(label);
      } else {
        parts.push(`${label}(${formatCompactScalar(v)})`);
      }
    }
    return parts.join(" ");
  }
  return "";
}

function summarizeEvaluatedAttrs(attrs: unknown): string {
  if (!isRecord(attrs)) return "";
  const parts: string[] = [];
  if (typeof attrs.id === "string" && attrs.id) {
    parts.push(`#${attrs.id}`);
  }
  if (Array.isArray(attrs.classes) && attrs.classes.length > 0) {
    parts.push(
      attrs.classes
        .filter((c): c is string => typeof c === "string" && c.length > 0)
        .map((c) => `.${c}`)
        .join(""),
    );
  }
  if (Array.isArray(attrs.tags) && attrs.tags.length > 0) {
    parts.push(
      attrs.tags
        .filter((t): t is string => typeof t === "string" && t.length > 0)
        .map((t) => `@${t}`)
        .join(" "),
    );
  }
  if (attrs.annotations !== undefined) {
    const annSummary = summarizeEvaluatedAnnotations(attrs.annotations);
    if (annSummary) {
      parts.push(annSummary);
    }
  }
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "id" || k === "classes" || k === "tags" || k === "annotations") {
      continue;
    }
    if (v === null || v === undefined || v === "") continue;
    if (Array.isArray(v) && v.length === 0) continue;
    if (isRecord(v) && Object.keys(v).length === 0) continue;
    parts.push(`${k}=${formatCompactScalar(v)}`);
  }
  return parts.join(" ");
}

function summarizeEvaluatedProps(props: unknown): string {
  if (!isRecord(props)) return "";
  const entries = Object.entries(props).filter(
    ([, v]) => v !== null && v !== undefined && v !== "",
  );
  if (entries.length === 0) return "";
  return entries
    .slice(0, 3)
    .map(([k, v]) => `${k}=${formatCompactScalar(v)}`)
    .join(", ");
}

function normalizeEvaluatedNode(
  raw: unknown,
  path: string,
  index: SourceOffsetIndex,
): IrTreeNode {
  if (!isRecord(raw)) {
    return {
      id: path,
      label: "value",
      detail: formatCompactScalar(raw),
      tone: "meta",
      range: null,
      children: [],
    };
  }

  const ctor = typeof raw.ctor === "string" ? raw.ctor : "node";
  const level = typeof raw.level === "string" ? raw.level : "";
  const rawRange = extractByteSpan(raw.span, index);
  const fnFull = typeof raw.function === "string" ? raw.function : "";
  const modFull = typeof raw.module === "string" ? raw.module : "";

  const detailParts: string[] = [];
  if (typeof raw.ordered === "boolean") {
    detailParts.push(`ordered=${raw.ordered}`);
    if (raw.ordered && typeof raw.start === "number" && raw.start !== 1) {
      detailParts.push(`start=${raw.start}`);
    }
  }
  if (typeof raw.checked === "boolean") {
    detailParts.push(raw.checked ? "[x]" : "[ ]");
  }
  if (typeof raw.depth === "number") {
    detailParts.push(`h${raw.depth}`);
  } else if (ctor === "heading" && typeof raw.heading_level === "number") {
    detailParts.push(`h${raw.heading_level}`);
  }
  if (fnFull) {
    detailParts.push(`fn=${formatEvaluatedFunctionName(fnFull)}`);
  }
  if (typeof raw.lang === "string" && raw.lang) {
    detailParts.push(`lang=${raw.lang}`);
  }
  if (typeof raw.url === "string" && raw.url) {
    detailParts.push(truncateText(raw.url, 32));
  }
  if (typeof raw.value === "string") {
    detailParts.push(formatQuoted(raw.value));
  }
  const propsSummary = summarizeEvaluatedProps(raw.props);
  if (propsSummary) {
    detailParts.push(propsSummary);
  }
  const attrsSummary = summarizeEvaluatedAttrs(raw.attrs);
  if (attrsSummary) {
    detailParts.push(attrsSummary);
  }
  const annotationsSummary = summarizeEvaluatedAnnotations(raw.annotations);
  if (annotationsSummary && !attrsSummary.includes(annotationsSummary)) {
    detailParts.push(annotationsSummary);
  }

  const tone: IrBadgeTone =
    fnFull || modFull
      ? "call"
      : level === "block" || ctor === "list_item"
        ? "block"
        : level === "inline"
          ? "inline"
          : "meta";

  const meta: Record<string, string | number | boolean> = {};
  if (level) meta.level = level;
  if (fnFull) meta.function = fnFull;
  if (modFull) meta.module = modFull;
  if (typeof raw.ordered === "boolean") meta.ordered = raw.ordered;
  if (typeof raw.checked === "boolean") meta.checked = raw.checked;
  if (Array.isArray(raw.annotations) && raw.annotations.length > 0) {
    meta.annotationCount = raw.annotations.length;
  }

  const rawChildren = Array.isArray(raw.children)
    ? raw.children
    : Array.isArray(raw.blocks)
      ? raw.blocks
      : [];
  const children = rawChildren.map((c, idx) =>
    normalizeEvaluatedNode(c, `${path}/${idx}`, index),
  );

  const range =
    rawRange ??
    unionRanges(
      children.map((c) => c.range),
      index,
    );

  return {
    id: path,
    label: ctor,
    detail: detailParts.length > 0 ? detailParts.join(" · ") : undefined,
    tone,
    range,
    ...(Object.keys(meta).length > 0 ? { meta } : {}),
    children,
  };
}

function formatWireData(data: unknown): string {
  if (!isRecord(data)) return formatCompactScalar(data);
  switch (data.type) {
    case "unit":
      return "()";
    case "bool":
    case "int":
    case "float":
      return String(data.value);
    case "string":
      return typeof data.value === "string"
        ? formatQuoted(data.value, 26)
        : '""';
    case "path": {
      const rp = data.value;
      if (isRecord(rp)) {
        return rp.root === "package"
          ? `pkg(${String(rp.package)}:${String(rp.rel)})`
          : `ws(${String(rp.rel)})`;
      }
      return "path";
    }
    case "list":
      return `[${Array.isArray(data.items) ? data.items.length : 0}]`;
    case "dict":
      return `{${Array.isArray(data.entries) ? data.entries.length : 0}}`;
    case "struct": {
      const mod = typeof data.module === "string" ? data.module : "";
      const name = typeof data.name === "string" ? data.name : "Struct";
      const label = mod ? formatEvaluatedFunctionName(`${mod}::${name}`) : name;
      if (data.structKind === "tuple" && Array.isArray(data.fields)) {
        return `@${label}(${data.fields.map(formatWireData).join(", ")})`;
      }
      if (data.structKind === "named" && Array.isArray(data.fields)) {
        const parts = data.fields
          .slice(0, 3)
          .filter(
            (e): e is [string, unknown] => Array.isArray(e) && e.length >= 2,
          )
          .map(([k, v]) => `${k}=${formatWireData(v)}`);
        return parts.length > 0
          ? `@${label}(${parts.join(", ")})`
          : `@${label}`;
      }
      return `@${label}`;
    }
    default:
      return formatCompactScalar(data);
  }
}

function summarizeWireAttrs(attrs: unknown): string {
  if (!Array.isArray(attrs) || attrs.length === 0) return "";
  const parts: string[] = [];
  for (const item of attrs) {
    if (!isRecord(item)) continue;
    if (item.type === "struct") {
      parts.push(formatWireData(item));
    } else if (item.type === "dict" && Array.isArray(item.entries)) {
      for (const entry of item.entries) {
        if (!Array.isArray(entry) || entry.length < 2) continue;
        const [k, v] = entry;
        if (k === "id" && isRecord(v) && v.type === "string") {
          parts.push(`#${String(v.value)}`);
        } else if (typeof k === "string") {
          parts.push(`${k}=${formatWireData(v)}`);
        }
      }
    }
  }
  return parts.join(" ");
}

function normalizeWireInline(
  raw: unknown,
  path: string,
  index: SourceOffsetIndex,
): IrTreeNode {
  if (!isRecord(raw)) {
    return {
      id: path,
      label: "inline",
      detail: formatCompactScalar(raw),
      tone: "inline",
      range: null,
      children: [],
    };
  }
  const kind = typeof raw.kind === "string" ? raw.kind : "inline";
  const range = extractByteSpan(raw.span, index);
  const details: string[] = [];
  const children: IrTreeNode[] = [];
  const tags: string[] = [];

  if (
    (kind === "text" || kind === "raw" || kind === "math") &&
    typeof raw.value === "string"
  ) {
    details.push(formatQuoted(raw.value));
  } else if (
    (kind === "link" || kind === "wikiLink" || kind === "image") &&
    typeof raw.target === "string"
  ) {
    details.push(truncateText(raw.target, 34));
  } else if (
    (kind === "linkPath" || kind === "imagePath") &&
    isRecord(raw.target)
  ) {
    tags.push(String(raw.target.root ?? "path"));
    details.push(truncateText(String(raw.target.rel ?? ""), 34));
  } else if (kind === "custom") {
    const mod = typeof raw.module === "string" ? raw.module : "";
    const name = typeof raw.name === "string" ? raw.name : "custom";
    details.push(
      `fn=${formatEvaluatedFunctionName(mod ? `${mod}::${name}` : name)}`,
    );
  }

  if (kind === "fragment" && Array.isArray(raw.children)) {
    raw.children.forEach((c, i) =>
      children.push(normalizeWireInline(c, `${path}/${i}`, index)),
    );
  } else if (isRecord(raw.child)) {
    children.push(normalizeWireInline(raw.child, `${path}/c`, index));
  } else if (isRecord(raw.label)) {
    children.push(normalizeWireInline(raw.label, `${path}/l`, index));
  }

  const attrStr = summarizeWireAttrs(raw.attrs);
  if (attrStr) details.push(attrStr);

  return {
    id: path,
    label: kind,
    ...(details.length > 0 ? { detail: details.join(" · ") } : {}),
    ...(tags.length > 0 ? { tags } : {}),
    tone: kind === "custom" || kind === "math" ? "call" : "inline",
    range:
      range ??
      unionRanges(
        children.map((c) => c.range),
        index,
      ),
    children,
  };
}

function normalizeWireBlock(
  raw: unknown,
  path: string,
  index: SourceOffsetIndex,
): IrTreeNode {
  if (!isRecord(raw)) {
    return {
      id: path,
      label: "block",
      detail: formatCompactScalar(raw),
      tone: "block",
      range: null,
      children: [],
    };
  }
  const kind = typeof raw.kind === "string" ? raw.kind : "block";
  const range = extractByteSpan(raw.span, index);
  const details: string[] = [];
  const tags: string[] = [];
  const children: IrTreeNode[] = [];
  const meta: Record<string, string | number | boolean> = { level: "block" };

  if (kind === "heading" && typeof raw.level === "number") {
    tags.push(`h${raw.level}`);
    if (isRecord(raw.title)) {
      children.push(normalizeWireInline(raw.title, `${path}/t`, index));
    }
  } else if (kind === "paragraph" && isRecord(raw.content)) {
    children.push(normalizeWireInline(raw.content, `${path}/c`, index));
  } else if (kind === "codeBlock") {
    if (typeof raw.lang === "string" && raw.lang) {
      tags.push(raw.lang);
    }
    if (typeof raw.text === "string") {
      details.push(formatQuoted(raw.text, 34));
    }
  } else if (kind === "math" && typeof raw.expr === "string") {
    details.push(formatQuoted(raw.expr, 34));
  } else if (kind === "callout") {
    if (typeof raw.calloutKind === "string" && raw.calloutKind) {
      tags.push(raw.calloutKind);
    }
    if (isRecord(raw.body)) {
      children.push(normalizeWireBlock(raw.body, `${path}/b`, index));
    }
  } else if (kind === "list") {
    details.push(`ordered=${Boolean(raw.ordered)}`);
    if (raw.ordered && typeof raw.start === "number" && raw.start !== 1) {
      details.push(`start=${raw.start}`);
    }
    if (Array.isArray(raw.items)) {
      raw.items.forEach((item, i) =>
        children.push(normalizeWireBlock(item, `${path}/${i}`, index)),
      );
    }
  } else if (kind === "fragment" && Array.isArray(raw.children)) {
    raw.children.forEach((child, i) =>
      children.push(normalizeWireBlock(child, `${path}/${i}`, index)),
    );
  } else if (kind === "section") {
    if (isRecord(raw.heading)) {
      children.push(normalizeWireBlock(raw.heading, `${path}/h`, index));
    }
    if (isRecord(raw.body)) {
      children.push(normalizeWireBlock(raw.body, `${path}/b`, index));
    }
  } else if (kind === "table") {
    if (Array.isArray(raw.headers)) {
      raw.headers.forEach((h, i) =>
        children.push(normalizeWireInline(h, `${path}/th/${i}`, index)),
      );
    }
    if (Array.isArray(raw.rows)) {
      details.push(`${raw.rows.length} rows`);
    }
  } else if (kind === "custom") {
    const mod = typeof raw.module === "string" ? raw.module : "";
    const name = typeof raw.name === "string" ? raw.name : "custom";
    const full = mod ? `${mod}::${name}` : name;
    meta.function = full;
    if (mod) meta.module = mod;
    details.push(`fn=${formatEvaluatedFunctionName(full)}`);
    if (Array.isArray(raw.props) && raw.props.length > 0) {
      const propNames = raw.props
        .slice(0, 3)
        .filter(
          (p): p is [string, unknown] => Array.isArray(p) && p.length >= 2,
        )
        .map(([k, v]) => {
          const valKind =
            isRecord(v) && typeof v.kind === "string" ? v.kind : "?";
          return `${k}:${valKind}`;
        });
      if (propNames.length > 0) {
        details.push(propNames.join(", "));
      }
    }
    if (isRecord(raw.defaultSlot)) {
      if (raw.defaultSlot.kind === "block" && isRecord(raw.defaultSlot.value)) {
        children.push(
          normalizeWireBlock(raw.defaultSlot.value, `${path}/slot`, index),
        );
      } else if (
        raw.defaultSlot.kind === "inline" &&
        isRecord(raw.defaultSlot.value)
      ) {
        children.push(
          normalizeWireInline(raw.defaultSlot.value, `${path}/slot`, index),
        );
      }
    }
  } else if (isRecord(raw.body)) {
    children.push(normalizeWireBlock(raw.body, `${path}/b`, index));
  }

  const attrStr = summarizeWireAttrs(raw.attrs);
  if (attrStr) details.push(attrStr);

  return {
    id: path,
    label: kind,
    ...(details.length > 0 ? { detail: details.join(" · ") } : {}),
    ...(tags.length > 0 ? { tags } : {}),
    tone: kind === "custom" || kind === "math" ? "call" : "block",
    range:
      range ??
      unionRanges(
        children.map((c) => c.range),
        index,
      ),
    meta,
    children,
  };
}

/**
 * Normalizes a lossless Phase-2 Wire IR (`BlockWire` from `notist/evaluateDocument`)
 * into `IrTreeNode[]` preserving `wikiLink`/`linkPath`/`imagePath`/`sectionBox`,
 * `ResourcePathWire` roots, and ordered `AttrsWire` annotations.
 */
export function buildWireEvaluatedTree(
  wireDoc: unknown,
  index: SourceOffsetIndex,
): EvaluatedTreeResult {
  if (!isRecord(wireDoc)) return { nodes: [] };
  if (wireDoc.kind === "document" && isRecord(wireDoc.body)) {
    const nodes: IrTreeNode[] = [];
    if (Array.isArray(wireDoc.attrs) && wireDoc.attrs.length > 0) {
      wireDoc.attrs.forEach((attr, i) => {
        nodes.push({
          id: `wire/doc-attr/${i}`,
          label: "doc-attr",
          detail: formatWireData(attr),
          tone: "attr",
          range: null,
          children: [],
        });
      });
    }
    const body = wireDoc.body;
    if (body.kind === "fragment" && Array.isArray(body.children)) {
      body.children.forEach((child, i) => {
        nodes.push(normalizeWireBlock(child, `wire/b/${i}`, index));
      });
    } else {
      nodes.push(normalizeWireBlock(body, "wire/body", index));
    }
    return { nodes };
  }
  return { nodes: [normalizeWireBlock(wireDoc, "wire/root", index)] };
}

/**
 * Normalizes `stages.evaluated` into an `IrTreeNode[]` for both full-block
 * responses (`{ attrs, blocks }`) and `notist::query` selector responses
 * (`{ selector, matches }`).
 */
export function buildEvaluatedTree(
  evaluatedJson: unknown,
  index: SourceOffsetIndex,
): EvaluatedTreeResult {
  if (!isRecord(evaluatedJson)) return { nodes: [] };

  if (
    typeof evaluatedJson.selector === "string" &&
    Array.isArray(evaluatedJson.matches)
  ) {
    const nodes = evaluatedJson.matches.map((m, idx) =>
      normalizeEvaluatedNode(m, `eval/m/${idx}`, index),
    );
    return {
      nodes,
      selector: evaluatedJson.selector,
      matchCount: nodes.length,
    };
  }

  const nodes: IrTreeNode[] = [];
  if (Array.isArray(evaluatedJson.blocks)) {
    for (let i = 0; i < evaluatedJson.blocks.length; i++) {
      nodes.push(
        normalizeEvaluatedNode(evaluatedJson.blocks[i], `eval/b/${i}`, index),
      );
    }
  }
  return { nodes };
}

interface ComputedListItemSpan {
  decor: EditorDecor;
  spanFrom: number;
  spanTo: number;
  markerFrom: number;
  markerTo: number;
  ordered: boolean;
  checkboxChecked: boolean | null;
  depth: number;
}

function computeEditorMapListItems(
  decors: readonly EditorDecor[],
  docLen: number,
): ComputedListItemSpan[] {
  const clamp = (n: number) => Math.max(0, Math.min(n, docLen));
  const items: ComputedListItemSpan[] = [];

  for (const d of decors) {
    if (!isRecord(d.kind) || d.kind.type !== "list-item") continue;
    const spanFrom = clamp(d.span.from);
    const spanTo = Math.max(spanFrom, clamp(d.span.to));
    const markerFrom = clamp(d.kind.marker.from);
    const markerTo = Math.max(markerFrom, clamp(d.kind.marker.to));
    items.push({
      decor: d,
      spanFrom,
      spanTo,
      markerFrom,
      markerTo,
      ordered: d.kind.ordered,
      checkboxChecked: d.kind.checkbox ? d.kind.checkbox.checked : null,
      depth: 0,
    });
  }

  for (const item of items) {
    let depth = 0;
    for (const other of items) {
      if (other === item) continue;
      if (
        other.markerFrom < item.markerFrom &&
        other.spanFrom <= item.markerFrom &&
        item.markerTo <= other.spanTo
      ) {
        depth += 1;
      }
    }
    item.depth = depth;
  }

  return items;
}

function summarizeWidgetIr(ir: RenderedPreviewWidgetItem["ir"]): string {
  if (!ir || !ir.value || typeof ir.value !== "object") return "";
  const val = ir.value;
  if (val.kind === "custom") {
    const mod = val.module ?? "";
    const name = val.name || "custom";
    return `ir:${formatEvaluatedFunctionName(mod ? `${mod}::${name}` : name)}`;
  }
  return `ir:${ir.level}:${val.kind}`;
}

function summarizeWidgetEval(widget: RenderedPreviewWidgetItem | undefined): {
  summary: string;
  tone: IrBadgeTone | null;
} {
  if (!widget) return { summary: "no-eval", tone: null };
  const irPart = summarizeWidgetIr(widget.ir);
  if (widget.error) {
    return {
      summary: `${irPart ? `${irPart} · ` : ""}err: ${truncateText(widget.error, 46)}`,
      tone: "error",
    };
  }
  if (widget.html) {
    const tagMatch = /<([a-zA-Z0-9-]+)/.exec(widget.html);
    const tag = tagMatch ? `<${tagMatch[1]}>` : "html";
    return {
      summary: `${irPart ? `${irPart} -> ` : ""}${tag} (${widget.html.length}ch)`,
      tone: null,
    };
  }
  if (irPart) {
    return { summary: irPart, tone: null };
  }
  return { summary: "empty", tone: null };
}

function overlapsLineRange(
  range: IrSourceRange | null,
  lineRange?: { startLine: number; endLine: number },
): boolean {
  if (!lineRange || !range) return true;
  return (
    range.displayEndLine >= lineRange.startLine &&
    range.startLine <= lineRange.endLine
  );
}

/**
 * Combines `notist/editorDecor`, `notist/evalWidgets`, and LSP `diagnostics`
 * into a source-line-ordered Editor Map for rapid Notist vs Celestite triage.
 */
export function buildEditorMapTree(input: EditorMapInput): IrTreeNode[] {
  const { index, editorDoc, widgets, diagnostics, lineRange } = input;
  const decors = editorDoc?.decors ?? [];
  const docLen = index.totalUtf16;

  const listItems = computeEditorMapListItems(decors, docLen);
  const enclosingListDepth = (from: number, to: number): number => {
    let depth = 0;
    for (const item of listItems) {
      if (item.spanFrom <= from && to <= item.spanTo) {
        depth += 1;
      }
    }
    return depth;
  };

  interface SortEntry {
    sortOrder: number;
    node: IrTreeNode;
  }
  const entries: SortEntry[] = [];

  // 1. List items with computed semantic depth D0 / D1 / ...
  for (let i = 0; i < listItems.length; i++) {
    const item = listItems[i]!;
    const range = index.utf16SpanToSourceRange(item.spanFrom, item.spanTo);
    if (!overlapsLineRange(range, lineRange)) continue;
    const ws = index.leadingWhitespaceBefore(item.markerFrom);
    const tags = [`D${item.depth}`, item.ordered ? "ol" : "ul"];
    if (item.checkboxChecked !== null) {
      tags.push(item.checkboxChecked ? "[x]" : "[ ]");
    }
    if (ws.count > 0) {
      tags.push(`ws=${ws.count}`);
    }
    entries.push({
      sortOrder: 1,
      node: {
        id: `emap/li/${i}:${item.spanFrom}-${item.spanTo}`,
        label: "list-item",
        detail: `utf16=[${item.spanFrom}..${item.spanTo}]`,
        tags,
        tone: "block",
        range,
        meta: {
          depth: item.depth,
          ordered: item.ordered,
          utf16From: item.spanFrom,
          utf16To: item.spanTo,
          leadingWs: ws.count,
          leadingWsCols: ws.cols,
        },
        children: [],
      },
    });
  }

  // 2. Widget slots merged with evalWidgets output
  const widgetById = new Map<number, RenderedPreviewWidgetItem>();
  for (const w of widgets?.widgets ?? []) {
    widgetById.set(w.slotId, w);
  }

  const slotMap = new Map<
    number,
    {
      id: number;
      kind: WidgetSlotKind;
      from: number;
      to: number;
      isBlock: boolean;
    }
  >();
  for (const slot of editorDoc?.widget_slots ?? ([] as WidgetSlot[])) {
    slotMap.set(slot.id, {
      id: slot.id,
      kind: slot.kind,
      from: slot.span.from,
      to: slot.span.to,
      isBlock: slot.is_block,
    });
  }
  for (const w of widgets?.widgets ?? []) {
    if (!slotMap.has(w.slotId)) {
      slotMap.set(w.slotId, {
        id: w.slotId,
        kind: w.kind,
        from: w.from,
        to: w.to,
        isBlock: w.isBlock,
      });
    }
  }

  for (const slot of slotMap.values()) {
    const range = index.utf16SpanToSourceRange(slot.from, slot.to);
    if (!overlapsLineRange(range, lineRange)) continue;
    const ws = index.leadingWhitespaceBefore(slot.from);
    const listDepth = enclosingListDepth(range.utf16From, range.utf16To);
    const evalItem = widgetById.get(slot.id);
    const evalInfo = summarizeWidgetEval(evalItem);

    const tags: string[] = [slot.isBlock ? "block" : "inline", `#${slot.id}`];
    if (listDepth > 0) {
      tags.push(`D${listDepth}`);
    }
    tags.push(`ws=${ws.count}`);

    entries.push({
      sortOrder: 2,
      node: {
        id: `emap/ws/${slot.id}:${slot.from}-${slot.to}`,
        label: slot.kind,
        detail: `utf16=[${range.utf16From}..${range.utf16To}] · ${evalInfo.summary}`,
        tags,
        tone: evalInfo.tone ?? (slot.isBlock ? "call" : "inline"),
        range,
        meta: {
          slotId: slot.id,
          kind: slot.kind,
          isBlock: slot.isBlock,
          utf16From: range.utf16From,
          utf16To: range.utf16To,
          leadingWs: ws.count,
          leadingWsCols: ws.cols,
          allWhitespaceBefore: ws.allWhitespaceBefore,
          enclosingListDepth: listDepth,
          ...(evalItem?.error ? { error: evalItem.error } : {}),
          ...(evalItem?.html ? { htmlLength: evalItem.html.length } : {}),
        },
        children: [],
      },
    });
  }

  // 3. Structural block decors (headings, code blocks, quotes, imports, attrs, dividers)
  for (let i = 0; i < decors.length; i++) {
    const d = decors[i]!;
    if (!isRecord(d.kind)) continue;
    const kind = d.kind;
    if (
      kind.type !== "heading" &&
      kind.type !== "code-block" &&
      kind.type !== "quote" &&
      kind.type !== "notist-import" &&
      kind.type !== "notist-attr" &&
      kind.type !== "divider"
    ) {
      continue;
    }
    const range = index.utf16SpanToSourceRange(d.span.from, d.span.to);
    if (!overlapsLineRange(range, lineRange)) continue;
    let detail = `utf16=[${range.utf16From}..${range.utf16To}]`;
    const tags: string[] = [];
    if (kind.type === "heading") {
      tags.push(`h${kind.level}`);
    } else if (kind.type === "code-block" && kind.lang) {
      tags.push(kind.lang);
    } else if (kind.type === "notist-attr" && kind.is_doc) {
      tags.push("doc");
    }
    const snippet = index.sliceUtf16(
      d.content ? d.content.from : range.utf16From,
      d.content ? d.content.to : Math.min(range.utf16To, range.utf16From + 40),
    );
    if (kind.type === "heading" && snippet.trim()) {
      detail = `${formatQuoted(snippet.trim(), 28)} · ${detail}`;
    }
    entries.push({
      sortOrder: 0,
      node: {
        id: `emap/dec/${i}:${kind.type}:${range.utf16From}`,
        label: kind.type,
        detail,
        ...(tags.length > 0 ? { tags } : {}),
        tone:
          kind.type === "notist-attr" || kind.type === "notist-import"
            ? "attr"
            : "meta",
        range,
        children: [],
      },
    });
  }

  // 4. Diagnostics
  for (let i = 0; i < diagnostics.length; i++) {
    const diag = diagnostics[i]!;
    const from16 = index.lineColToUtf16(
      diag.range.start.line + 1,
      diag.range.start.character + 1,
    );
    const to16 = index.lineColToUtf16(
      diag.range.end.line + 1,
      diag.range.end.character + 1,
    );
    const range = index.utf16SpanToSourceRange(from16, Math.max(from16, to16));
    if (!overlapsLineRange(range, lineRange)) continue;
    const sev = diag.severity ?? 1;
    const sevTag =
      sev === 1 ? "ERR" : sev === 2 ? "WARN" : sev === 3 ? "INFO" : "HINT";
    const tone: IrBadgeTone = sev === 1 ? "error" : sev === 2 ? "warn" : "meta";
    entries.push({
      sortOrder: 3,
      node: {
        id: `emap/diag/${i}:${from16}-${to16}`,
        label: "diagnostic",
        detail: truncateText(diag.message, 60),
        tags: [sevTag],
        tone,
        range,
        meta: {
          severity: sevTag,
          message: diag.message,
          ...(diag.source ? { source: diag.source } : {}),
        },
        children: [],
      },
    });
  }

  entries.sort((a, b) => {
    const aFrom = a.node.range?.utf16From ?? 0;
    const bFrom = b.node.range?.utf16From ?? 0;
    if (aFrom !== bFrom) return aFrom - bFrom;
    const aTo = a.node.range?.utf16To ?? 0;
    const bTo = b.node.range?.utf16To ?? 0;
    if (aTo !== bTo) return bTo - aTo;
    return a.sortOrder - b.sortOrder;
  });

  return entries.map((e) => e.node);
}

export interface DeepestNodeMatch {
  node: IrTreeNode;
  ancestorIds: string[];
}

/**
 * Finds the deepest node in `nodes` whose source range covers `utf16Offset`,
 * along with its ordered ancestor IDs for automatic tree expansion.
 */
export function findDeepestNodeAtUtf16(
  nodes: readonly IrTreeNode[],
  utf16Offset: number,
): DeepestNodeMatch | null {
  let best: {
    node: IrTreeNode;
    ancestorIds: string[];
    depth: number;
    strictInside: boolean;
    spanLen: number;
  } | null = null;

  const visit = (
    list: readonly IrTreeNode[],
    ancestors: string[],
    depth: number,
  ): void => {
    for (const node of list) {
      const r = node.range;
      const contains =
        r !== null && utf16Offset >= r.utf16From && utf16Offset <= r.utf16To;

      if (contains && r) {
        const strictInside =
          r.utf16To > r.utf16From
            ? utf16Offset < r.utf16To
            : utf16Offset === r.utf16From;
        const spanLen = r.utf16To - r.utf16From;
        if (
          !best ||
          depth > best.depth ||
          (depth === best.depth && strictInside && !best.strictInside) ||
          (depth === best.depth &&
            strictInside === best.strictInside &&
            spanLen < best.spanLen)
        ) {
          best = {
            node,
            ancestorIds: [...ancestors],
            depth,
            strictInside,
            spanLen,
          };
        }
      }

      // Always recurse if children exist and either this node has no range or contains offset
      if (node.children.length > 0 && (r === null || contains)) {
        ancestors.push(node.id);
        visit(node.children, ancestors, depth + 1);
        ancestors.pop();
      }
    }
  };

  visit(nodes, [], 0);

  if (!best) return null;
  const matched = best as { node: IrTreeNode; ancestorIds: string[] };
  return { node: matched.node, ancestorIds: matched.ancestorIds };
}
