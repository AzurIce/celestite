import type { PDFDocumentLoadingTask, PDFDocumentProxy } from "pdfjs-dist";
import {
  createEffect,
  createMemo,
  createSignal,
  For,
  onSettled,
  Show,
} from "solid-js";
import { CloseIcon } from "../components/Icons";
import { getDocPath } from "../store/workspace";
import { getTransport } from "../transport";
import type { EditorContext, StatusItem } from "../workbench/types";
import { buildWorkspaceFileUrl, formatFileSize } from "./media";
import {
  PdfChevronDownIcon,
  PdfChevronUpIcon,
  PdfInvertIcon,
  PdfMinusIcon,
  PdfPlusIcon,
  PdfRotateIcon,
  PdfSearchIcon,
  PdfSidebarIcon,
} from "./pdf/PdfIcons";
import {
  createPdfLoadingTask,
  extractPdfOutline,
  isPasswordError,
  resolveDestinationPage,
  type PdfOutlineNode,
} from "./pdf/pdfjs";
import { PdfPage } from "./pdf/PdfPage";
import { PdfSidebar } from "./pdf/PdfSidebar";

interface PdfViewerProps {
  ctx: EditorContext;
}

type ZoomMode = "fit-width" | "fit-page" | "custom";

interface PageSize {
  width: number;
  height: number;
}

interface SearchMatch {
  pageNumber: number;
  matchIndexInPage: number;
}

const MIN_ZOOM = 0.25;
const MAX_ZOOM = 4;
const DEFAULT_PAGE_SIZE: PageSize = { width: 612, height: 792 };
const ZOOM_PRESETS = [0.5, 0.75, 1, 1.25, 1.5, 2, 3] as const;

interface PdfViewSnapshot {
  kind: "pdf";
  path: string;
  currentPage: number;
  zoomMode: ZoomMode;
  customScale: number;
  rotation: number;
  sidebarOpen: boolean;
  invertColors: boolean;
}

