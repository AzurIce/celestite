import { forEachDiagnostic } from "@codemirror/lint";
import { getSearchQuery, searchPanelOpen } from "@codemirror/search";
import { Facet, type EditorState } from "@codemirror/state";
import type { DecorationSet, EditorView } from "@codemirror/view";
import { semanticMarks, semanticMode } from "../../../highlighting/semantic";
import {
  getViewportSyntaxMarks,
  minimapSyntaxField,
} from "../../../highlighting/syntax";
import type { TokenKind } from "../../../highlighting/tokens";
import {
  docLineToVisibleRow,
  MINIMAP_MAX_COLS,
  MINIMAP_SCAN_MAX_CHARS,
  type ColoredDocSpan,
  type FoldIndex,
} from "./minimapModel";

export type MinimapGutterMarkKind = "added" | "modified" | "deleted";

export interface MinimapGutterMark {
  /** 1-based inclusive start line. */
  fromLine: number;
  /** 1-based inclusive end line. */
  toLine: number;
  kind: MinimapGutterMarkKind;
}

/**
 * Optional extension slot for future line-level git diff/hunk indicators.
 * Zero-cost when unused.
 */
export const minimapGutterMarks = Facet.define<
  readonly MinimapGutterMark[],
  readonly MinimapGutterMark[]
>({
  combine: (values) => values.flat(),
});

export type MinimapDiagnosticSeverity = "error" | "warning" | "info" | "hint";

export interface MinimapDiagnosticMark {
  docLine: number;
  visibleRow: number;
  severity: MinimapDiagnosticSeverity;
}

export interface MinimapSearchMark {
  docLine: number;
  visibleRow: number;
  startCol: number;
  endCol: number;
  active: boolean;
}

export interface MinimapSelectionSpan {
  visibleRow: number;
  startCol: number;
  endCol: number;
  isFullLine: boolean;
}

export interface MinimapPalette {
  readonly themeKey: string;
  readonly isDark: boolean;
  readonly background: string;
  readonly border: string;
  readonly tokenColors: Readonly<Record<string, string>>;
  readonly defaultText: string;
  readonly commentColor: string;
  readonly sliderIdle: string;
  readonly sliderHover: string;
  readonly sliderDrag: string;
  readonly sliderBorder: string;
  readonly cursorLine: string;
  readonly cursorTick: string;
  readonly selectionBg: string;
  readonly searchMatch: string;
  readonly searchActive: string;
  readonly diagError: string;
  readonly diagWarning: string;
  readonly diagInfo: string;
  readonly foldMarker: string;
  readonly gutterAdded: string;
  readonly gutterModified: string;
  readonly gutterDeleted: string;
}

export interface MinimapOverlaySignals {
  readonly cursorRows: readonly number[];
  readonly selections: readonly MinimapSelectionSpan[];
  readonly windowSearchMatches: readonly MinimapSearchMark[];
  readonly overviewSearchRows: readonly {
    visibleRow: number;
    active: boolean;
  }[];
  readonly diagnostics: readonly MinimapDiagnosticMark[];
  readonly gutterMarksByLine: ReadonlyMap<number, MinimapGutterMarkKind>;
}

const MAX_SEARCH_OVERVIEW_MATCHES = 2000;
const SEARCH_SCAN_BUDGET_MS = 4;

const TOKEN_CSS_VAR: Record<TokenKind, string> = {
  added: "--git-added",
  removed: "--git-conflict",
  modified: "--git-modified",
  error: "--git-conflict",
  warning: "--git-modified",
  plain: "--text-secondary",
  variable: "--text-primary",
  property: "--text-primary",
  keyword: "--syn-keyword",
  function: "--syn-function",
  type: "--syn-type",
  namespace: "--syn-namespace",
  parameter: "--syn-parameter",
  string: "--syn-string",
  escape: "--syn-namespace",
  number: "--syn-number",
  path: "--syn-path",
  comment: "--syn-comment",
  operator: "--syn-operator",
  punctuation: "--text-muted",
  marker: "--syn-keyword",
  title: "--text-primary",
  strong: "--text-primary",
  emphasis: "--text-secondary",
  strike: "--text-muted",
  literal: "--text-secondary",
  url: "--syn-path",
  reference: "--syn-function",
};

