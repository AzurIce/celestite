import { foldedRanges } from "@codemirror/language";
import { Facet, type Extension } from "@codemirror/state";
import { EditorView, ViewPlugin, type ViewUpdate } from "@codemirror/view";
import type { MinimapMode } from "../../../../../shared/ipc";
import { semanticMarks } from "../../../highlighting/semantic";
import {
  getViewportSyntaxMarks,
  minimapSyntaxField,
  requestMinimapSyntax,
} from "../../../highlighting/syntax";
import {
  collectOverlaySignals,
  resolveMinimapPalette,
  type MinimapPalette,
} from "./minimapHighlights";
import {
  buildFoldIndex,
  clickYToScrollTarget,
  computeMinimapLayout,
  docLineToVisibleRow,
  MINIMAP_RIGHT_GUTTER,
  MINIMAP_ROW_PITCH,
  MINIMAP_WIDTH,
  shouldShowMinimap,
  sliderTopToScrollTop,
  visibleRowToDocLine,
  type FoldIndex,
  type MinimapLayout,
} from "./minimapModel";
import {
  MinimapRenderer,
  type SliderInteractionState,
} from "./minimapRenderer";

export interface MinimapOptions {
  mode: MinimapMode;
}

const minimapModeFacet = Facet.define<MinimapMode, MinimapMode>({
  combine: (values) => values[0] ?? "auto",
});

const minimapTheme = EditorView.theme({
  "&": {
    position: "relative",
  },
  ".cm-content": {
    paddingRight: "calc(24px + var(--cm-minimap-pad, 0px))",
  },
  ".cm-minimap": {
    position: "absolute",
    right: `${MINIMAP_RIGHT_GUTTER}px`,
    width: `${MINIMAP_WIDTH}px`,
    zIndex: "4",
    overflow: "hidden",
    userSelect: "none",
    WebkitUserSelect: "none",
    backgroundColor: "var(--bg-canvas)",
    borderLeft: "1px solid var(--border-subtle)",
    boxSizing: "border-box",
    cursor: "default",
    touchAction: "none",
  },
  ".cm-minimap-canvas": {
    display: "block",
    width: "100%",
    height: "100%",
    pointerEvents: "none",
  },
});

function computeViewportRows(
  view: EditorView,
  foldIndex: FoldIndex,
): { viewportStartRow: number; viewportEndRow: number } {
  const scroller = view.scrollDOM;
  const scrollTop = Math.max(0, scroller.scrollTop);
  const clientHeight = Math.max(1, scroller.clientHeight);
  const doc = view.state.doc;

  try {
    const topBlock = view.lineBlockAtHeight(scrollTop);
    const bottomBlock = view.lineBlockAtHeight(
      Math.max(0, scrollTop + clientHeight - 1),
    );
    const startDocLine = doc.lineAt(topBlock.from).number;
    const endDocLine = doc.lineAt(bottomBlock.to).number;

    const startRowBase = docLineToVisibleRow(foldIndex, startDocLine);
    const endRowBase = docLineToVisibleRow(foldIndex, endDocLine);

    const startFrac =
      topBlock.height > 0
        ? Math.max(0, Math.min(1, (scrollTop - topBlock.top) / topBlock.height))
        : 0;
    const endFrac =
      bottomBlock.height > 0
        ? Math.max(
            0,
            Math.min(
              1,
              (scrollTop + clientHeight - bottomBlock.top) / bottomBlock.height,
            ),
          )
        : 1;

    const viewportStartRow = startRowBase + startFrac;
    const viewportEndRow = Math.max(viewportStartRow + 1, endRowBase + endFrac);
    return { viewportStartRow, viewportEndRow };
  } catch {
    const lineH = Math.max(1, view.defaultLineHeight || 20);
    const viewportStartRow = scrollTop / lineH;
    const viewportEndRow = viewportStartRow + Math.max(1, clientHeight / lineH);
    return { viewportStartRow, viewportEndRow };
  }
}

