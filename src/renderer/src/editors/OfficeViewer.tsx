import type { FileStatInfo } from "@shared/ipc";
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
  OfficeChevronDownIcon,
  OfficeChevronLeftIcon,
  OfficeChevronRightIcon,
  OfficeChevronUpIcon,
  OfficeExternalIcon,
  OfficeMinusIcon,
  OfficePlusIcon,
  OfficeSearchIcon,
} from "./office/OfficeIcons";
import {
  clampOfficeZoom,
  clampZeroBasedIndex,
  createOfficeLoadController,
  formatOfficeError,
  formatOfficeZoomPercent,
  getOfficeFormatFromName,
  getOfficeFormatLabel,
  getOfficeFormatNoun,
  getOfficeZoomSelectValue,
  MAX_OFFICE_ZOOM,
  MIN_OFFICE_ZOOM,
  OFFICE_ZOOM_PRESETS,
  parseOneBasedIndexInput,
  shouldReloadForStatChange,
  stepOfficeZoom,
  type OfficeErrorDisplay,
  type OfficeFormat,
  type OfficeZoomMode,
} from "./office/officeModel";
import {
  mountOfficeViewer,
  type OfficeViewerHandle,
} from "./office/ooxmlLoader";

interface OfficeViewerProps {
  ctx: EditorContext;
}

interface OfficeViewSnapshot {
  kind: "office";
  path: string;
  currentIndex: number;
  zoomMode: OfficeZoomMode;
  scale: number;
}

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  return target.isContentEditable;
}