const classToKindCache = new Map<string, string | null>();

function extractTokenKindFromClass(cls: string | undefined): string | null {
  if (!cls) return null;
  const cached = classToKindCache.get(cls);
  if (cached !== undefined) return cached;
  const match = /\bcm-hl-([a-z]+)\b/.exec(cls);
  const kind = match ? match[1] : null;
  classToKindCache.set(cls, kind);
  return kind;
}

function readCssColor(
  styles: CSSStyleDeclaration,
  varName: string,
  fallback: string,
): string {
  const val = styles.getPropertyValue(varName).trim();
  return val || fallback;
}

export function resolveMinimapPalette(dom: HTMLElement): MinimapPalette {
  const styles = getComputedStyle(dom);
  const rootTheme = document.documentElement.dataset.theme;
  const isDark =
    rootTheme === "dark" ||
    (rootTheme !== "light" &&
      typeof window !== "undefined" &&
      window.matchMedia?.("(prefers-color-scheme: dark)").matches);

  const bg = readCssColor(
    styles,
    "--bg-canvas",
    isDark ? "#161617" : "#ffffff",
  );
  const border = readCssColor(
    styles,
    "--border-subtle",
    isDark ? "rgba(255, 255, 255, 0.06)" : "rgba(24, 24, 27, 0.06)",
  );
  const textPrimary = readCssColor(
    styles,
    "--text-primary",
    isDark ? "#ececee" : "#18181b",
  );
  const textSecondary = readCssColor(
    styles,
    "--text-secondary",
    isDark ? "#a0a0a8" : "#52525b",
  );
  const textMuted = readCssColor(
    styles,
    "--text-muted",
    isDark ? "#686870" : "#8a8a93",
  );
  const synComment = readCssColor(styles, "--syn-comment", textMuted);
  const synFunction = readCssColor(
    styles,
    "--syn-function",
    isDark ? "#7ab3df" : "#1f5c8a",
  );
  const gitAdded = readCssColor(
    styles,
    "--git-added",
    isDark ? "#6cc288" : "#2d7a47",
  );
  const gitModified = readCssColor(
    styles,
    "--git-modified",
    isDark ? "#d8a64f" : "#9a6715",
  );
  const gitConflict = readCssColor(
    styles,
    "--git-conflict",
    isDark ? "#e06c6c" : "#b83737",
  );

  const tokenColors: Record<string, string> = {};
  for (const [kind, cssVar] of Object.entries(TOKEN_CSS_VAR)) {
    tokenColors[kind] = readCssColor(styles, cssVar, textSecondary);
  }
  tokenColors.plain = textSecondary;

  return {
    themeKey: `${isDark ? "dark" : "light"}:${bg}:${textPrimary}:${tokenColors.keyword}`,
    isDark,
    background: bg,
    border,
    tokenColors,
    defaultText: textSecondary,
    commentColor: synComment,
    sliderIdle: isDark
      ? "rgba(255, 255, 255, 0.07)"
      : "rgba(24, 24, 27, 0.065)",
    sliderHover: isDark
      ? "rgba(255, 255, 255, 0.115)"
      : "rgba(24, 24, 27, 0.105)",
    sliderDrag: isDark
      ? "rgba(255, 255, 255, 0.165)"
      : "rgba(24, 24, 27, 0.15)",
    sliderBorder: isDark
      ? "rgba(255, 255, 255, 0.14)"
      : "rgba(24, 24, 27, 0.13)",
    cursorLine: isDark
      ? "rgba(236, 236, 238, 0.10)"
      : "rgba(24, 24, 27, 0.075)",
    cursorTick: isDark ? "rgba(236, 236, 238, 0.55)" : "rgba(24, 24, 27, 0.45)",
    selectionBg: isDark
      ? "rgba(122, 179, 223, 0.28)"
      : "rgba(31, 92, 138, 0.22)",
    searchMatch: isDark
      ? "rgba(216, 166, 79, 0.55)"
      : "rgba(196, 128, 22, 0.45)",
    searchActive: gitModified,
    diagError: gitConflict,
    diagWarning: gitModified,
    diagInfo: synFunction,
    foldMarker: textMuted,
    gutterAdded: gitAdded,
    gutterModified: gitModified,
    gutterDeleted: gitConflict,
  };
}

