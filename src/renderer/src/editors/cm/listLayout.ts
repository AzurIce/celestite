import type { Extension, Text } from "@codemirror/state";
import {
  EditorView,
  ViewPlugin,
  type ViewUpdate,
  WidgetType,
} from "@codemirror/view";
import type { EditorDecor } from "../../notist/types";

export const LIST_STEP_CSS = "1.5em";
export const LIST_MARKER_W_CSS = "1.35em";

const LIST_METRIC_SAMPLES = 16;
const LIST_METRIC_SPACES = " ".repeat(LIST_METRIC_SAMPLES);
const LIST_METRIC_MONO = "-".repeat(LIST_METRIC_SAMPLES);

export interface IndentMeasurement {
  /** Visual column width (tabs expand to 4-column CommonMark stops) */
  cols: number;
  /** Number of leading whitespace characters in the string */
  length: number;
}

/**
 * Measures leading spaces and tabs at the start of `lineText` using
 * CommonMark 4-column tab stops.
 */
export function measureIndentColumns(lineText: string): IndentMeasurement {
  let cols = 0;
  let i = 0;
  while (i < lineText.length) {
    const ch = lineText[i];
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
  return { cols, length: i };
}

/**
 * Measures the visual width of leading whitespace in editor space-widths,
 * matching CSS `tab-size` expansion (from CM6 `EditorState.tabSize`).
 */
export function measureVisualSpaces(wsText: string, tabSize: number): number {
  const step = Math.max(1, tabSize);
  let cols = 0;
  for (let i = 0; i < wsText.length; i++) {
    if (wsText[i] === "\t") {
      cols += step - (cols % step);
    } else {
      cols += 1;
    }
  }
  return cols;
}

export function formatListPrefixStyle(
  spaces: number,
  monoChars: number,
): string {
  return `--list-prefix-spaces: ${spaces}; --list-prefix-mono: ${monoChars}`;
}

export function formatListContIndentStyle(spaces: number): string {
  return `--list-indent-spaces: ${spaces}`;
}

/**
 * Strips up to `maxCols` columns of leading indentation (spaces/tabs) from a line.
 */
export function stripIndentColumns(line: string, maxCols: number): string {
  if (maxCols <= 0 || line.length === 0) return line;
  let cols = 0;
  let i = 0;
  while (i < line.length && cols < maxCols) {
    const ch = line[i];
    if (ch === " ") {
      cols += 1;
      i += 1;
    } else if (ch === "\t") {
      const nextCols = cols + (4 - (cols % 4));
      if (nextCols > maxCols) {
        const remainingSpaces = nextCols - maxCols;
        return " ".repeat(remainingSpaces) + line.slice(i + 1);
      }
      cols = nextCols;
      i += 1;
    } else {
      break;
    }
  }
  return i > 0 ? line.slice(i) : line;
}

export interface ListLineInfo {
  lineNumber: number;
  kind: "plain" | "blank" | "item" | "continuation";
  /**
   * 0-based nesting depth for `"item"` lines; enclosing list item count (>= 1)
   * for `"continuation"` lines; `0` for `"plain"` lines.
   */
  depth: number;
  /** Number of enclosing list items wrapping this line (for `"item"`, parent depth) */
  enclosingDepth: number;
  /** Content column of the innermost enclosing list item (`0` if top-level) */
  baseIndent: number;
  /** Content column of this line's own list item if `"item"`, else `baseIndent` */
  contentCol: number;
  ordered: boolean;
  /** Leading whitespace character length */
  indentLen: number;
  /** Visual indentation column count */
  indentCols: number;
  /** Relative marker offsets on the line when `kind === "item"` */
  markerStart: number;
  markerEnd: number;
  inFencedCode: boolean;
  inMathBlock: boolean;
}

interface StackEntry {
  markerIndent: number;
  contentCol: number;
  ordered: boolean;
}

const THEMATIC_BREAK_RE =
  /^(?:\*(?:[ \t]*\*){2,}|-(?:[ \t]*-){2,}|_(?:[ \t]*_){2,})[ \t]*$/;
const UNORDERED_MARKER_RE = /^([-*+])(?:([ \t]+)|$)/;
const ORDERED_MARKER_RE = /^(\d{1,9}[.)])(?:([ \t]+)|$)/;
const OPEN_FENCE_RE = /^(`{3,}|~{3,})(.*)$/;
const CLOSE_FENCE_RE = /^(`{3,}|~{3,})[ \t]*$/;
const MATH_FENCE_RE = /^\$\$[ \t]*$/;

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