export function PdfViewer(props: PdfViewerProps) {
  let rootEl: HTMLDivElement | undefined;
  let scrollEl: HTMLDivElement | undefined;
  let searchInputEl: HTMLInputElement | undefined;
  let passwordInputEl: HTMLInputElement | undefined;

  const initialDoc = props.ctx.doc();
  const initialPath = initialDoc ? getDocPath(initialDoc) : "";
  const rawCached = props.ctx.getViewState<PdfViewSnapshot>();
  const cached =
    rawCached && rawCached.kind === "pdf" && rawCached.path === initialPath
      ? rawCached
      : undefined;

  const [pdfDoc, setPdfDoc] = createSignal<PDFDocumentProxy | null>(null);
  const [numPages, setNumPages] = createSignal(0);
  const [currentPage, setCurrentPage] = createSignal(cached?.currentPage ?? 1);
  const [pageInput, setPageInput] = createSignal(
    String(cached?.currentPage ?? 1),
  );
  const [pageInputFocused, setPageInputFocused] = createSignal(false);
  const [pageSizes, setPageSizes] = createSignal<Record<number, PageSize>>({});
  const [defaultPageSize, setDefaultPageSize] =
    createSignal<PageSize>(DEFAULT_PAGE_SIZE);
  const [outline, setOutline] = createSignal<PdfOutlineNode[]>([]);

  const [loading, setLoading] = createSignal(true);
  const [errorMessage, setErrorMessage] = createSignal<string | null>(null);
  const [passwordPrompt, setPasswordPrompt] = createSignal<
    "needed" | "incorrect" | null
  >(null);
  const [passwordDraft, setPasswordDraft] = createSignal("");
  const [submittedPassword, setSubmittedPassword] = createSignal<
    string | undefined
  >(undefined);

  const [fileSize, setFileSize] = createSignal<number | null>(null);
  const [reloadToken, setReloadToken] = createSignal(0);

  const [zoomMode, setZoomMode] = createSignal<ZoomMode>(
    cached?.zoomMode ?? "fit-width",
  );
  const [customScale, setCustomScale] = createSignal(cached?.customScale ?? 1);
  const [rotation, setRotation] = createSignal(cached?.rotation ?? 0);
  const [sidebarOpen, setSidebarOpen] = createSignal(
    cached?.sidebarOpen ?? false,
  );
  const [invertColors, setInvertColors] = createSignal(
    cached?.invertColors ?? false,
  );

  const [viewportSize, setViewportSize] = createSignal<{
    width: number;
    height: number;
  }>({ width: 800, height: 600 });

  const [visiblePages, setVisiblePages] = createSignal<Set<number>>(
    new Set([1, 2, 3]),
  );

  // Search state
  const [searchOpen, setSearchOpen] = createSignal(false);
  const [searchInput, setSearchInput] = createSignal("");
  const [searchQuery, setSearchQuery] = createSignal("");
  const [searchMatches, setSearchMatches] = createSignal<SearchMatch[]>([]);
  const [activeMatchIndex, setActiveMatchIndex] = createSignal(0);
  const [searching, setSearching] = createSignal(false);

  const pageElements = new Map<number, HTMLDivElement>();
  const pageTextCache = new Map<number, string>();
  let pageObserver: IntersectionObserver | null = null;
  let scrollRafId: number | null = null;
  let lastFileStat: { size: number; mtimeMs: number } | null = null;
  let pendingJumpPage: number | null =
    cached && cached.currentPage > 1 ? cached.currentPage : null;
  let preserveInitialCache = Boolean(cached);

  const filePath = () => {
    const doc = props.ctx.doc();
    return doc ? getDocPath(doc) : "";
  };

  const fileUrl = () => {
    const path = filePath();
    return path ? buildWorkspaceFileUrl(path) : "";
  };

  const getPageBaseSize = (pageNumber: number): PageSize =>
    pageSizes()[pageNumber] ?? defaultPageSize();

  const effectiveScale = createMemo(() => {
    const mode = zoomMode();
    if (mode === "custom") {
      return customScale();
    }
    const vp = viewportSize();
    const refSize = defaultPageSize();
    const rot = ((rotation() % 360) + 360) % 360;
    const swapped = rot === 90 || rot === 270;
    const baseW = swapped ? refSize.height : refSize.width;
    const baseH = swapped ? refSize.width : refSize.height;

    const availW = Math.max(200, vp.width - 56);
    const availH = Math.max(200, vp.height - 44);
    const raw =
      mode === "fit-width"
        ? availW / Math.max(1, baseW)
        : Math.min(availW / Math.max(1, baseW), availH / Math.max(1, baseH));
    return Math.round(Math.max(MIN_ZOOM, Math.min(3, raw)) * 1000) / 1000;
  });

  const stepZoom = (factor: number) => {
    const base = effectiveScale();
    const next = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, base * factor));
    setCustomScale(Math.round(next * 100) / 100);
    setZoomMode("custom");
  };

  const toggleFitOrActual = () => {
    if (zoomMode() === "fit-width") {
      setCustomScale(1);
      setZoomMode("custom");
    } else {
      setZoomMode("fit-width");
    }
  };

  const jumpToPage = (targetPage: number, smooth = true) => {
    const total = numPages();
    if (total === 0) return;
    const clamped = Math.max(1, Math.min(total, Math.round(targetPage)));
    setCurrentPage(clamped);
    setPageInput(String(clamped));
    setVisiblePages((prev) => {
      const next = new Set(prev);
      next.add(clamped);
      if (clamped > 1) next.add(clamped - 1);
      if (clamped < total) next.add(clamped + 1);
      return next;
    });

    const el = pageElements.get(clamped);
    const container = scrollEl;
    if (el && container) {
      const top = Math.max(0, el.offsetTop - 16);
      container.scrollTo({
        top,
        behavior: smooth ? "smooth" : "auto",
      });
    } else {
      pendingJumpPage = clamped;
    }
  };

  const handleNavigateDest = (dest: string | unknown[]) => {
    const doc = pdfDoc();
    if (!doc) return;
    void resolveDestinationPage(doc, dest).then((pageNum) => {
      if (pageNum !== null) {
        jumpToPage(pageNum, true);
      }
    });
  };

  const handlePageMetrics = (
    pageNumber: number,
    width: number,
    height: number,
  ) => {
    setPageSizes((prev) => {
      const existing = prev[pageNumber];
      if (
        existing &&
        Math.abs(existing.width - width) < 0.5 &&
        Math.abs(existing.height - height) < 0.5
      ) {
        return prev;
      }
      return { ...prev, [pageNumber]: { width, height } };
    });
  };

  const updateCurrentPageFromScroll = () => {
    const container = scrollEl;
    if (!container || pageElements.size === 0) return;
    const anchorY = container.scrollTop + container.clientHeight * 0.25;
    let bestPage = currentPage();
    let bestDistance = Number.POSITIVE_INFINITY;

    for (const [pageNum, el] of pageElements.entries()) {
      const top = el.offsetTop;
      const bottom = top + el.offsetHeight;
      if (anchorY >= top && anchorY <= bottom) {
        bestPage = pageNum;
        break;
      }
      const dist = Math.min(
        Math.abs(anchorY - top),
        Math.abs(anchorY - bottom),
      );
      if (dist < bestDistance) {
        bestDistance = dist;
        bestPage = pageNum;
      }
    }

    if (bestPage !== currentPage()) {
      setCurrentPage(bestPage);
      if (!pageInputFocused()) {
        setPageInput(String(bestPage));
      }
    }
  };

  const handleScroll = () => {
    if (scrollRafId !== null) return;
    scrollRafId = requestAnimationFrame(() => {
      scrollRafId = null;
      updateCurrentPageFromScroll();
    });
  };

  // Reset per-file state when switching to a different file
  createEffect(
    () => filePath(),
    (path) => {
      const keepRestored = preserveInitialCache && path === initialPath;
      preserveInitialCache = false;
      setSubmittedPassword(undefined);
      setPasswordDraft("");
      setPasswordPrompt(null);
      if (!keepRestored) {
        setCurrentPage(1);
        setPageInput("1");
        setRotation(0);
      }
      setSearchOpen(false);
      setSearchInput("");
      setSearchQuery("");
      setSearchMatches([]);
      setActiveMatchIndex(0);
      lastFileStat = null;
      setFileSize(null);

      if (!path) return;
      let cancelled = false;
      void getTransport()
        .statFile(path)
        .then((info) => {
          if (!cancelled) {
            lastFileStat = info;
            setFileSize(info.size);
          }
        })
        .catch(() => undefined);

      return () => {
        cancelled = true;
      };
    },
  );

  // Watch for external disk updates to the currently open PDF (e.g. LaTeX/Typst rebuild)
  const checkDiskStatAndReload = () => {
    const path = filePath();
    if (!path) return;
    void getTransport()
      .statFile(path)
      .then((info) => {
        if (
          lastFileStat &&
          (info.mtimeMs !== lastFileStat.mtimeMs ||
            info.size !== lastFileStat.size)
        ) {
          lastFileStat = info;
          setFileSize(info.size);
          pendingJumpPage = currentPage();
          setReloadToken((t) => t + 1);
        } else if (!lastFileStat) {
          lastFileStat = info;
          setFileSize(info.size);
        }
      })
      .catch(() => undefined);
  };

  createEffect(
    () => props.ctx.doc()?.diskRevision ?? 0,
    () => {
      checkDiskStatAndReload();
    },
    { defer: true },
  );

  onSettled(() => {
    const transport = getTransport();
    const unsubscribe = transport.onWorkspaceChanged(() => {
      checkDiskStatAndReload();
    });
    return () => {
      unsubscribe();
    };
  });

  // Load PDF document whenever URL, password, or reloadToken changes
  createEffect(
    () => ({
      url: fileUrl(),
      password: submittedPassword(),
      reload: reloadToken(),
    }),
    ({ url, password, reload }) => {
      pageTextCache.clear();
      setErrorMessage(null);
      setPasswordPrompt(null);

      if (!url) {
        setPdfDoc(null);
        setNumPages(0);
        setOutline([]);
        setLoading(false);
        return;
      }

      const isReload = reload > 0 && pdfDoc() !== null;
      if (!isReload) {
        setLoading(true);
      }

      let cancelled = false;
      const cacheBustedUrl = reload > 0 ? `${url}?v=${reload}` : url;
      const loadingTask: PDFDocumentLoadingTask = createPdfLoadingTask(
        cacheBustedUrl,
        password,
      );
      let loadedDoc: PDFDocumentProxy | null = null;

      void loadingTask.promise
        .then(async (doc) => {
          if (cancelled) {
            void doc.loadingTask.destroy().catch(() => undefined);
            return;
          }
          loadedDoc = doc;

          let firstSize = DEFAULT_PAGE_SIZE;
          try {
            const firstPage = await doc.getPage(1);
            if (cancelled) {
              void doc.loadingTask.destroy().catch(() => undefined);
              return;
            }
            const vp = firstPage.getViewport({ scale: 1 });
            firstSize = { width: vp.width, height: vp.height };
          } catch {
            // Fall back to default US Letter size
          }

          const prevDoc = pdfDoc();
          setDefaultPageSize(firstSize);
          setPageSizes({ 1: firstSize });
          setNumPages(doc.numPages);
          setPdfDoc(doc);
          setLoading(false);

          const clampedPage = Math.max(
            1,
            Math.min(doc.numPages, pendingJumpPage ?? currentPage()),
          );
          setCurrentPage(clampedPage);
          setPageInput(String(clampedPage));
          setVisiblePages(
            new Set(
              [
                clampedPage - 1,
                clampedPage,
                clampedPage + 1,
                clampedPage + 2,
              ].filter((n) => n >= 1 && n <= doc.numPages),
            ),
          );

          if (pendingJumpPage !== null) {
            const target = clampedPage;
            pendingJumpPage = null;
            queueMicrotask(() => jumpToPage(target, false));
          }

          if (prevDoc && prevDoc !== doc) {
            void prevDoc.loadingTask.destroy().catch(() => undefined);
          }

          const docOutline = await extractPdfOutline(doc);
          if (!cancelled) {
            setOutline(docOutline);
          }
        })
        .catch((err) => {
          if (cancelled) return;
          const pwErr = isPasswordError(err);
          if (pwErr) {
            setLoading(false);
            setPasswordPrompt(pwErr.incorrect ? "incorrect" : "needed");
            queueMicrotask(() => passwordInputEl?.focus());
            return;
          }
          setLoading(false);
          setPdfDoc(null);
          setNumPages(0);
          setOutline([]);
          setErrorMessage(
            err instanceof Error ? err.message : "Unable to load PDF document",
          );
        });

      return () => {
        cancelled = true;
        if (!loadedDoc || loadedDoc !== pdfDoc()) {
          void loadingTask.destroy().catch(() => undefined);
        }
      };
    },
  );

  // Destroy active PDF document on unmount
  onSettled(() => {
    return () => {
      if (scrollRafId !== null) {
        cancelAnimationFrame(scrollRafId);
        scrollRafId = null;
      }
      const doc = pdfDoc();
      if (doc) {
        void doc.loadingTask.destroy().catch(() => undefined);
      }
      props.ctx.setStatusItems([]);
    };
  });

  // Observe viewport size for Fit width / Fit page calculations
  onSettled(() => {
    const container = scrollEl;
    if (!container) return;

    const updateSize = () => {
      setViewportSize({
        width: container.clientWidth,
        height: container.clientHeight,
      });
    };
    updateSize();

    const ro = new ResizeObserver(() => {
      updateSize();
    });
    ro.observe(container);

    const io = new IntersectionObserver(
      (entries) => {
        setVisiblePages((prev) => {
          let changed = false;
          const next = new Set(prev);
          for (const entry of entries) {
            const raw = (entry.target as HTMLElement).dataset.pageNumber;
            if (!raw) continue;
            const num = Number.parseInt(raw, 10);
            if (entry.isIntersecting) {
              if (!next.has(num)) {
                next.add(num);
                changed = true;
              }
            } else if (next.has(num)) {
              next.delete(num);
              changed = true;
            }
          }
          return changed ? next : prev;
        });
      },
      { root: container, rootMargin: "700px 0px" },
    );

    pageObserver = io;
    for (const el of pageElements.values()) {
      io.observe(el);
    }

    return () => {
      ro.disconnect();
      io.disconnect();
      if (pageObserver === io) pageObserver = null;
    };
  });

  const handleMountPage = (pageNumber: number, el: HTMLDivElement) => {
    pageElements.set(pageNumber, el);
    pageObserver?.observe(el);
    if (pendingJumpPage === pageNumber) {
      pendingJumpPage = null;
      queueMicrotask(() => jumpToPage(pageNumber, false));
    }
  };

  const handleUnmountPage = (pageNumber: number) => {
    const el = pageElements.get(pageNumber);
    if (el) {
      pageObserver?.unobserve(el);
      pageElements.delete(pageNumber);
    }
  };

  // Debounce search input -> searchQuery
  createEffect(
    () => searchInput(),
    (raw) => {
      const timer = window.setTimeout(() => {
        setSearchQuery(raw.trim());
      }, 140);
      return () => window.clearTimeout(timer);
    },
  );

  // Run full-document text search when query or document changes
  createEffect(
    () => ({
      doc: pdfDoc(),
      query: searchQuery(),
    }),
    ({ doc, query }) => {
      if (!doc || !query) {
        setSearchMatches([]);
        setActiveMatchIndex(0);
        setSearching(false);
        return;
      }

      let cancelled = false;
      setSearching(true);
      const needle = query.toLowerCase();

      void (async () => {
        const matches: SearchMatch[] = [];
        for (let pageNum = 1; pageNum <= doc.numPages; pageNum++) {
          if (cancelled) return;
          let lowerText = pageTextCache.get(pageNum);
          if (lowerText === undefined) {
            try {
              const page = await doc.getPage(pageNum);
              if (cancelled) return;
              const content = await page.getTextContent();
              if (cancelled) return;
              lowerText = content.items
                .map((item) => ("str" in item ? item.str : ""))
                .join("")
                .toLowerCase();
              pageTextCache.set(pageNum, lowerText);
            } catch {
              lowerText = "";
            }
          }

          let cursor = 0;
          let matchInPage = 0;
          while (cursor <= lowerText.length - needle.length) {
            const idx = lowerText.indexOf(needle, cursor);
            if (idx === -1) break;
            matches.push({
              pageNumber: pageNum,
              matchIndexInPage: matchInPage,
            });
            cursor = idx + needle.length;
            matchInPage++;
          }
        }

        if (cancelled) return;
        setSearchMatches(matches);
        setSearching(false);
        if (matches.length > 0) {
          // Prefer the first match at or after the current page
          const startIdx = matches.findIndex(
            (m) => m.pageNumber >= currentPage(),
          );
          const nextIdx = startIdx >= 0 ? startIdx : 0;
          setActiveMatchIndex(nextIdx);
          jumpToPage(matches[nextIdx]!.pageNumber, true);
        } else {
          setActiveMatchIndex(0);
        }
      })();

      return () => {
        cancelled = true;
      };
    },
  );

  const stepSearchMatch = (delta: number) => {
    const matches = searchMatches();
    if (matches.length === 0) return;
    const nextIdx =
      (activeMatchIndex() + delta + matches.length) % matches.length;
    setActiveMatchIndex(nextIdx);
    const target = matches[nextIdx]!;
    if (target.pageNumber !== currentPage()) {
      jumpToPage(target.pageNumber, true);
    }
  };

  const openSearch = () => {
    setSearchOpen(true);
    queueMicrotask(() => {
      searchInputEl?.focus();
      searchInputEl?.select();
    });
  };

  const closeSearch = () => {
    setSearchOpen(false);
    setSearchInput("");
    setSearchQuery("");
    setSearchMatches([]);
    setActiveMatchIndex(0);
  };

  // Keyboard shortcuts while PDF viewer is mounted (scoped to focused pane)
  onSettled(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (!props.ctx.isActivePane()) return;
      const target = e.target as HTMLElement | null;
      const inOurViewer =
        !target ||
        target === document.body ||
        Boolean(rootEl && rootEl.contains(target));
      if (!inOurViewer) return;

      if (e.key === "Escape" && searchOpen()) {
        e.preventDefault();
        closeSearch();
        return;
      }

      if (!(e.metaKey || e.ctrlKey)) return;

      if (e.key.toLowerCase() === "f") {
        e.preventDefault();
        openSearch();
      } else if (e.key === "=" || e.key === "+") {
        e.preventDefault();
        stepZoom(1.2);
      } else if (e.key === "-") {
        e.preventDefault();
        stepZoom(1 / 1.2);
      } else if (e.key === "0") {
        e.preventDefault();
        setZoomMode("fit-width");
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      const path = filePath();
      if (path) {
        props.ctx.setViewState<PdfViewSnapshot>({
          kind: "pdf",
          path,
          currentPage: currentPage(),
          zoomMode: zoomMode(),
          customScale: customScale(),
          rotation: rotation(),
          sidebarOpen: sidebarOpen(),
          invertColors: invertColors(),
        });
      }
    };
  });

  // Update status bar items
  createEffect(
    () => ({
      page: currentPage(),
      total: numPages(),
      size: fileSize(),
      mode: zoomMode(),
      scale: effectiveScale(),
    }),
    ({ page, total, size, mode, scale }) => {
      const items: StatusItem[] = [];
      if (total > 0) {
        items.push({ id: "page", label: `Page ${page} / ${total}` });
      }
      if (size !== null) {
        items.push({ id: "size", label: formatFileSize(size) });
      }
      const zoomLabel =
        mode === "fit-width"
          ? "Fit width"
          : mode === "fit-page"
            ? "Fit page"
            : `${Math.round(scale * 100)}%`;
      items.push({
        id: "zoom",
        label: zoomLabel,
        title: "Toggle Fit width / 100% (Ctrl/Cmd + scroll to zoom)",
        onClick: toggleFitOrActual,
      });
      props.ctx.setStatusItems(items);
      return () => {
        props.ctx.setStatusItems([]);
      };
    },
  );

  const handleWheel = (e: WheelEvent) => {
    if (!(e.metaKey || e.ctrlKey)) return;
    e.preventDefault();
    stepZoom(e.deltaY < 0 ? 1.12 : 1 / 1.12);
  };

  const commitPageInput = () => {
    const parsed = Number.parseInt(pageInput().trim(), 10);
    if (!Number.isNaN(parsed) && numPages() > 0) {
      jumpToPage(parsed, true);
    } else {
      setPageInput(String(currentPage()));
    }
  };

  const handleZoomSelect = (value: string) => {
    if (value === "fit-width" || value === "fit-page") {
      setZoomMode(value);
      return;
    }
    const parsed = Number.parseFloat(value);
    if (!Number.isNaN(parsed)) {
      setCustomScale(Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, parsed)));
      setZoomMode("custom");
    }
  };

  const zoomSelectValue = () => {
    const mode = zoomMode();
    if (mode !== "custom") return mode;
    const rounded = Math.round(customScale() * 100) / 100;
    const matchingPreset = ZOOM_PRESETS.find(
      (p) => Math.abs(p - rounded) < 0.005,
    );
    return matchingPreset ? String(matchingPreset) : "custom";
  };

  const activeMatch = createMemo(() => {
    const matches = searchMatches();
    if (matches.length === 0) return null;
    return matches[activeMatchIndex()] ?? null;
  });

  const pageNumbers = createMemo(() =>
    Array.from({ length: numPages() }, (_, i) => i + 1),
  );

  return (
    <div
      ref={(el) => {
        rootEl = el;
      }}
      class="pdf-viewer"
    >
      <div class="pdf-toolbar" role="toolbar" aria-label="PDF controls">
        <div class="pdf-toolbar-group">
          <button
            type="button"
            class={{ "pdf-tool-btn": true, "is-active": sidebarOpen() }}
            title="Toggle outline and thumbnails"
            disabled={!pdfDoc()}
            onClick={() => setSidebarOpen((v) => !v)}
          >
            <PdfSidebarIcon />
          </button>

          <span class="pdf-toolbar-sep" />

          <button
            type="button"
            class="pdf-tool-btn"
            title="Previous page"
            disabled={!pdfDoc() || currentPage() <= 1}
            onClick={() => jumpToPage(currentPage() - 1, true)}
          >
            <PdfChevronUpIcon />
          </button>

          <div class="pdf-page-jump">
            <input
              type="text"
              inputmode="numeric"
              class="pdf-page-input"
              aria-label="Current page"
              disabled={!pdfDoc()}
              value={pageInput()}
              onFocus={(e) => {
                setPageInputFocused(true);
                e.currentTarget.select();
              }}
              onBlur={() => {
                setPageInputFocused(false);
                commitPageInput();
              }}
              onInput={(e) => setPageInput(e.currentTarget.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  commitPageInput();
                  e.currentTarget.blur();
                } else if (e.key === "Escape") {
                  setPageInput(String(currentPage()));
                  e.currentTarget.blur();
                }
              }}
            />
            <span class="pdf-page-total">/ {numPages() || "–"}</span>
          </div>

          <button
            type="button"
            class="pdf-tool-btn"
            title="Next page"
            disabled={!pdfDoc() || currentPage() >= numPages()}
            onClick={() => jumpToPage(currentPage() + 1, true)}
          >
            <PdfChevronDownIcon />
          </button>
        </div>

        <div class="pdf-toolbar-group">
          <button
            type="button"
            class="pdf-tool-btn"
            title="Zoom out (Ctrl/Cmd + -)"
            disabled={!pdfDoc() || effectiveScale() <= MIN_ZOOM}
            onClick={() => stepZoom(1 / 1.2)}
          >
            <PdfMinusIcon />
          </button>

          <select
            class="pdf-zoom-select"
            aria-label="Zoom level"
            disabled={!pdfDoc()}
            value={zoomSelectValue()}
            onChange={(e) => handleZoomSelect(e.currentTarget.value)}
          >
            <option value="fit-width">Fit width</option>
            <option value="fit-page">Fit page</option>
            <Show when={zoomSelectValue() === "custom"}>
              <option value="custom">
                {Math.round(effectiveScale() * 100)}%
              </option>
            </Show>
            <For each={ZOOM_PRESETS}>
              {(preset) => (
                <option value={String(preset)}>
                  {Math.round(preset * 100)}%
                </option>
              )}
            </For>
          </select>

          <button
            type="button"
            class="pdf-tool-btn"
            title="Zoom in (Ctrl/Cmd + +)"
            disabled={!pdfDoc() || effectiveScale() >= MAX_ZOOM}
            onClick={() => stepZoom(1.2)}
          >
            <PdfPlusIcon />
          </button>
        </div>

        <div class="pdf-toolbar-group">
          <button
            type="button"
            class={{ "pdf-tool-btn": true, "is-active": searchOpen() }}
            title="Find in document (Ctrl/Cmd + F)"
            disabled={!pdfDoc()}
            onClick={() => (searchOpen() ? closeSearch() : openSearch())}
          >
            <PdfSearchIcon />
          </button>

          <button
            type="button"
            class="pdf-tool-btn"
            title="Rotate 90° clockwise"
            disabled={!pdfDoc()}
            onClick={() => setRotation((r) => (r + 90) % 360)}
          >
            <PdfRotateIcon />
          </button>

          <button
            type="button"
            class={{ "pdf-tool-btn": true, "is-active": invertColors() }}
            title="Invert page colors for dark reading"
            disabled={!pdfDoc()}
            onClick={() => setInvertColors((v) => !v)}
          >
            <PdfInvertIcon />
          </button>
        </div>
      </div>

      <Show when={searchOpen()}>
        <div class="pdf-searchbar">
          <input
            ref={(el) => {
              searchInputEl = el;
            }}
            type="text"
            class="pdf-search-input"
            placeholder="Find in PDF..."
            value={searchInput()}
            onInput={(e) => setSearchInput(e.currentTarget.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                stepSearchMatch(e.shiftKey ? -1 : 1);
              } else if (e.key === "Escape") {
                e.preventDefault();
                closeSearch();
              }
            }}
          />
          <span class="pdf-search-count">
            <Show when={!searching()} fallback="Searching...">
              <Show when={searchQuery().length > 0} fallback="">
                {searchMatches().length > 0
                  ? `${activeMatchIndex() + 1} / ${searchMatches().length}`
                  : "No matches"}
              </Show>
            </Show>
          </span>
          <button
            type="button"
            class="pdf-tool-btn"
            title="Previous match (Shift + Enter)"
            disabled={searchMatches().length === 0}
            onClick={() => stepSearchMatch(-1)}
          >
            <PdfChevronUpIcon />
          </button>
          <button
            type="button"
            class="pdf-tool-btn"
            title="Next match (Enter)"
            disabled={searchMatches().length === 0}
            onClick={() => stepSearchMatch(1)}
          >
            <PdfChevronDownIcon />
          </button>
          <button
            type="button"
            class="pdf-tool-btn"
            title="Close search (Esc)"
            onClick={closeSearch}
          >
            <CloseIcon size={12} />
          </button>
        </div>
      </Show>

      <div class="pdf-workspace">
        <Show when={sidebarOpen() && pdfDoc()}>
          {(doc) => (
            <PdfSidebar
              doc={doc()}
              numPages={numPages()}
              currentPage={currentPage()}
              rotation={rotation()}
              outline={outline()}
              invertColors={invertColors()}
              onJumpToPage={(pageNum) => jumpToPage(pageNum, true)}
              onNavigateDest={handleNavigateDest}
            />
          )}
        </Show>

        <div
          ref={(el) => {
            scrollEl = el;
          }}
          class="pdf-scroll-area"
          tabindex={-1}
          onWheel={handleWheel}
          onScroll={handleScroll}
        >
          <Show when={loading()}>
            <div class="media-fallback pdf-state-box">
              <p class="media-fallback-title">Loading PDF...</p>
            </div>
          </Show>

          <Show when={!loading() && passwordPrompt() !== null}>
            <form
              class="pdf-password-card"
              onSubmit={(e) => {
                e.preventDefault();
                setSubmittedPassword(passwordDraft());
              }}
            >
              <p class="media-fallback-title">Password protected PDF</p>
              <p class="media-fallback-hint">
                {passwordPrompt() === "incorrect"
                  ? "Incorrect password. Please try again."
                  : "Enter the document password to view this file."}
              </p>
              <div class="pdf-password-row">
                <input
                  ref={(el) => {
                    passwordInputEl = el;
                  }}
                  type="password"
                  class="pdf-password-input"
                  placeholder="Password"
                  value={passwordDraft()}
                  onInput={(e) => setPasswordDraft(e.currentTarget.value)}
                />
                <button type="submit" class="subtle-btn pdf-password-submit">
                  Unlock
                </button>
              </div>
            </form>
          </Show>

          <Show when={!loading() && errorMessage() !== null}>
            <div class="media-fallback pdf-state-box">
              <p class="media-fallback-title">Unable to display PDF</p>
              <p class="media-fallback-hint">{errorMessage()}</p>
            </div>
          </Show>

          <Show when={!loading() && pdfDoc()}>
            {(doc) => (
              <div class="pdf-pages-column">
                <For each={pageNumbers()}>
                  {(pageNum) => {
                    const baseSize = () => getPageBaseSize(pageNum);
                    const activeInThisPage = () => {
                      const m = activeMatch();
                      return m && m.pageNumber === pageNum
                        ? m.matchIndexInPage
                        : null;
                    };
                    return (
                      <PdfPage
                        doc={doc()}
                        pageNumber={pageNum}
                        scale={effectiveScale()}
                        rotation={rotation()}
                        baseWidth={baseSize().width}
                        baseHeight={baseSize().height}
                        visible={visiblePages().has(pageNum)}
                        searchQuery={searchQuery()}
                        activeMatchInPage={activeInThisPage()}
                        invertColors={invertColors()}
                        onMetrics={handlePageMetrics}
                        onNavigateDest={handleNavigateDest}
                        onMountPage={handleMountPage}
                        onUnmountPage={handleUnmountPage}
                      />
                    );
                  }}
                </For>
              </div>
            )}
          </Show>
        </div>
      </div>
    </div>
  );
}