function collectDecorationsInRange(
  set: DecorationSet,
  from: number,
  to: number,
  out: ColoredDocSpan[],
) {
  if (!set || set.size === 0 || from >= to) return;
  set.between(from, to, (a, b, value) => {
    const cls = (value.spec as { class?: string } | undefined)?.class;
    const kind = extractTokenKindFromClass(cls);
    if (kind && b > a) {
      out.push({
        from: Math.max(a, from),
        to: Math.min(b, to),
        colorKey: kind,
      });
    }
  });
}

/**
 * Merges available highlight sources (Tree-sitter minimap window + main
 * viewport Tree-sitter marks + full-document LSP `semanticMarks`) for the
 * document range `[winFrom, winTo]`, returning a non-overlapping sorted array
 * of colored spans suitable for fast per-line stripe extraction.
 */
export function collectWindowHighlightSpans(
  view: EditorView,
  winFrom: number,
  winTo: number,
): ColoredDocSpan[] {
  if (winFrom >= winTo) return [];
  const state = view.state;
  const mode = state.facet(semanticMode);
  const semMarks = state.field(semanticMarks, false);
  const hasSemantic = Boolean(semMarks && semMarks.size > 0);
  const useSemanticOnly = mode === "full" && hasSemantic;

  const baseSpans: ColoredDocSpan[] = [];

  if (!useSemanticOnly) {
    // 1. Low-priority Tree-sitter minimap window snapshot
    const miniSnap = state.field(minimapSyntaxField, false);
    if (miniSnap && miniSnap.tokens.length > 0) {
      for (const tok of miniSnap.tokens) {
        if (tok.to <= winFrom) continue;
        if (tok.from >= winTo) break;
        baseSpans.push({
          from: Math.max(tok.from, winFrom),
          to: Math.min(tok.to, winTo),
          colorKey: tok.kind,
        });
      }
    }

    // 2. Main editor viewport Tree-sitter marks (immediately available on open)
    const vpMarks = getViewportSyntaxMarks(view);
    if (vpMarks.size > 0) {
      collectDecorationsInRange(vpMarks, winFrom, winTo, baseSpans);
    }
  }

  // 3. LSP semantic tokens (full-document DecorationSet, highest priority)
  const overlaySpans: ColoredDocSpan[] = [];
  if (mode !== "off" && semMarks && semMarks.size > 0) {
    collectDecorationsInRange(semMarks, winFrom, winTo, overlaySpans);
  }

  if (baseSpans.length === 0 && overlaySpans.length === 0) return [];
  if (overlaySpans.length === 0) return normalizeSpans(baseSpans);
  if (baseSpans.length === 0) return normalizeSpans(overlaySpans);

  return mergeOverlaySpans(
    normalizeSpans(baseSpans),
    normalizeSpans(overlaySpans),
  );
}

/**
 * Sorts and flattens potentially nested spans (preferring narrower/later spans).
 */
function normalizeSpans(spans: ColoredDocSpan[]): ColoredDocSpan[] {
  if (spans.length <= 1) return spans;
  spans.sort((a, b) => a.from - b.from || a.to - b.to);
  const result: ColoredDocSpan[] = [];
  for (const span of spans) {
    if (span.to <= span.from) continue;
    const prev = result[result.length - 1];
    if (!prev || span.from >= prev.to) {
      result.push(span);
    } else if (span.to > prev.to) {
      result.push({ from: prev.to, to: span.to, colorKey: span.colorKey });
    }
  }
  return result;
}

/**
 * Overlays higher-priority semantic spans on top of syntax spans.
 */
