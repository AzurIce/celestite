import {
  getOfficeWasmUrl,
  MAX_OFFICE_ZOOM,
  MIN_OFFICE_ZOOM,
  type DisposableHandle,
  type OfficeFormat,
} from "./officeModel";

export interface OfficeViewerHandle extends DisposableHandle {
  readonly format: OfficeFormat;
  getCount(): number;
  getCurrentIndex(): number;
  getSheetNames(): string[];
  getScale(): number;
  setScale(scale: number): void;
  fitWidth(): void;
  fitPage(): void;
  relayout(): void;
  goToIndex(index: number, smooth?: boolean): void;
  findText(query: string): Promise<number>;
  findNext(): Promise<number | null>;
  findPrev(): Promise<number | null>;
  clearFind(): void;
  copySelection?(): Promise<void>;
}

export interface OfficeMountCallbacks {
  onLocationChange: (
    index: number,
    total: number,
    sheetNames?: string[],
  ) => void;
  onScaleChange: (scale: number) => void;
  onRuntimeError: (err: Error) => void;
}

const FIND_HIGHLIGHT_COLORS = {
  match: "rgba(217, 169, 56, 0.32)",
  active: "rgba(217, 132, 36, 0.56)",
};

let mathModulePromise: Promise<typeof import("@silurus/ooxml/math")> | null =
  null;

async function loadMathRenderer() {
  if (!mathModulePromise) {
    mathModulePromise = import("@silurus/ooxml/math");
  }
  const mod = await mathModulePromise;
  return mod.math;
}

