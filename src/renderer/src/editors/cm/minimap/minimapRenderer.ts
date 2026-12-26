import type { EditorView } from "@codemirror/view";
import {
  collectWindowHighlightSpans,
  type MinimapDiagnosticSeverity,
  type MinimapGutterMarkKind,
  type MinimapOverlaySignals,
  type MinimapPalette,
} from "./minimapHighlights";
import {
  extractLineSegments,
  MINIMAP_MAX_COLS,
  MINIMAP_OVERVIEW_GUTTER_W,
  MINIMAP_ROW_HEIGHT,
  MINIMAP_SCAN_MAX_CHARS,
  visibleRowToDocLine,
  visibleRowToOverviewY,
  type ColoredDocSpan,
  type FoldIndex,
  type MinimapLayout,
} from "./minimapModel";

export type SliderInteractionState = "idle" | "hover" | "dragging";

export interface MinimapRenderParams {
  view: EditorView;
  width: number;
  height: number;
  dpr: number;
  layout: MinimapLayout;
  foldIndex: FoldIndex;
  palette: MinimapPalette;
  overlays: MinimapOverlaySignals;
  sliderState: SliderInteractionState;
  syntaxVersion: number;
  viewportSyntaxRef: unknown;
  semanticRef: unknown;
  foldVersion: number;
}

interface OffscreenCacheKey {
  width: number;
  height: number;
  dpr: number;
  docRef: unknown;
  windowFirstIntRow: number;
  windowLastIntRow: number;
  syntaxVersion: number;
  viewportSyntaxRef: unknown;
  semanticRef: unknown;
  foldVersion: number;
  themeKey: string;
  tabSize: number;
}

const CODE_PAD_LEFT = 6;
const CODE_PAD_RIGHT = MINIMAP_OVERVIEW_GUTTER_W + 3;

function sameCacheKey(
  a: OffscreenCacheKey | null,
  b: OffscreenCacheKey,
): boolean {
  if (!a) return false;
  return (
    a.width === b.width &&
    a.height === b.height &&
    a.dpr === b.dpr &&
    a.docRef === b.docRef &&
    a.windowFirstIntRow === b.windowFirstIntRow &&
    a.windowLastIntRow === b.windowLastIntRow &&
    a.syntaxVersion === b.syntaxVersion &&
    a.viewportSyntaxRef === b.viewportSyntaxRef &&
    a.semanticRef === b.semanticRef &&
    a.foldVersion === b.foldVersion &&
    a.themeKey === b.themeKey &&
    a.tabSize === b.tabSize
  );
}

function diagnosticColor(
  palette: MinimapPalette,
  sev: MinimapDiagnosticSeverity,
): string {
  if (sev === "error") return palette.diagError;
  if (sev === "warning") return palette.diagWarning;
  return palette.diagInfo;
}

function gutterColor(
  palette: MinimapPalette,
  kind: MinimapGutterMarkKind,
): string {
  if (kind === "added") return palette.gutterAdded;
  if (kind === "modified") return palette.gutterModified;
  return palette.gutterDeleted;
}

/**
 * HiDPI Canvas 2D renderer with an offscreen code-stripe backing cache.
 *
 * When scrolling does not shift `windowFirstIntRow` (and doc/theme/syntax are
 * unchanged), the code layer is blitted in one `drawImage` call (< 0.3ms) and
 * only the lightweight slider + overlay marks are redrawn.
 */
export class MinimapRenderer {
  private readonly ctx: CanvasRenderingContext2D | null;
  private readonly offscreen: HTMLCanvasElement;
  private readonly offCtx: CanvasRenderingContext2D | null;
  private cacheKey: OffscreenCacheKey | null = null;

  constructor(private readonly canvas: HTMLCanvasElement) {
    this.ctx = canvas.getContext("2d", { alpha: true });
    this.offscreen = document.createElement("canvas");
    this.offCtx = this.offscreen.getContext("2d", { alpha: true });
  }

  invalidateCodeCache() {
    this.cacheKey = null;
  }