function mergeOverlaySpans(
  base: ColoredDocSpan[],
  overlay: ColoredDocSpan[],
): ColoredDocSpan[] {
  const result: ColoredDocSpan[] = [];
  let bi = 0;
  let oi = 0;
  let cursor = 0;

  while (bi < base.length || oi < overlay.length) {
    while (bi < base.length && base[bi].to <= cursor) bi += 1;
    while (oi < overlay.length && overlay[oi].to <= cursor) oi += 1;

    const b = bi < base.length ? base[bi] : null;
    const o = oi < overlay.length ? overlay[oi] : null;
    if (!b && !o) break;

    if (o && (!b || o.from <= Math.max(b.from, cursor))) {
      const start = Math.max(o.from, cursor);
      if (o.to > start) {
        result.push({ from: start, to: o.to, colorKey: o.colorKey });
        cursor = o.to;
      }
      oi += 1;
    } else if (b) {
      const start = Math.max(b.from, cursor);
      const end = o && o.from < b.to ? o.from : b.to;
      if (end > start) {
        result.push({ from: start, to: end, colorKey: b.colorKey });
        cursor = end;
      }
      if (end >= b.to) bi += 1;
    }
  }
  return result;
}

function charOffsetToVisualCol(
  lineText: string,
  offsetInLine: number,
  tabSize: number,
): number {
  const limit = Math.min(lineText.length, offsetInLine, MINIMAP_SCAN_MAX_CHARS);
  const safeTab = Math.max(1, Math.min(16, Math.floor(tabSize) || 2));
  let col = 0;
  for (let i = 0; i < limit && col < MINIMAP_MAX_COLS; i += 1) {
    if (lineText.charCodeAt(i) === 0x09) {
      col += safeTab - (col % safeTab);
    } else {
      col += 1;
    }
  }
  return Math.min(col, MINIMAP_MAX_COLS);
}

const SEVERITY_RANK: Record<MinimapDiagnosticSeverity, number> = {
  hint: 0,
  info: 1,
  warning: 2,
  error: 3,
};

/**
 * Collects cursor/selection ranges, search matches, LSP diagnostics, and
 * optional gutter marks for overlay & overview-rail rendering.
 */