export async function mountOfficeViewer(
  format: OfficeFormat,
  container: HTMLElement,
  buffer: ArrayBuffer,
  signal: AbortSignal,
  callbacks: OfficeMountCallbacks,
): Promise<OfficeViewerHandle | null> {
  const math = await loadMathRenderer();
  if (signal.aborted) return null;

  const dpr =
    typeof window !== "undefined"
      ? Math.max(1, window.devicePixelRatio || 1)
      : 1;

  if (format === "docx") {
    const { DocxScrollViewer } = await import("@silurus/ooxml/docx");
    if (signal.aborted) return null;

    container.replaceChildren();
    const viewer = new DocxScrollViewer(container, {
      wasmUrl: getOfficeWasmUrl("docx"),
      math,
      dpr,
      enableTextSelection: true,
      enableZoom: true,
      refitOnResize: true,
      zoomMin: MIN_OFFICE_ZOOM,
      zoomMax: MAX_OFFICE_ZOOM,
      background: "transparent",
      gap: 20,
      paddingTop: 24,
      paddingBottom: 32,
      paddingLeft: 24,
      paddingRight: 24,
      pageShadow: "var(--office-page-shadow)",
      findHighlightColors: FIND_HIGHLIGHT_COLORS,
      onVisiblePageChange: (topIndex, total) => {
        callbacks.onLocationChange(topIndex, total);
      },
      onScaleChange: (scale) => {
        callbacks.onScaleChange(scale);
      },
      onError: (err) => {
        callbacks.onRuntimeError(err);
      },
    });

    try {
      await viewer.load(buffer);
    } catch (err) {
      viewer.destroy();
      throw err;
    }

    if (signal.aborted) {
      viewer.destroy();
      return null;
    }

    callbacks.onLocationChange(viewer.topVisiblePage, viewer.pageCount);
    callbacks.onScaleChange(viewer.getScale());

    return {
      format: "docx",
      getCount: () => viewer.pageCount,
      getCurrentIndex: () => viewer.topVisiblePage,
      getSheetNames: () => [],
      getScale: () => viewer.getScale(),
      setScale: (scale) => viewer.setScale(scale),
      fitWidth: () => viewer.fitWidth(),
      fitPage: () => viewer.fitPage(),
      relayout: () => viewer.relayout(),
      goToIndex: (index, smooth = true) => {
        viewer.scrollToPage(index, { behavior: smooth ? "smooth" : "auto" });
      },
      findText: async (query) => {
        const matches = await viewer.findText(query);
        return matches.length;
      },
      findNext: async () => {
        const match = await viewer.findNext();
        return match ? match.matchIndex : null;
      },
      findPrev: async () => {
        const match = await viewer.findPrev();
        return match ? match.matchIndex : null;
      },
      clearFind: () => viewer.clearFind(),
      destroy: () => viewer.destroy(),
    };
  }

  if (format === "pptx") {
    const { PptxScrollViewer } = await import("@silurus/ooxml/pptx");
    if (signal.aborted) return null;

    container.replaceChildren();
    const viewer = new PptxScrollViewer(container, {
      wasmUrl: getOfficeWasmUrl("pptx"),
      math,
      dpr,
      enableTextSelection: true,
      enableZoom: true,
      refitOnResize: true,
      zoomMin: MIN_OFFICE_ZOOM,
      zoomMax: MAX_OFFICE_ZOOM,
      background: "transparent",
      gap: 20,
      paddingTop: 24,
      paddingBottom: 32,
      paddingLeft: 24,
      paddingRight: 24,
      pageShadow: "var(--office-page-shadow)",
      findHighlightColors: FIND_HIGHLIGHT_COLORS,
      onVisibleSlideChange: (topIndex, total) => {
        callbacks.onLocationChange(topIndex, total);
      },
      onScaleChange: (scale) => {
        callbacks.onScaleChange(scale);
      },
      onError: (err) => {
        callbacks.onRuntimeError(err);
      },
    });

    try {
      await viewer.load(buffer);
    } catch (err) {
      viewer.destroy();
      throw err;
    }

    if (signal.aborted) {
      viewer.destroy();
      return null;
    }

    callbacks.onLocationChange(viewer.topVisibleSlide, viewer.slideCount);
    callbacks.onScaleChange(viewer.getScale());

    return {
      format: "pptx",
      getCount: () => viewer.slideCount,
      getCurrentIndex: () => viewer.topVisibleSlide,
      getSheetNames: () => [],
      getScale: () => viewer.getScale(),
      setScale: (scale) => viewer.setScale(scale),
      fitWidth: () => viewer.fitWidth(),
      fitPage: () => viewer.fitPage(),
      relayout: () => viewer.relayout(),
      goToIndex: (index, smooth = true) => {
        viewer.scrollToSlide(index, { behavior: smooth ? "smooth" : "auto" });
      },
      findText: async (query) => {
        const matches = await viewer.findText(query);
        return matches.length;
      },
      findNext: async () => {
        const match = await viewer.findNext();
        return match ? match.matchIndex : null;
      },
      findPrev: async () => {
        const match = await viewer.findPrev();
        return match ? match.matchIndex : null;
      },
      clearFind: () => viewer.clearFind(),
      destroy: () => viewer.destroy(),
    };
  }

  // format === "xlsx"
  const { XlsxViewer } = await import("@silurus/ooxml/xlsx");
  if (signal.aborted) return null;

  container.replaceChildren();
  let cachedNames: string[] = [];
  const viewer = new XlsxViewer(container, {
    wasmUrl: getOfficeWasmUrl("xlsx"),
    math,
    showZoomSlider: false,
    resizable: true,
    showScrollbars: true,
    zoomMin: MIN_OFFICE_ZOOM,
    zoomMax: MAX_OFFICE_ZOOM,
    findHighlightColors: FIND_HIGHLIGHT_COLORS,
    onReady: (sheetNames) => {
      cachedNames = [...sheetNames];
      callbacks.onLocationChange(
        viewer.sheetIndex,
        sheetNames.length,
        cachedNames,
      );
    },
    onSheetChange: (index, total) => {
      callbacks.onLocationChange(
        index,
        total,
        cachedNames.length > 0 ? cachedNames : viewer.sheetNames,
      );
    },
    onScaleChange: (scale) => {
      callbacks.onScaleChange(scale);
    },
    onError: (err) => {
      callbacks.onRuntimeError(err);
    },
  });

  try {
    await viewer.load(buffer);
  } catch (err) {
    viewer.destroy();
    throw err;
  }

  if (signal.aborted) {
    viewer.destroy();
    return null;
  }

  cachedNames = [...viewer.sheetNames];
  callbacks.onLocationChange(viewer.sheetIndex, viewer.sheetCount, cachedNames);
  callbacks.onScaleChange(viewer.getScale());

  return {
    format: "xlsx",
    getCount: () => viewer.sheetCount,
    getCurrentIndex: () => viewer.sheetIndex,
    getSheetNames: () => [...viewer.sheetNames],
    getScale: () => viewer.getScale(),
    setScale: (scale) => viewer.setScale(scale),
    fitWidth: () => viewer.fitWidth(),
    fitPage: () => viewer.fitPage(),
    relayout: () => {
      void viewer.relayout();
    },
    goToIndex: (index) => {
      void viewer.goToSheet(index);
    },
    findText: async (query) => {
      const matches = await viewer.findText(query);
      return matches.length;
    },
    findNext: async () => {
      const match = await viewer.findNext();
      return match ? match.matchIndex : null;
    },
    findPrev: async () => {
      const match = await viewer.findPrev();
      return match ? match.matchIndex : null;
    },
    clearFind: () => viewer.clearFind(),
    copySelection: async () => {
      await viewer.copySelection();
    },
    destroy: () => viewer.destroy(),
  };
}