  /**
   * Releases GPU / backing store memory when the minimap is hidden.
   */
  clearBuffers() {
    this.cacheKey = null;
    if (this.canvas.width !== 0 || this.canvas.height !== 0) {
      this.canvas.width = 0;
      this.canvas.height = 0;
    }
    if (this.offscreen.width !== 0 || this.offscreen.height !== 0) {
      this.offscreen.width = 0;
      this.offscreen.height = 0;
    }
  }

  render(params: MinimapRenderParams) {
    const ctx = this.ctx;
    const offCtx = this.offCtx;
    if (!ctx || !offCtx) return;

    const { width, height, dpr, layout, foldIndex, palette, overlays } = params;
    if (width <= 0 || height <= 0) return;

    const physW = Math.max(1, Math.round(width * dpr));
    const physH = Math.max(1, Math.round(height * dpr));

    if (this.canvas.width !== physW || this.canvas.height !== physH) {
      this.canvas.width = physW;
      this.canvas.height = physH;
    }

    const rowCount = layout.windowLastIntRow - layout.windowFirstIntRow + 1;
    const offPhysH = Math.max(
      physH,
      Math.round((rowCount + 1) * layout.rowPitch * dpr),
    );
    if (this.offscreen.width !== physW || this.offscreen.height !== offPhysH) {
      this.offscreen.width = physW;
      this.offscreen.height = offPhysH;
      this.cacheKey = null;
    }

    const nextKey: OffscreenCacheKey = {
      width,
      height,
      dpr,
      docRef: params.view.state.doc,
      windowFirstIntRow: layout.windowFirstIntRow,
      windowLastIntRow: layout.windowLastIntRow,
      syntaxVersion: params.syntaxVersion,
      viewportSyntaxRef: params.viewportSyntaxRef,
      semanticRef: params.semanticRef,
      foldVersion: params.foldVersion,
      themeKey: palette.themeKey,
      tabSize: params.view.state.tabSize,
    };

    const codeAreaW = Math.max(12, width - CODE_PAD_LEFT - CODE_PAD_RIGHT);
    const colWidth = codeAreaW / MINIMAP_MAX_COLS;

    // Pass 1: Rebuild offscreen code stripe cache only when needed
    if (!sameCacheKey(this.cacheKey, nextKey)) {
      this.renderCodeLayer(
        offCtx,
        physW,
        offPhysH,
        dpr,
        colWidth,
        params.view,
        layout,
        foldIndex,
        palette,
        overlays.gutterMarksByLine,
      );
      this.cacheKey = nextKey;
    }

    // Pass 2: Composite main canvas
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, physW, physH);

    // 2a. Cursor & selection background bands (underneath code stripes)
    const subRowPx =
      (layout.windowStartRow - layout.windowFirstIntRow) * layout.rowPitch;
    const rowPitchPx = layout.rowPitch;

    for (const cursorRow of overlays.cursorRows) {
      if (
        cursorRow < layout.windowFirstIntRow ||
        cursorRow > layout.windowLastIntRow
      )
        continue;
      const yCss = (cursorRow - layout.windowStartRow) * rowPitchPx;
      ctx.fillStyle = palette.cursorLine;
      ctx.fillRect(
        0,
        Math.round(yCss * dpr),
        physW,
        Math.max(1, Math.round(rowPitchPx * dpr)),
      );
    }

    if (overlays.selections.length > 0) {
      ctx.fillStyle = palette.selectionBg;
      for (const sel of overlays.selections) {
        if (
          sel.visibleRow < layout.windowFirstIntRow ||
          sel.visibleRow > layout.windowLastIntRow
        )
          continue;
        const yCss = (sel.visibleRow - layout.windowStartRow) * rowPitchPx;
        const xCss = CODE_PAD_LEFT + sel.startCol * colWidth;
        const wCss = sel.isFullLine
          ? codeAreaW
          : Math.max(2, (sel.endCol - sel.startCol) * colWidth);
        ctx.fillRect(
          Math.round(xCss * dpr),
          Math.round(yCss * dpr),
          Math.max(1, Math.round(wCss * dpr)),
          Math.max(1, Math.round(rowPitchPx * dpr)),
        );
      }
    }