class MinimapPlugin {
  private readonly container: HTMLDivElement;
  private readonly canvas: HTMLCanvasElement;
  private readonly renderer: MinimapRenderer;
  private readonly resizeObserver: ResizeObserver;
  private readonly themeObserver: MutationObserver;
  private palette: MinimapPalette;
  private foldIndex: FoldIndex;
  private lastFoldedRef: unknown = null;
  private foldVersion = 0;
  private lastLayout: MinimapLayout | null = null;
  private lastHighlightWindowKey = "";
  private visible = false;
  private rafId: number | null = null;
  private dragRafId: number | null = null;
  private pendingDragScrollTop: number | null = null;
  private sliderState: SliderInteractionState = "idle";
  private dragging = false;
  private dragPointerId: number | null = null;
  private dragGrabOffset = 0;
  private destroyed = false;

  constructor(private readonly view: EditorView) {
    this.container = document.createElement("div");
    this.container.className = "cm-minimap";
    this.container.setAttribute("aria-hidden", "true");
    this.container.dataset.minimap = "true";
    this.container.style.display = "none";

    this.canvas = document.createElement("canvas");
    this.canvas.className = "cm-minimap-canvas";
    this.container.appendChild(this.canvas);

    this.view.dom.appendChild(this.container);
    this.renderer = new MinimapRenderer(this.canvas);
    this.palette = resolveMinimapPalette(this.view.dom);

    const folded = foldedRanges(this.view.state);
    this.lastFoldedRef = folded;
    this.foldIndex = buildFoldIndex(this.view.state.doc, folded);

    this.view.scrollDOM.addEventListener("scroll", this.onScroll, {
      passive: true,
    });
    this.container.addEventListener("pointerdown", this.onPointerDown);
    this.container.addEventListener("pointermove", this.onPointerMove);
    this.container.addEventListener("pointerup", this.onPointerUp);
    this.container.addEventListener("pointercancel", this.onPointerUp);
    this.container.addEventListener("pointerleave", this.onPointerLeave);
    this.container.addEventListener("wheel", this.onWheel, { passive: false });

    this.resizeObserver = new ResizeObserver(() => {
      this.scheduleRender();
    });
    this.resizeObserver.observe(this.view.dom);
    this.resizeObserver.observe(this.view.scrollDOM);

    this.themeObserver = new MutationObserver(() => {
      this.palette = resolveMinimapPalette(this.view.dom);
      this.renderer.invalidateCodeCache();
      this.scheduleRender();
    });
    this.themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme", "style"],
    });

    this.scheduleRender();
  }

  update(update: ViewUpdate) {
    const folded = foldedRanges(update.state);
    if (update.docChanged || folded !== this.lastFoldedRef) {
      this.lastFoldedRef = folded;
      this.foldIndex = buildFoldIndex(update.state.doc, folded);
      this.foldVersion += 1;
      if (update.docChanged) {
        this.lastHighlightWindowKey = "";
      }
    }

    const modeChanged =
      update.startState.facet(minimapModeFacet) !==
      update.state.facet(minimapModeFacet);
    if (
      update.docChanged ||
      update.selectionSet ||
      update.viewportChanged ||
      update.geometryChanged ||
      modeChanged ||
      update.transactions.some((tr) => tr.effects.length > 0)
    ) {
      this.scheduleRender();
    }
  }

  private readonly onScroll = () => {
    this.scheduleRender();
  };

  private getPointerLocalY(e: PointerEvent): number {
    const rect = this.container.getBoundingClientRect();
    return e.clientY - rect.top;
  }

  private isOverSlider(y: number): boolean {
    if (!this.lastLayout) return false;
    return (
      y >= this.lastLayout.sliderTop &&
      y <= this.lastLayout.sliderTop + this.lastLayout.sliderHeight
    );
  }

  private readonly onPointerDown = (e: PointerEvent) => {
    if (e.button !== 0 || !this.visible || !this.lastLayout) return;
    e.preventDefault();
    e.stopPropagation();

    const y = this.getPointerLocalY(e);
    const scroller = this.view.scrollDOM;
    const maxScrollTop = Math.max(
      0,
      scroller.scrollHeight - scroller.clientHeight,
    );

    this.dragging = true;
    this.dragPointerId = e.pointerId;
    this.sliderState = "dragging";
    try {
      this.container.setPointerCapture(e.pointerId);
    } catch {
      // Synthetic pointer events in tests may not have an active pointerId.
    }

    if (this.isOverSlider(y)) {
      this.dragGrabOffset = y - this.lastLayout.sliderTop;
      this.scheduleRender();
    } else {
      const target = clickYToScrollTarget(
        this.lastLayout,
        y,
        maxScrollTop,
        this.foldIndex,
      );
      this.dragGrabOffset = this.lastLayout.sliderHeight / 2;
      scroller.scrollTop = target.targetScrollTop;
      this.scheduleRender();
    }
  };

  private readonly onPointerMove = (e: PointerEvent) => {
    if (!this.visible || !this.lastLayout) return;
    const y = this.getPointerLocalY(e);

    if (this.dragging) {
      e.preventDefault();
      const scroller = this.view.scrollDOM;
      const maxScrollTop = Math.max(
        0,
        scroller.scrollHeight - scroller.clientHeight,
      );
      const nextSliderTop = y - this.dragGrabOffset;
      this.pendingDragScrollTop = sliderTopToScrollTop(
        this.lastLayout,
        nextSliderTop,
        maxScrollTop,
      );
      if (this.dragRafId === null) {
        this.dragRafId = requestAnimationFrame(() => {
          this.dragRafId = null;
          if (this.destroyed || this.pendingDragScrollTop === null) return;
          const next = this.pendingDragScrollTop;
          this.pendingDragScrollTop = null;
          this.view.scrollDOM.scrollTop = next;
          this.scheduleRender();
        });
      }
      return;
    }

    const nextState: SliderInteractionState = this.isOverSlider(y)
      ? "hover"
      : "idle";
    if (nextState !== this.sliderState) {
      this.sliderState = nextState;
      this.scheduleRender();
    }
  };

  private readonly onPointerUp = (e: PointerEvent) => {
    if (!this.dragging) return;
    if (this.dragPointerId !== null) {
      try {
        this.container.releasePointerCapture(this.dragPointerId);
      } catch {
        // Ignore if capture was already released.
      }
    }
    this.dragging = false;
    this.dragPointerId = null;
    const y = this.getPointerLocalY(e);
    this.sliderState = this.isOverSlider(y) ? "hover" : "idle";
    this.scheduleRender();
  };

  private readonly onPointerLeave = () => {
    if (this.dragging) return;
    if (this.sliderState !== "idle") {
      this.sliderState = "idle";
      this.scheduleRender();
    }
  };

  private readonly onWheel = (e: WheelEvent) => {
    if (!this.visible) return;
    e.preventDefault();
    const scroller = this.view.scrollDOM;
    const lineH = this.view.defaultLineHeight || 20;
    const scale =
      e.deltaMode === WheelEvent.DOM_DELTA_LINE
        ? lineH
        : e.deltaMode === WheelEvent.DOM_DELTA_PAGE
          ? scroller.clientHeight
          : 1;
    if (e.deltaY !== 0) {
      scroller.scrollTop += e.deltaY * scale;
    }
    if (e.deltaX !== 0) {
      scroller.scrollLeft += e.deltaX * scale;
    }
  };

  private scheduleRender() {
    if (this.destroyed || this.rafId !== null) return;
    this.rafId = requestAnimationFrame(() => {
      this.rafId = null;
      if (!this.destroyed) {
        this.renderNow();
      }
    });
  }

  private setVisible(nextVisible: boolean) {
    if (this.visible === nextVisible) return;
    this.visible = nextVisible;
    if (nextVisible) {
      this.container.style.display = "block";
      this.view.dom.style.setProperty(
        "--cm-minimap-pad",
        `${MINIMAP_WIDTH + MINIMAP_RIGHT_GUTTER}px`,
      );
    } else {
      this.container.style.display = "none";
      this.view.dom.style.setProperty("--cm-minimap-pad", "0px");
      this.renderer.clearBuffers();
      this.lastLayout = null;
      this.lastHighlightWindowKey = "";
      requestMinimapSyntax(this.view, null);
    }
  }

  private renderNow() {
    const mode = this.view.state.facet(minimapModeFacet);
    const scroller = this.view.scrollDOM;
    const editorWidth = this.view.dom.clientWidth;
    const clientHeight = scroller.clientHeight;
    const scrollHeight = scroller.scrollHeight;

    const show =
      clientHeight > 0 &&
      shouldShowMinimap({
        mode,
        editorWidth,
        scrollHeight,
        clientHeight,
      });

    this.setVisible(show);
    if (!show) return;

    // Align vertically with `.cm-scroller` (automatically clears top search
    // panel `.cm-panels-top` and bottom horizontal scrollbar).
    const topPx = scroller.offsetTop;
    const heightPx = clientHeight;
    if (this.container.style.top !== `${topPx}px`) {
      this.container.style.top = `${topPx}px`;
    }
    if (this.container.style.height !== `${heightPx}px`) {
      this.container.style.height = `${heightPx}px`;
    }

    const maxScrollTop = Math.max(0, scrollHeight - clientHeight);
    const { viewportStartRow, viewportEndRow } = computeViewportRows(
      this.view,
      this.foldIndex,
    );

    const layout = computeMinimapLayout({
      visibleLines: this.foldIndex.visibleLines,
      canvasHeight: heightPx,
      viewportStartRow,
      viewportEndRow,
      scrollTop: scroller.scrollTop,
      maxScrollTop,
      rowPitch: MINIMAP_ROW_PITCH,
    });
    this.lastLayout = layout;

    // Request low-priority Tree-sitter highlights for current minimap window
    const doc = this.view.state.doc;
    const winFirstDocLine = visibleRowToDocLine(
      this.foldIndex,
      layout.windowFirstIntRow,
    );
    const winLastDocLine = visibleRowToDocLine(
      this.foldIndex,
      layout.windowLastIntRow,
    );
    const winFrom = doc.line(winFirstDocLine).from;
    const winTo = doc.line(winLastDocLine).to;
    const highlightKey = `${winFirstDocLine}:${winLastDocLine}:${doc.length}`;
    if (highlightKey !== this.lastHighlightWindowKey) {
      const firstRequest = this.lastHighlightWindowKey === "";
      this.lastHighlightWindowKey = highlightKey;
      requestMinimapSyntax(
        this.view,
        { from: winFrom, to: winTo },
        firstRequest,
      );
    }

    const overlays = collectOverlaySignals(
      this.view.state,
      this.foldIndex,
      winFirstDocLine,
      winLastDocLine,
    );

    const syntaxSnap = this.view.state.field(minimapSyntaxField, false);
    const semRef = this.view.state.field(semanticMarks, false);
    const dpr = Math.min(3, Math.max(1, window.devicePixelRatio || 1));

    this.renderer.render({
      view: this.view,
      width: MINIMAP_WIDTH,
      height: heightPx,
      dpr,
      layout,
      foldIndex: this.foldIndex,
      palette: this.palette,
      overlays,
      sliderState: this.sliderState,
      syntaxVersion: syntaxSnap?.version ?? 0,
      viewportSyntaxRef: getViewportSyntaxMarks(this.view),
      semanticRef: semRef,
      foldVersion: this.foldVersion,
    });
  }

  destroy() {
    this.destroyed = true;
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    if (this.dragRafId !== null) {
      cancelAnimationFrame(this.dragRafId);
      this.dragRafId = null;
    }
    this.resizeObserver.disconnect();
    this.themeObserver.disconnect();
    this.view.scrollDOM.removeEventListener("scroll", this.onScroll);
    this.container.removeEventListener("pointerdown", this.onPointerDown);
    this.container.removeEventListener("pointermove", this.onPointerMove);
    this.container.removeEventListener("pointerup", this.onPointerUp);
    this.container.removeEventListener("pointercancel", this.onPointerUp);
    this.container.removeEventListener("pointerleave", this.onPointerLeave);
    this.container.removeEventListener("wheel", this.onWheel);
    this.renderer.clearBuffers();
    this.view.dom.style.removeProperty("--cm-minimap-pad");
    this.container.remove();
    requestMinimapSyntax(this.view, null);
  }
}

const minimapPlugin = ViewPlugin.fromClass(MinimapPlugin);

/**
 * Creates the Zed-style Canvas 2D minimap extension for CodeMirror 6.
 * Only intended for `PlainTextEditor`.
 */
export function createMinimapExtension(options: MinimapOptions): Extension {
  return [
    minimapModeFacet.of(options.mode),
    minimapSyntaxField,
    minimapTheme,
    minimapPlugin,
  ];
}