export function collectOverlaySignals(
  state: EditorState,
  foldIndex: FoldIndex,
  winFirstDocLine: number,
  winLastDocLine: number,
): MinimapOverlaySignals {
  const doc = state.doc;
  const tabSize = state.tabSize;

  // 1. Cursors & selections (multi-cursor supported)
  const cursorRowSet = new Set<number>();
  const selections: MinimapSelectionSpan[] = [];
  for (const range of state.selection.ranges) {
    const headLine = doc.lineAt(range.head).number;
    cursorRowSet.add(docLineToVisibleRow(foldIndex, headLine));

    if (!range.empty) {
      const fromLine = doc.lineAt(range.from).number;
      const toLine = doc.lineAt(range.to).number;
      const clampedStart = Math.max(fromLine, winFirstDocLine);
      const clampedEnd = Math.min(toLine, winLastDocLine);
      for (let ln = clampedStart; ln <= clampedEnd; ln += 1) {
        const lineObj = doc.line(ln);
        const startOffset = ln === fromLine ? range.from - lineObj.from : 0;
        const endOffset =
          ln === toLine ? range.to - lineObj.from : lineObj.length;
        const startCol = charOffsetToVisualCol(
          lineObj.text,
          startOffset,
          tabSize,
        );
        const endCol = Math.max(
          startCol + 1,
          charOffsetToVisualCol(lineObj.text, endOffset, tabSize),
        );
        selections.push({
          visibleRow: docLineToVisibleRow(foldIndex, ln),
          startCol,
          endCol,
          isFullLine: ln > fromLine && ln < toLine,
        });
      }
    }
  }

  // 2. Search matches (CM6 @codemirror/search)
  const windowSearchMatches: MinimapSearchMark[] = [];
  const overviewSearchRows: { visibleRow: number; active: boolean }[] = [];
  const panelOpen = searchPanelOpen(state);
  const query = panelOpen ? getSearchQuery(state) : null;
  if (query && query.valid) {
    const mainSel = state.selection.main;
    const winFrom = doc.line(Math.max(1, winFirstDocLine)).from;
    const winTo = doc.line(Math.min(doc.lines, winLastDocLine)).to;

    // 2a. Detailed matches inside visible minimap window
    const winCursor = query.getCursor(state, winFrom, winTo);
    let winCount = 0;
    for (
      let item = winCursor.next();
      !item.done && winCount < MAX_SEARCH_OVERVIEW_MATCHES;
      item = winCursor.next()
    ) {
      const { from, to } = item.value;
      if (to <= from) continue;
      winCount += 1;
      const lineObj = doc.lineAt(from);
      const startCol = charOffsetToVisualCol(
        lineObj.text,
        from - lineObj.from,
        tabSize,
      );
      const endCol = Math.max(
        startCol + 1,
        charOffsetToVisualCol(
          lineObj.text,
          Math.min(lineObj.length, to - lineObj.from),
          tabSize,
        ),
      );
      const active = mainSel.from === from && mainSel.to === to;
      windowSearchMatches.push({
        docLine: lineObj.number,
        visibleRow: docLineToVisibleRow(foldIndex, lineObj.number),
        startCol,
        endCol,
        active,
      });
    }

    // 2b. Full-document overview ticks (capped by count & time budget)
    const startMs =
      typeof performance !== "undefined" ? performance.now() : Date.now();
    const allCursor = query.getCursor(state, 0, doc.length);
    const seenRow = new Map<number, boolean>();
    let totalCount = 0;
    for (
      let item = allCursor.next();
      !item.done && totalCount < MAX_SEARCH_OVERVIEW_MATCHES;
      item = allCursor.next()
    ) {
      if ((totalCount & 63) === 63) {
        const now =
          typeof performance !== "undefined" ? performance.now() : Date.now();
        if (now - startMs > SEARCH_SCAN_BUDGET_MS) break;
      }
      const { from, to } = item.value;
      if (to <= from) continue;
      totalCount += 1;
      const ln = doc.lineAt(from).number;
      const vRow = docLineToVisibleRow(foldIndex, ln);
      const active = mainSel.from === from && mainSel.to === to;
      const prev = seenRow.get(vRow);
      if (prev === undefined || (active && !prev)) {
        seenRow.set(vRow, active);
      }
    }
    for (const [visibleRow, active] of seenRow) {
      overviewSearchRows.push({ visibleRow, active });
    }
  }

  // 3. LSP diagnostics via @codemirror/lint (aggregated per line: error > warning > info)
  const diagByLine = new Map<number, MinimapDiagnosticSeverity>();
  forEachDiagnostic(state, (diag, from) => {
    const safePos = Math.max(0, Math.min(from, doc.length));
    const ln = doc.lineAt(safePos).number;
    const sev = (diag.severity ?? "error") as MinimapDiagnosticSeverity;
    const prev = diagByLine.get(ln);
    if (!prev || SEVERITY_RANK[sev] > SEVERITY_RANK[prev]) {
      diagByLine.set(ln, sev);
    }
  });
  const diagnostics: MinimapDiagnosticMark[] = [];
  for (const [docLine, severity] of diagByLine) {
    diagnostics.push({
      docLine,
      visibleRow: docLineToVisibleRow(foldIndex, docLine),
      severity,
    });
  }

  // 4. Optional future git/gutter marks facet
  const gutterMarksByLine = new Map<number, MinimapGutterMarkKind>();
  const rawGutter = state.facet(minimapGutterMarks);
  for (const mark of rawGutter) {
    const fromLn = Math.max(winFirstDocLine, mark.fromLine);
    const toLn = Math.min(winLastDocLine, mark.toLine);
    for (let ln = fromLn; ln <= toLn; ln += 1) {
      gutterMarksByLine.set(ln, mark.kind);
    }
  }

  return {
    cursorRows: Array.from(cursorRowSet),
    selections,
    windowSearchMatches,
    overviewSearchRows,
    diagnostics,
    gutterMarksByLine,
  };
}