/**
 * Pure CommonMark-aware list nesting analyzer across a CM6 `Text` document.
 * Tracks nested unordered/ordered lists, continuation lines, fenced code blocks,
 * and `$$` math blocks without requiring LSP or Lezer AST.
 */
export function analyzeListContext(doc: Text): ListLineInfo[] {
  const result: ListLineInfo[] = new Array(doc.lines);
  const stack: StackEntry[] = [];

  let openFence: {
    char: string;
    length: number;
    baseIndent: number;
    indentCols: number;
  } | null = null;
  let inMathBlock = false;
  let mathBaseIndent = 0;

  for (let ln = 1; ln <= doc.lines; ln++) {
    const text = doc.line(ln).text;
    const { cols: indentCols, length: indentLen } = measureIndentColumns(text);
    const rest = text.slice(indentLen);

    if (openFence) {
      const enclosingDepth = stack.length;
      const baseIndent =
        enclosingDepth > 0 ? stack[enclosingDepth - 1]!.contentCol : 0;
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

      result[ln - 1] = {
        lineNumber: ln,
        kind: enclosingDepth > 0 ? "continuation" : "plain",
        depth: enclosingDepth,
        enclosingDepth,
        baseIndent,
        contentCol: baseIndent,
        ordered: false,
        indentLen,
        indentCols,
        markerStart: indentLen,
        markerEnd: indentLen,
        inFencedCode: true,
        inMathBlock: false,
      };
      if (isClose) {
        openFence = null;
      }
      continue;
    }

    if (inMathBlock) {
      const enclosingDepth = stack.length;
      const baseIndent =
        enclosingDepth > 0 ? stack[enclosingDepth - 1]!.contentCol : 0;
      const maxMathIndent = mathBaseIndent + 3;
      const isClose = MATH_FENCE_RE.test(rest) && indentCols <= maxMathIndent;

      result[ln - 1] = {
        lineNumber: ln,
        kind: enclosingDepth > 0 ? "continuation" : "plain",
        depth: enclosingDepth,
        enclosingDepth,
        baseIndent,
        contentCol: baseIndent,
        ordered: false,
        indentLen,
        indentCols,
        markerStart: indentLen,
        markerEnd: indentLen,
        inFencedCode: false,
        inMathBlock: true,
      };
      if (isClose) {
        inMathBlock = false;
      }
      continue;
    }

    // Blank line keeps current list stack alive until next non-blank line
    if (rest.length === 0) {
      const enclosingDepth = stack.length;
      const baseIndent =
        enclosingDepth > 0 ? stack[enclosingDepth - 1]!.contentCol : 0;
      result[ln - 1] = {
        lineNumber: ln,
        kind: "blank",
        depth: enclosingDepth,
        enclosingDepth,
        baseIndent,
        contentCol: baseIndent,
        ordered: false,
        indentLen,
        indentCols,
        markerStart: indentLen,
        markerEnd: indentLen,
        inFencedCode: false,
        inMathBlock: false,
      };
      continue;
    }

    // Pop any list items whose content column exceeds this line's indentation
    while (
      stack.length > 0 &&
      stack[stack.length - 1]!.contentCol > indentCols
    ) {
      stack.pop();
    }

    const enclosingDepth = stack.length;
    const baseIndent =
      enclosingDepth > 0 ? stack[enclosingDepth - 1]!.contentCol : 0;
    const relIndent = indentCols - baseIndent;

    // Check fenced code opening (0..3 spaces relative to enclosing list item)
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
          };
          result[ln - 1] = {
            lineNumber: ln,
            kind: enclosingDepth > 0 ? "continuation" : "plain",
            depth: enclosingDepth,
            enclosingDepth,
            baseIndent,
            contentCol: baseIndent,
            ordered: false,
            indentLen,
            indentCols,
            markerStart: indentLen,
            markerEnd: indentLen,
            inFencedCode: true,
            inMathBlock: false,
          };
          continue;
        }
      }

      if (MATH_FENCE_RE.test(rest)) {
        inMathBlock = true;
        mathBaseIndent = baseIndent;
        result[ln - 1] = {
          lineNumber: ln,
          kind: enclosingDepth > 0 ? "continuation" : "plain",
          depth: enclosingDepth,
          enclosingDepth,
          baseIndent,
          contentCol: baseIndent,
          ordered: false,
          indentLen,
          indentCols,
          markerStart: indentLen,
          markerEnd: indentLen,
          inFencedCode: false,
          inMathBlock: true,
        };
        continue;
      }
    }

    // Check list item marker (0..3 spaces beyond parent list item's contentCol)
    if (relIndent <= 3 && !THEMATIC_BREAK_RE.test(rest)) {
      const unorderedMatch = UNORDERED_MARKER_RE.exec(rest);
      const orderedMatch = unorderedMatch ? null : ORDERED_MARKER_RE.exec(rest);
      const match = unorderedMatch ?? orderedMatch;
      if (match) {
        const marker = match[1]!;
        const wsAfter = match[2] ?? "";
        const markerEndCol = indentCols + marker.length;
        const afterInfo = measureSpacesAfter(wsAfter, markerEndCol);
        const isEmptyAfterMarker =
          rest.length === marker.length + wsAfter.length;
        // CommonMark §5.2: empty item or 5+ spaces after marker -> contentCol = markerEnd + 1
        const paddingCols =
          isEmptyAfterMarker || afterInfo.cols === 0 || afterInfo.cols >= 5
            ? 1
            : afterInfo.cols;
        const contentCol = markerEndCol + paddingCols;
        const ordered = orderedMatch !== null;
        const depth = stack.length;

        stack.push({
          markerIndent: indentCols,
          contentCol,
          ordered,
        });

        result[ln - 1] = {
          lineNumber: ln,
          kind: "item",
          depth,
          enclosingDepth: depth,
          baseIndent,
          contentCol,
          ordered,
          indentLen,
          indentCols,
          markerStart: indentLen,
          markerEnd: indentLen + marker.length,
          inFencedCode: false,
          inMathBlock: false,
        };
        continue;
      }
    }

    // Non-list content line
    result[ln - 1] = {
      lineNumber: ln,
      kind: enclosingDepth > 0 ? "continuation" : "plain",
      depth: enclosingDepth,
      enclosingDepth,
      baseIndent,
      contentCol: baseIndent,
      ordered: false,
      indentLen,
      indentCols,
      markerStart: indentLen,
      markerEnd: indentLen,
      inFencedCode: false,
      inMathBlock: false,
    };
  }

  return result;
}