export function OfficeViewer(props: OfficeViewerProps) {
  let rootEl: HTMLDivElement | undefined;
  let mountEl: HTMLDivElement | undefined;
  let searchInputEl: HTMLInputElement | undefined;

  const initialDoc = props.ctx.doc();
  const initialPath = initialDoc ? getDocPath(initialDoc) : "";
  const rawCached = props.ctx.getViewState<OfficeViewSnapshot>();
  const cached =
    rawCached && rawCached.kind === "office" && rawCached.path === initialPath
      ? rawCached
      : undefined;

  const loadController = createOfficeLoadController();
  let activeHandle: OfficeViewerHandle | null = null;
  let lastFileStat: FileStatInfo | null = null;
  let pendingRestoreIndex: number | null =
    cached && cached.currentIndex > 0 ? cached.currentIndex : null;
  let pendingRestoreZoom: { mode: OfficeZoomMode; scale: number } | null =
    cached ? { mode: cached.zoomMode, scale: cached.scale } : null;
  let preserveInitialCache = Boolean(cached);
  let resizeRafId: number | null = null;
  let searchSeq = 0;

  const [ready, setReady] = createSignal(false);
  const [loading, setLoading] = createSignal(true);
  const [errorInfo, setErrorInfo] = createSignal<OfficeErrorDisplay | null>(
    null,
  );
  const [fileSize, setFileSize] = createSignal<number | null>(null);
  const [reloadToken, setReloadToken] = createSignal(0);

  // Location state (0-based index for page/slide/sheet)
  const [currentIndex, setCurrentIndex] = createSignal(
    cached?.currentIndex ?? 0,
  );
  const [totalCount, setTotalCount] = createSignal(0);
  const [sheetNames, setSheetNames] = createSignal<string[]>([]);
  const [pageInput, setPageInput] = createSignal(
    String((cached?.currentIndex ?? 0) + 1),
  );
  const [pageInputFocused, setPageInputFocused] = createSignal(false);

  // Zoom state
  const [zoomMode, setZoomMode] = createSignal<OfficeZoomMode>(
    cached?.zoomMode ?? "fit-width",
  );
  const [scale, setScale] = createSignal(cached?.scale ?? 1);

  // Search state
  const [searchOpen, setSearchOpen] = createSignal(false);
  const [searchInput, setSearchInput] = createSignal("");
  const [searchQuery, setSearchQuery] = createSignal("");
  const [searchMatchCount, setSearchMatchCount] = createSignal(0);
  const [activeMatchIndex, setActiveMatchIndex] = createSignal(0);
  const [searching, setSearching] = createSignal(false);

  const filePath = () => {
    const doc = props.ctx.doc();
    return doc ? getDocPath(doc) : "";
  };

  const fileName = () => props.ctx.doc()?.name ?? "";

  const format = createMemo<OfficeFormat>(
    () => getOfficeFormatFromName(fileName()) ?? "docx",
  );

  const fileUrl = () => {
    const path = filePath();
    return path ? buildWorkspaceFileUrl(path) : "";
  };

  const activeSheetName = createMemo(() => {
    const names = sheetNames();
    return names[currentIndex()] ?? "";
  });

  const handleOpenExternal = () => {
    const path = filePath();
    const transport = getTransport();
    if (!path || !transport.openExternal) return;
    void transport.openExternal(path).catch(() => undefined);
  };

  const goToIndex = (targetIndex: number, smooth = true) => {
    const total = totalCount();
    const handle = activeHandle;
    if (!handle || total <= 0) return;
    const clamped = clampZeroBasedIndex(targetIndex, total);
    setCurrentIndex(clamped);
    if (!pageInputFocused()) {
      setPageInput(String(clamped + 1));
    }
    handle.goToIndex(clamped, smooth);
  };

  const applyCustomScale = (nextScale: number) => {
    const handle = activeHandle;
    const clamped = clampOfficeZoom(nextScale);
    setZoomMode("custom");
    setScale(clamped);
    handle?.setScale(clamped);
  };

  const stepZoom = (direction: "in" | "out") => {
    const handle = activeHandle;
    if (!handle) return;
    const next = stepOfficeZoom(handle.getScale(), direction);
    applyCustomScale(next);
  };

  const applyFitWidth = () => {
    const handle = activeHandle;
    if (!handle) return;
    setZoomMode("fit-width");
    handle.fitWidth();
    setScale(handle.getScale());
  };

  const applyFitPage = () => {
    const handle = activeHandle;
    if (!handle) return;
    setZoomMode("fit-page");
    handle.fitPage();
    setScale(handle.getScale());
  };

  const toggleFitOrReset = () => {
    const handle = activeHandle;
    if (!handle) return;
    if (format() === "xlsx") {
      applyCustomScale(1);
      return;
    }
    if (zoomMode() === "fit-width") {
      applyCustomScale(1);
    } else {
      applyFitWidth();
    }
  };

  const handleZoomSelect = (value: string) => {
    if (value === "fit-width") {
      applyFitWidth();
      return;
    }
    if (value === "fit-page") {
      applyFitPage();
      return;
    }
    const parsed = Number.parseFloat(value);
    if (!Number.isNaN(parsed)) {
      applyCustomScale(parsed);
    }
  };

  const zoomSelectValue = () => getOfficeZoomSelectValue(zoomMode(), scale());

  const commitPageInput = () => {
    const parsed = parseOneBasedIndexInput(pageInput(), totalCount());
    if (parsed !== null) {
      goToIndex(parsed, true);
    } else {
      setPageInput(String(currentIndex() + 1));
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
    searchSeq += 1;
    setSearchOpen(false);
    setSearchInput("");
    setSearchQuery("");
    setSearchMatchCount(0);
    setActiveMatchIndex(0);
    setSearching(false);
    activeHandle?.clearFind();
  };

  const stepSearch = (direction: "next" | "prev") => {
    const handle = activeHandle;
    if (!handle || searchMatchCount() === 0) return;
    const seq = ++searchSeq;
    const op = direction === "next" ? handle.findNext() : handle.findPrev();
    void op
      .then((matchIndex) => {
        if (seq !== searchSeq || matchIndex === null) return;
        setActiveMatchIndex(matchIndex);
      })
      .catch(() => undefined);
  };

  // Reset per-file state when switching to a different file
  createEffect(
    () => filePath(),
    (path) => {
      const keepRestored = preserveInitialCache && path === initialPath;
      preserveInitialCache = false;
      if (!keepRestored) {
        pendingRestoreIndex = null;
        pendingRestoreZoom = null;
        setCurrentIndex(0);
        setPageInput("1");
        setZoomMode(format() === "xlsx" ? "custom" : "fit-width");
        setScale(1);
      }
      setTotalCount(0);
      setSheetNames([]);
      setSearchOpen(false);
      setSearchInput("");
      setSearchQuery("");
      setSearchMatchCount(0);
      setActiveMatchIndex(0);
      setSearching(false);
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

  // Watch for external disk updates to the currently open Office file
  const checkDiskStatAndReload = () => {
    const path = filePath();
    if (!path) return;
    void getTransport()
      .statFile(path)
      .then((info) => {
        if (shouldReloadForStatChange(lastFileStat, info)) {
          lastFileStat = info;
          setFileSize(info.size);
          pendingRestoreIndex = currentIndex();
          pendingRestoreZoom = { mode: zoomMode(), scale: scale() };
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
    return () => unsubscribe();
  });

  // Fetch & mount @silurus/ooxml viewer whenever URL, format, or reloadToken changes
  createEffect(
    () => ({
      url: fileUrl(),
      fmt: format(),
      reload: reloadToken(),
    }),
    ({ url, fmt, reload }) => {
      const ticket = loadController.begin();
      searchSeq += 1;
      setErrorInfo(null);
      setSearchMatchCount(0);
      setActiveMatchIndex(0);
      setSearching(false);

      if (!url) {
        loadController.cancel();
        activeHandle = null;
        mountEl?.replaceChildren();
        setReady(false);
        setLoading(false);
        setTotalCount(0);
        setSheetNames([]);
        return;
      }

      const isReload = reload > 0 && activeHandle !== null;
      if (!isReload) {
        setReady(false);
        setLoading(true);
      }

      const cacheBustedUrl = reload > 0 ? `${url}?v=${reload}` : url;

      void (async () => {
        try {
          const response = await fetch(cacheBustedUrl, {
            signal: ticket.signal,
          });
          if (!response.ok) {
            throw new Error(
              `HTTP ${response.status} while reading ${getOfficeFormatNoun(fmt)}`,
            );
          }
          const buffer = await response.arrayBuffer();
          if (!ticket.isCurrent()) return;

          const container = mountEl;
          if (!container) return;

          const handle = await mountOfficeViewer(
            fmt,
            container,
            buffer,
            ticket.signal,
            {
              onLocationChange: (index, total, names) => {
                if (!ticket.isCurrent()) return;
                setTotalCount(total);
                setCurrentIndex(index);
                if (!pageInputFocused()) {
                  setPageInput(String(index + 1));
                }
                if (names) {
                  setSheetNames(names);
                }
              },
              onScaleChange: (nextScale) => {
                if (!ticket.isCurrent()) return;
                setScale(nextScale);
              },
              onRuntimeError: (err) => {
                if (!ticket.isCurrent()) return;
                setErrorInfo(formatOfficeError(err, fmt));
              },
            },
          );

          if (!handle || !ticket.commit(handle)) {
            return;
          }

          activeHandle = handle;

          // Restore zoom preference on reload or cached pane move
          const restoreZoom = pendingRestoreZoom;
          pendingRestoreZoom = null;
          if (restoreZoom) {
            if (restoreZoom.mode === "custom") {
              setZoomMode("custom");
              handle.setScale(clampOfficeZoom(restoreZoom.scale));
              setScale(handle.getScale());
            } else if (restoreZoom.mode === "fit-page") {
              setZoomMode("fit-page");
              handle.fitPage();
              setScale(handle.getScale());
            } else if (fmt !== "xlsx") {
              setZoomMode("fit-width");
              handle.fitWidth();
              setScale(handle.getScale());
            }
          } else {
            setZoomMode(fmt === "xlsx" ? "custom" : "fit-width");
            setScale(handle.getScale());
          }

          // Restore page/slide/sheet index on reload or cached pane move
          const restoreIdx = pendingRestoreIndex;
          pendingRestoreIndex = null;
          if (restoreIdx !== null && handle.getCount() > 0) {
            const clamped = clampZeroBasedIndex(restoreIdx, handle.getCount());
            if (clamped > 0) {
              setCurrentIndex(clamped);
              setPageInput(String(clamped + 1));
              handle.goToIndex(clamped, false);
            }
          }

          setReady(true);
          setLoading(false);
        } catch (err: unknown) {
          if (
            !ticket.isCurrent() ||
            (err instanceof DOMException && err.name === "AbortError")
          ) {
            return;
          }
          loadController.cancel();
          activeHandle = null;
          mountEl?.replaceChildren();
          setReady(false);
          setLoading(false);
          setTotalCount(0);
          setSheetNames([]);
          setErrorInfo(formatOfficeError(err, fmt));
        }
      })();

      return () => {
        if (ticket.isCurrent()) {
          loadController.cancel();
          activeHandle = null;
        }
      };
    },
  );

  // Debounce search input -> searchQuery
  createEffect(
    () => searchInput(),
    (raw) => {
      const timer = window.setTimeout(() => {
        setSearchQuery(raw.trim());
      }, 150);
      return () => window.clearTimeout(timer);
    },
  );

  // Run document search when searchQuery changes
  createEffect(
    () => ({
      query: searchQuery(),
      isReady: ready(),
    }),
    ({ query, isReady }) => {
      const handle = activeHandle;
      const seq = ++searchSeq;
      if (!isReady || !handle || !query) {
        handle?.clearFind();
        setSearchMatchCount(0);
        setActiveMatchIndex(0);
        setSearching(false);
        return;
      }

      setSearching(true);
      void handle
        .findText(query)
        .then(async (count) => {
          if (seq !== searchSeq) return;
          setSearchMatchCount(count);
          if (count > 0) {
            const first = await handle.findNext();
            if (seq !== searchSeq) return;
            setActiveMatchIndex(first ?? 0);
          } else {
            setActiveMatchIndex(0);
          }
          setSearching(false);
        })
        .catch(() => {
          if (seq !== searchSeq) return;
          setSearchMatchCount(0);
          setActiveMatchIndex(0);
          setSearching(false);
        });
    },
  );

  // Observe container resize so split-pane / window resizes re-fit sharply
  onSettled(() => {
    const el = mountEl;
    if (!el) return;
    let lastW = el.clientWidth;
    let lastH = el.clientHeight;
    const ro = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (!entry) return;
      const w = Math.round(entry.contentRect.width);
      const h = Math.round(entry.contentRect.height);
      if (w === lastW && h === lastH) return;
      lastW = w;
      lastH = h;
      if (resizeRafId !== null) return;
      resizeRafId = requestAnimationFrame(() => {
        resizeRafId = null;
        activeHandle?.relayout();
      });
    });
    ro.observe(el);
    return () => {
      ro.disconnect();
      if (resizeRafId !== null) {
        cancelAnimationFrame(resizeRafId);
        resizeRafId = null;
      }
    };
  });

  // Keyboard shortcuts & cleanup on unmount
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

      if (e.metaKey || e.ctrlKey) {
        const lower = e.key.toLowerCase();
        if (lower === "f") {
          e.preventDefault();
          openSearch();
          return;
        }
        if (e.key === "=" || e.key === "+") {
          e.preventDefault();
          stepZoom("in");
          return;
        }
        if (e.key === "-") {
          e.preventDefault();
          stepZoom("out");
          return;
        }
        if (e.key === "0") {
          e.preventDefault();
          if (format() === "xlsx") {
            applyCustomScale(1);
          } else {
            applyFitWidth();
          }
          return;
        }
        return;
      }

      // Page / slide keyboard navigation when focus is inside viewer (not typing in an input)
      if (
        ready() &&
        format() !== "xlsx" &&
        !isEditableElement(target) &&
        totalCount() > 1
      ) {
        if (e.key === "ArrowLeft" || e.key === "PageUp") {
          e.preventDefault();
          goToIndex(currentIndex() - 1, true);
        } else if (e.key === "ArrowRight" || e.key === "PageDown") {
          e.preventDefault();
          goToIndex(currentIndex() + 1, true);
        } else if (e.key === "Home") {
          e.preventDefault();
          goToIndex(0, true);
        } else if (e.key === "End") {
          e.preventDefault();
          goToIndex(totalCount() - 1, true);
        }
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      const path = filePath();
      if (path) {
        props.ctx.setViewState<OfficeViewSnapshot>({
          kind: "office",
          path,
          currentIndex: currentIndex(),
          zoomMode: zoomMode(),
          scale: scale(),
        });
      }
      loadController.cancel();
      activeHandle = null;
      props.ctx.setStatusItems([]);
    };
  });

  // Sync status bar items
  createEffect(
    () => ({
      fmt: format(),
      idx: currentIndex(),
      total: totalCount(),
      sheet: activeSheetName(),
      size: fileSize(),
      mode: zoomMode(),
      s: scale(),
      isReady: ready(),
    }),
    ({ fmt, idx, total, sheet, size, mode, s, isReady }) => {
      const items: StatusItem[] = [];
      items.push({ id: "office-format", label: getOfficeFormatLabel(fmt) });
      if (isReady && total > 0) {
        if (fmt === "docx") {
          items.push({
            id: "office-loc",
            label: `Page ${idx + 1} / ${total}`,
          });
        } else if (fmt === "pptx") {
          items.push({
            id: "office-loc",
            label: `Slide ${idx + 1} / ${total}`,
          });
        } else {
          const sheetSummary = sheet
            ? `${sheet} · ${total} ${total === 1 ? "sheet" : "sheets"}`
            : `${total} ${total === 1 ? "sheet" : "sheets"}`;
          items.push({ id: "office-loc", label: sheetSummary });
        }
      }
      if (size !== null) {
        items.push({ id: "office-size", label: formatFileSize(size) });
      }
      if (isReady) {
        const zoomLabel =
          fmt !== "xlsx" && mode === "fit-width"
            ? `Fit width (${formatOfficeZoomPercent(s)})`
            : fmt !== "xlsx" && mode === "fit-page"
              ? `Fit page (${formatOfficeZoomPercent(s)})`
              : formatOfficeZoomPercent(s);
        items.push({
          id: "office-zoom",
          label: zoomLabel,
          title:
            fmt === "xlsx" ? "Reset zoom to 100%" : "Toggle Fit width / 100%",
          onClick: toggleFitOrReset,
        });
      }
      props.ctx.setStatusItems(items);
      return () => {
        props.ctx.setStatusItems([]);
      };
    },
  );

  const handleWheel = (e: WheelEvent) => {
    if (format() !== "xlsx") return;
    if (!(e.metaKey || e.ctrlKey)) return;
    e.preventDefault();
    stepZoom(e.deltaY < 0 ? "in" : "out");
  };

  return (
    <div
      ref={(el) => {
        rootEl = el;
      }}
      class="office-viewer"
      data-office-format={format()}
    >
      <div
        class="office-toolbar"
        role="toolbar"
        aria-label={`${getOfficeFormatLabel(format())} controls`}
      >
        <div class="office-toolbar-group">
          <span
            class="office-format-tag"
            title={`Read-only ${getOfficeFormatNoun(format())} preview`}
          >
            {getOfficeFormatLabel(format())}
          </span>

          <span class="office-toolbar-sep" />

          <Show
            when={format() !== "xlsx"}
            fallback={
              <div class="office-sheet-summary">
                <Show when={totalCount() > 1}>
                  <button
                    type="button"
                    class="office-tool-btn"
                    title="Previous sheet"
                    disabled={!ready() || currentIndex() <= 0}
                    onClick={() => goToIndex(currentIndex() - 1, false)}
                  >
                    <OfficeChevronLeftIcon />
                  </button>
                </Show>
                <span
                  class="office-sheet-indicator"
                  title={activeSheetName() || undefined}
                >
                  <Show when={ready() && totalCount() > 0} fallback="–">
                    <Show when={activeSheetName()}>
                      <span class="office-sheet-name">{activeSheetName()}</span>
                      <span class="office-sheet-dot">·</span>
                    </Show>
                    <span class="office-sheet-count">
                      {currentIndex() + 1} / {totalCount()}{" "}
                      {totalCount() === 1 ? "sheet" : "sheets"}
                    </span>
                  </Show>
                </span>
                <Show when={totalCount() > 1}>
                  <button
                    type="button"
                    class="office-tool-btn"
                    title="Next sheet"
                    disabled={!ready() || currentIndex() >= totalCount() - 1}
                    onClick={() => goToIndex(currentIndex() + 1, false)}
                  >
                    <OfficeChevronRightIcon />
                  </button>
                </Show>
              </div>
            }
          >
            <button
              type="button"
              class="office-tool-btn"
              title={
                format() === "pptx"
                  ? "Previous slide (← / PageUp)"
                  : "Previous page (← / PageUp)"
              }
              disabled={!ready() || currentIndex() <= 0}
              onClick={() => goToIndex(currentIndex() - 1, true)}
            >
              <OfficeChevronUpIcon />
            </button>

            <div class="office-page-jump">
              <input
                type="text"
                inputmode="numeric"
                class="office-page-input"
                aria-label={
                  format() === "pptx" ? "Current slide" : "Current page"
                }
                disabled={!ready() || totalCount() === 0}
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
                    setPageInput(String(currentIndex() + 1));
                    e.currentTarget.blur();
                  }
                }}
              />
              <span class="office-page-total">/ {totalCount() || "–"}</span>
            </div>

            <button
              type="button"
              class="office-tool-btn"
              title={
                format() === "pptx"
                  ? "Next slide (→ / PageDown)"
                  : "Next page (→ / PageDown)"
              }
              disabled={!ready() || currentIndex() >= totalCount() - 1}
              onClick={() => goToIndex(currentIndex() + 1, true)}
            >
              <OfficeChevronDownIcon />
            </button>
          </Show>
        </div>

        <div class="office-toolbar-group">
          <button
            type="button"
            class="office-tool-btn"
            title="Zoom out (Ctrl/Cmd + -)"
            disabled={!ready() || scale() <= MIN_OFFICE_ZOOM}
            onClick={() => stepZoom("out")}
          >
            <OfficeMinusIcon />
          </button>

          <select
            class="office-zoom-select"
            aria-label="Zoom level"
            disabled={!ready()}
            value={zoomSelectValue()}
            onChange={(e) => handleZoomSelect(e.currentTarget.value)}
          >
            <Show when={format() !== "xlsx"}>
              <option value="fit-width">Fit width</option>
              <option value="fit-page">Fit page</option>
            </Show>
            <Show when={zoomSelectValue() === "custom"}>
              <option value="custom">{formatOfficeZoomPercent(scale())}</option>
            </Show>
            <For each={OFFICE_ZOOM_PRESETS}>
              {(preset) => (
                <option value={String(preset)}>
                  {Math.round(preset * 100)}%
                </option>
              )}
            </For>
          </select>

          <button
            type="button"
            class="office-tool-btn"
            title="Zoom in (Ctrl/Cmd + +)"
            disabled={!ready() || scale() >= MAX_OFFICE_ZOOM}
            onClick={() => stepZoom("in")}
          >
            <OfficePlusIcon />
          </button>
        </div>

        <div class="office-toolbar-group">
          <button
            type="button"
            class={{ "office-tool-btn": true, "is-active": searchOpen() }}
            title="Find in document (Ctrl/Cmd + F)"
            disabled={!ready()}
            onClick={() => (searchOpen() ? closeSearch() : openSearch())}
          >
            <OfficeSearchIcon />
          </button>

          <span class="office-toolbar-sep" />

          <button
            type="button"
            class="office-external-btn"
            title="Open in default external application"
            disabled={!filePath()}
            onClick={handleOpenExternal}
          >
            <OfficeExternalIcon />
            <span class="office-external-label">Open</span>
          </button>
        </div>
      </div>

      <Show when={searchOpen()}>
        <div class="office-searchbar">
          <input
            ref={(el) => {
              searchInputEl = el;
            }}
            type="text"
            class="office-search-input"
            placeholder={`Find in ${getOfficeFormatLabel(format())}...`}
            value={searchInput()}
            onInput={(e) => setSearchInput(e.currentTarget.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                stepSearch(e.shiftKey ? "prev" : "next");
              } else if (e.key === "Escape") {
                e.preventDefault();
                closeSearch();
              }
            }}
          />
          <span class="office-search-count">
            <Show when={!searching()} fallback="Searching...">
              <Show when={searchQuery().length > 0} fallback="">
                {searchMatchCount() > 0
                  ? `${activeMatchIndex() + 1} / ${searchMatchCount()}`
                  : "No matches"}
              </Show>
            </Show>
          </span>
          <button
            type="button"
            class="office-tool-btn"
            title="Previous match (Shift + Enter)"
            disabled={searchMatchCount() === 0}
            onClick={() => stepSearch("prev")}
          >
            <OfficeChevronUpIcon />
          </button>
          <button
            type="button"
            class="office-tool-btn"
            title="Next match (Enter)"
            disabled={searchMatchCount() === 0}
            onClick={() => stepSearch("next")}
          >
            <OfficeChevronDownIcon />
          </button>
          <button
            type="button"
            class="office-tool-btn"
            title="Close search (Esc)"
            onClick={closeSearch}
          >
            <CloseIcon size={12} />
          </button>
        </div>
      </Show>

      <div class="office-stage" tabindex={-1} onWheel={handleWheel}>
        <div
          ref={(el) => {
            mountEl = el;
          }}
          class={{
            "office-mount": true,
            "is-xlsx": format() === "xlsx",
            "is-hidden": Boolean(errorInfo()),
          }}
        />

        <Show when={loading()}>
          <div class="office-state-overlay" role="status" aria-live="polite">
            <div class="media-fallback office-state-card">
              <p class="media-fallback-title">
                Loading {getOfficeFormatLabel(format())}…
              </p>
              <p class="media-fallback-hint">
                Preparing {getOfficeFormatNoun(format())} preview
              </p>
            </div>
          </div>
        </Show>

        <Show when={!loading() && errorInfo()}>
          {(info) => (
            <div class="office-state-overlay" role="alert">
              <div class="media-fallback office-state-card">
                <p class="media-fallback-title">{info().title}</p>
                <p class="media-fallback-hint">{info().detail}</p>
                <div class="office-error-actions">
                  <button
                    type="button"
                    class="subtle-btn"
                    onClick={() => setReloadToken((t) => t + 1)}
                  >
                    Retry
                  </button>
                  <button
                    type="button"
                    class="subtle-btn office-error-external"
                    onClick={handleOpenExternal}
                  >
                    <OfficeExternalIcon size={12} />
                    <span>Open externally</span>
                  </button>
                </div>
              </div>
            </div>
          )}
        </Show>
      </div>
    </div>
  );
}