    // 2b. Blit cached code stripes with exact sub-row scroll offset
    const srcY = Math.max(0, Math.round(subRowPx * dpr));
    const drawH = Math.min(physH, offPhysH - srcY);
    if (drawH > 0) {
      ctx.drawImage(this.offscreen, 0, srcY, physW, drawH, 0, 0, physW, drawH);
    }

    // 2c. Inline search match highlights inside the visible minimap window
    if (overlays.windowSearchMatches.length > 0) {
      for (const match of overlays.windowSearchMatches) {
        if (
          match.visibleRow < layout.windowFirstIntRow ||
          match.visibleRow > layout.windowLastIntRow
        )
          continue;
        const yCss = (match.visibleRow - layout.windowStartRow) * rowPitchPx;
        const xCss = CODE_PAD_LEFT + match.startCol * colWidth;
        const wCss = Math.max(3, (match.endCol - match.startCol) * colWidth);
        ctx.fillStyle = match.active
          ? palette.searchActive
          : palette.searchMatch;
        ctx.fillRect(
          Math.round(xCss * dpr),
          Math.round(yCss * dpr),
          Math.max(2, Math.round(wCss * dpr)),
          Math.max(1, Math.round(rowPitchPx * dpr)),
        );
      }
    }

    // 2d. Inline diagnostic accents inside visible minimap window
    if (overlays.diagnostics.length > 0) {
      const diagBarW = Math.max(2, Math.round(2 * dpr));
      for (const diag of overlays.diagnostics) {
        if (
          diag.visibleRow < layout.windowFirstIntRow ||
          diag.visibleRow > layout.windowLastIntRow
        )
          continue;
        const yCss = (diag.visibleRow - layout.windowStartRow) * rowPitchPx;
        ctx.fillStyle = diagnosticColor(palette, diag.severity);
        ctx.fillRect(
          Math.round(2 * dpr),
          Math.round(yCss * dpr),
          diagBarW,
          Math.max(1, Math.round(MINIMAP_ROW_HEIGHT * dpr)),
        );
      }
    }

    // 2e. Zed-style viewport slider
    const sliderY = Math.round(layout.sliderTop * dpr);
    const sliderH = Math.max(1, Math.round(layout.sliderHeight * dpr));
    ctx.fillStyle =
      params.sliderState === "dragging"
        ? palette.sliderDrag
        : params.sliderState === "hover"
          ? palette.sliderHover
          : palette.sliderIdle;
    ctx.fillRect(0, sliderY, physW, sliderH);

    // Subtle 1px top & bottom slider hairlines
    const hairlineH = Math.max(1, Math.round(dpr));
    ctx.fillStyle = palette.sliderBorder;
    ctx.fillRect(0, sliderY, physW, hairlineH);
    ctx.fillRect(
      0,
      Math.max(sliderY, sliderY + sliderH - hairlineH),
      physW,
      hairlineH,
    );

    // 2f. Rightmost 3px full-document overview ticks (cursor, search, diagnostics)
    const tickW = Math.max(2, Math.round(3 * dpr));
    const tickX = Math.max(0, physW - tickW);
    const tickH = Math.max(2, Math.round(2 * dpr));

    if (overlays.cursorRows.length > 0) {
      ctx.fillStyle = palette.cursorTick;
      for (const row of overlays.cursorRows) {
        const y = Math.round(
          visibleRowToOverviewY(row, layout.visibleLines, height) * dpr,
        );
        ctx.fillRect(tickX, y, tickW, tickH);
      }
    }

    if (overlays.overviewSearchRows.length > 0) {
      for (const item of overlays.overviewSearchRows) {
        const y = Math.round(
          visibleRowToOverviewY(item.visibleRow, layout.visibleLines, height) *
            dpr,
        );
        ctx.fillStyle = item.active
          ? palette.searchActive
          : palette.searchMatch;
        ctx.fillRect(tickX, y, tickW, tickH);
      }
    }