/**
 * Returns the list nesting depth (`0` for top-level, `1` inside a depth-0
 * list item, `2` inside a depth-1 list item, etc.) for a block starting on
 * `lineNumber` (1-based).
 */
export function computeListDepthAtLine(doc: Text, lineNumber: number): number {
  if (lineNumber < 1 || lineNumber > doc.lines) return 0;
  const ctx = analyzeListContext(doc);
  return ctx[lineNumber - 1]?.enclosingDepth ?? 0;
}

export interface NotistListItemSpan {
  decor: EditorDecor;
  spanFrom: number;
  spanTo: number;
  markerFrom: number;
  markerTo: number;
  startLine: number;
  endLine: number;
  ordered: boolean;
  depth: number;
}

/**
 * Extracts all `list-item` spans from Notist LSP `EditorDecor[]` and computes
 * each item's exact 0-based nesting depth via strict span containment.
 */
export function extractNotistListItems(
  doc: Text,
  decors: readonly EditorDecor[],
): NotistListItemSpan[] {
  const docLen = doc.length;
  const clamp = (n: number) => Math.max(0, Math.min(n, docLen));
  const items: NotistListItemSpan[] = [];

  for (const d of decors) {
    if (
      typeof d.kind !== "object" ||
      d.kind === null ||
      d.kind.type !== "list-item"
    ) {
      continue;
    }
    const spanFrom = clamp(d.span.from);
    const spanTo = Math.max(spanFrom, clamp(d.span.to));
    const markerFrom = clamp(d.kind.marker.from);
    const markerTo = Math.max(markerFrom, clamp(d.kind.marker.to));
    const startLine = doc.lineAt(markerFrom).number;
    const endPos = spanTo > spanFrom ? spanTo - 1 : spanFrom;
    const endLine = Math.max(startLine, doc.lineAt(endPos).number);
    items.push({
      decor: d,
      spanFrom,
      spanTo,
      markerFrom,
      markerTo,
      startLine,
      endLine,
      ordered: d.kind.ordered,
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

/**
 * Computes the number of Notist LSP `list-item` spans enclosing `[from, to]`.
 * Falls back to CommonMark line analysis when `decors` has not arrived yet.
 */
export function computeNotistListDepthAtRange(
  doc: Text,
  decors: readonly EditorDecor[],
  from: number,
  to: number,
): number {
  const docLen = doc.length;
  const clampedFrom = Math.max(0, Math.min(from, docLen));
  const clampedTo = Math.max(clampedFrom, Math.min(to, docLen));

  if (decors.length === 0) {
    return computeListDepthAtLine(doc, doc.lineAt(clampedFrom).number);
  }

  const items = extractNotistListItems(doc, decors);
  if (items.length === 0) {
    return 0;
  }

  let depth = 0;
  for (const item of items) {
    if (item.spanFrom <= clampedFrom && clampedTo <= item.spanTo) {
      depth += 1;
    }
  }
  return depth;
}

/**
 * Shared restrained 3-level unordered list bullet widget (`•` / `◦` / `▪`).
 */
export class ListBulletWidget extends WidgetType {
  readonly levelMod: number;

  constructor(depth: number) {
    super();
    this.levelMod = ((depth % 3) + 3) % 3;
  }

  toDOM(): HTMLElement {
    const wrap = document.createElement("span");
    wrap.className = "cm-list-bullet-wrap";
    wrap.setAttribute("aria-hidden", "true");

    const dot = document.createElement("span");
    dot.className = `cm-list-bullet cm-list-bullet-d${this.levelMod}`;
    wrap.appendChild(dot);
    return wrap;
  }

  eq(other: ListBulletWidget): boolean {
    return other.levelMod === this.levelMod;
  }
}

export const sharedListLayoutTheme = EditorView.theme({
  "&": {
    "--list-step": LIST_STEP_CSS,
    "--list-marker-w": LIST_MARKER_W_CSS,
  },
  ".cm-list-line": {
    paddingLeft:
      "calc(var(--list-depth, 0) * var(--list-step, 1.5em) + var(--list-marker-w, 1.35em)) !important",
    textIndent: "calc(-1 * var(--list-marker-w, 1.35em))",
  },
  ".cm-list-line.cm-list-line-prefix": {
    textIndent:
      "calc(-1 * min(var(--list-prefix-spaces, 0) * var(--list-space-w, 0.28em) + var(--list-prefix-mono, 0) * var(--list-mono-ch, 0.52em), var(--list-depth, 0) * var(--list-step, 1.5em) + var(--list-marker-w, 1.35em)))",
  },
  ".cm-list-cont-line": {
    paddingLeft:
      "calc(var(--list-cont-depth, 1) * var(--list-step, 1.5em)) !important",
  },
  ".cm-list-cont-line.cm-list-cont-line-active": {
    textIndent:
      "calc(-1 * min(var(--list-indent-spaces, 0) * var(--list-space-w, 0.28em), var(--list-cont-depth, 1) * var(--list-step, 1.5em)))",
  },
  ".cm-list-bullet-wrap": {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    width: "var(--list-marker-w, 1.35em)",
    height: "1em",
    verticalAlign: "middle",
    textIndent: "0",
    userSelect: "none",
  },
  ".cm-list-bullet": {
    display: "inline-block",
    flexShrink: "0",
  },
  ".cm-list-bullet-d0": {
    width: "5px",
    height: "5px",
    borderRadius: "50%",
    backgroundColor: "var(--text-muted)",
  },
  ".cm-list-bullet-d1": {
    width: "5px",
    height: "5px",
    borderRadius: "50%",
    backgroundColor: "transparent",
    border: "1.25px solid var(--text-muted)",
    boxSizing: "border-box",
  },
  ".cm-list-bullet-d2": {
    width: "4.5px",
    height: "4.5px",
    borderRadius: "1px",
    backgroundColor: "var(--text-muted)",
  },
});

/**
 * Measures the editor's live space width and syntax monospace character width
 * (normalized to `em` ratios) so active list items and continuation lines can
 * pull their revealed leading whitespace/markers into the left padding gutter
 * with zero horizontal layout shift.
 */
export const listLayoutMetricsPlugin: Extension = ViewPlugin.fromClass(
  class {
    private probe: HTMLDivElement | null = null;
    private spaceSpan: HTMLSpanElement | null = null;
    private monoSpan: HTMLSpanElement | null = null;
    private lastSpaceEm = "";
    private lastMonoEm = "";
    private destroyed = false;
    private readonly onFontsDone = () => {
      if (!this.destroyed) this.scheduleMeasure();
    };

    constructor(private readonly view: EditorView) {
      if (typeof document !== "undefined" && view.dom) {
        const probe = document.createElement("div");
        probe.className = "cm-list-metric-probe";
        probe.setAttribute("aria-hidden", "true");
        probe.style.cssText =
          "position:absolute;top:0;left:0;width:0;height:0;overflow:hidden;visibility:hidden;pointer-events:none;white-space:pre;";

        const spaceSpan = document.createElement("span");
        spaceSpan.textContent = LIST_METRIC_SPACES;

        const monoSpan = document.createElement("span");
        monoSpan.style.cssText =
          "font-family:var(--font-mono);font-size:0.86em;font-weight:400;";
        monoSpan.textContent = LIST_METRIC_MONO;

        probe.append(spaceSpan, monoSpan);
        view.dom.appendChild(probe);

        this.probe = probe;
        this.spaceSpan = spaceSpan;
        this.monoSpan = monoSpan;
        this.scheduleMeasure();

        const fonts = document.fonts;
        if (fonts) {
          void fonts.ready.then(this.onFontsDone);
          fonts.addEventListener?.("loadingdone", this.onFontsDone);
        }
      }
    }

    update(update: ViewUpdate) {
      if (update.geometryChanged) {
        this.scheduleMeasure();
      }
    }

    private scheduleMeasure() {
      if (!this.probe || !this.spaceSpan || !this.monoSpan) return;
      const spaceSpan = this.spaceSpan;
      const monoSpan = this.monoSpan;
      this.view.requestMeasure({
        key: this,
        read: (v) => {
          if (this.destroyed || !v.dom.isConnected) return null;
          const fontSize = parseFloat(getComputedStyle(v.dom).fontSize);
          if (!Number.isFinite(fontSize) || fontSize <= 0) return null;
          const spaceW =
            spaceSpan.getBoundingClientRect().width / LIST_METRIC_SAMPLES;
          const monoW =
            monoSpan.getBoundingClientRect().width / LIST_METRIC_SAMPLES;
          if (spaceW <= 0 || monoW <= 0) return null;
          const spaceEm = `${(spaceW / fontSize).toFixed(5)}em`;
          const monoEm = `${(monoW / fontSize).toFixed(5)}em`;
          if (spaceEm === this.lastSpaceEm && monoEm === this.lastMonoEm) {
            return null;
          }
          return { spaceEm, monoEm };
        },
        write: (metrics, v) => {
          if (this.destroyed || !metrics) return;
          this.lastSpaceEm = metrics.spaceEm;
          this.lastMonoEm = metrics.monoEm;
          v.dom.style.setProperty("--list-space-w", metrics.spaceEm);
          v.dom.style.setProperty("--list-mono-ch", metrics.monoEm);
        },
      });
    }

    destroy() {
      this.destroyed = true;
      if (typeof document !== "undefined") {
        document.fonts?.removeEventListener?.("loadingdone", this.onFontsDone);
      }
      this.probe?.remove();
      this.probe = null;
      this.spaceSpan = null;
      this.monoSpan = null;
    }
  },
);