    if (overlays.diagnostics.length > 0) {
      for (const diag of overlays.diagnostics) {
        const y = Math.round(
          visibleRowToOverviewY(diag.visibleRow, layout.visibleLines, height) *
            dpr,
        );
        ctx.fillStyle = diagnosticColor(palette, diag.severity);
        ctx.fillRect(tickX, y, tickW, Math.max(tickH, Math.round(2.5 * dpr)));
      }
    }
  }

  private renderCodeLayer(
    ctx: CanvasRenderingContext2D,
    physW: number,
    physH: number,
    dpr: number,
    colWidth: number,
    view: EditorView,
    layout: MinimapLayout,
    foldIndex: FoldIndex,
    palette: MinimapPalette,
    gutterMarksByLine: ReadonlyMap<number, MinimapGutterMarkKind>,
  ) {
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, physW, physH);

    const doc = view.state.doc;
    const tabSize = view.state.tabSize;

    const firstDocLine = visibleRowToDocLine(
      foldIndex,
      layout.windowFirstIntRow,
    );
    const lastDocLine = visibleRowToDocLine(foldIndex, layout.windowLastIntRow);
    const winFrom = doc.line(firstDocLine).from;
    const winTo = doc.line(lastDocLine).to;

    const windowSpans = collectWindowHighlightSpans(view, winFrom, winTo);

    const stripeH = Math.max(1, Math.round(MINIMAP_ROW_HEIGHT * dpr));
    const minStripeW = Math.max(1, Math.round(dpr));
    const codeAlpha = palette.isDark ? 0.74 : 0.68;
    const commentAlpha = palette.isDark ? 0.46 : 0.44;
    const gutterBarW = Math.max(1, Math.round(2 * dpr));

    let spanCursor = 0;

    for (
      let vRow = layout.windowFirstIntRow;
      vRow <= layout.windowLastIntRow;
      vRow += 1
    ) {
      const docLineNum = visibleRowToDocLine(foldIndex, vRow);
      const lineObj = doc.line(docLineNum);
      const yPhys = Math.round(
        (vRow - layout.windowFirstIntRow) * layout.rowPitch * dpr,
      );

      // Advance windowSpans cursor to current line
      while (
        spanCursor < windowSpans.length &&
        windowSpans[spanCursor].to <= lineObj.from
      ) {
        spanCursor += 1;
      }

      // Slice overlapping spans for this line without copying when empty
      const lineSpans: ColoredDocSpan[] = [];
      let sIdx = spanCursor;
      while (sIdx < windowSpans.length && windowSpans[sIdx].from < lineObj.to) {
        lineSpans.push(windowSpans[sIdx]);
        sIdx += 1;
      }

      // Optional git gutter stripe on far-left edge
      const gutterKind = gutterMarksByLine.get(docLineNum);
      if (gutterKind) {
        ctx.globalAlpha = 0.85;
        ctx.fillStyle = gutterColor(palette, gutterKind);
        ctx.fillRect(Math.round(1 * dpr), yPhys, gutterBarW, stripeH);
      }

      // Subtle fold header indicator on left edge
      if (foldIndex.foldStartLines.has(docLineNum)) {
        ctx.globalAlpha = 0.65;
        ctx.fillStyle = palette.foldMarker;
        ctx.fillRect(
          Math.round(2 * dpr),
          yPhys,
          Math.max(2, Math.round(2.5 * dpr)),
          stripeH,
        );
      }

      if (lineObj.length === 0) continue;

      const segments = extractLineSegments(
        lineObj.text,
        lineObj.from,
        tabSize,
        lineSpans,
        "plain",
        MINIMAP_MAX_COLS,
        MINIMAP_SCAN_MAX_CHARS,
      );

      for (const seg of segments) {
        const color = palette.tokenColors[seg.colorKey] ?? palette.defaultText;
        ctx.globalAlpha =
          seg.colorKey === "comment" || seg.colorKey === "punctuation"
            ? commentAlpha
            : codeAlpha;
        ctx.fillStyle = color;
        const xPhys = Math.round(
          (CODE_PAD_LEFT + seg.startCol * colWidth) * dpr,
        );
        const wPhys = Math.max(
          minStripeW,
          Math.round((seg.endCol - seg.startCol) * colWidth * dpr),
        );
        ctx.fillRect(xPhys, yPhys, wPhys, stripeH);
      }
    }

    ctx.globalAlpha = 1;
  }
}
