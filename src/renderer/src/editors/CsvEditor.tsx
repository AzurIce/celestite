import {
  createEffect,
  createMemo,
  createSignal,
  For,
  onSettled,
  Show,
} from "solid-js";
import { ContextMenu, type ContextMenuItem } from "../components/ContextMenu";
import { transportCapabilities } from "../transport";
import type { EditorContext, StatusItem } from "../workbench/types";
import {
  CsvAddColIcon,
  CsvAddRowIcon,
  CsvClearIcon,
  CsvHeaderRowIcon,
  CsvSearchIcon,
  CsvSortAscIcon,
  CsvSortDescIcon,
  CsvWrapIcon,
} from "./csv/CsvIcons";
import {
  buildViewRowIndices,
  CSV_DELIMITER_OPTIONS,
  type CsvDelimiter,
  type CsvDocument,
  type CsvSortState,
  deleteCsvColumn,
  deleteCsvRow,
  detectNumericColumns,
  estimateColumnWidths,
  getColumnLabel,
  getDelimiterLabel,
  insertCsvColumn,
  insertCsvRow,
  parseCsv,
  serializeCsv,
  updateCsvCell,
} from "./csv/csvModel";

interface CsvEditorProps {
  ctx: EditorContext;
}

interface CellCoord {
  row: number;
  col: number;
}

interface CsvContextMenuState {
  x: number;
  y: number;
  items: ContextMenuItem[];
}

interface CsvViewSnapshot {
  kind: "csv";
  docId: string;
  hasHeader: boolean;
  wrapText: boolean;
  delimiterOverride: CsvDelimiter | null;
  filter: string;
  sort: CsvSortState | null;
  customWidths: Record<number, number>;
  scrollTop: number;
  scrollLeft: number;
}

const ROW_HEIGHT = 30;
const VIRTUALIZE_THRESHOLD = 80;
const VIRTUAL_OVERSCAN = 16;
const WRAPPED_PAGE_SIZE = 500;
const MIN_COL_WIDTH = 56;
const MAX_COL_WIDTH = 640;
const MAX_HISTORY = 100;

export function CsvEditor(props: CsvEditorProps) {
  let scrollEl: HTMLDivElement | undefined;
  let filterInputEl: HTMLInputElement | undefined;
  let editInputEl: HTMLTextAreaElement | undefined;
  let activeResizeCleanup: (() => void) | null = null;
  let suppressNextHeaderClick = false;
  let undoStack: string[] = [];
  let redoStack: string[] = [];

  const initialDoc = props.ctx.doc();
  const cachedView = props.ctx.getViewState<CsvViewSnapshot>();
  const canRestoreView = Boolean(
    cachedView &&
    cachedView.kind === "csv" &&
    initialDoc &&
    cachedView.docId === initialDoc.id,
  );

  const [hasHeader, setHasHeader] = createSignal(
    canRestoreView ? cachedView!.hasHeader : true,
  );
  const [wrapText, setWrapText] = createSignal(
    canRestoreView ? cachedView!.wrapText : false,
  );
  const [delimiterOverride, setDelimiterOverride] =
    createSignal<CsvDelimiter | null>(
      canRestoreView ? cachedView!.delimiterOverride : null,
    );
  const [filter, setFilter] = createSignal(
    canRestoreView ? cachedView!.filter : "",
  );
  const [sort, setSort] = createSignal<CsvSortState | null>(
    canRestoreView ? cachedView!.sort : null,
  );
  const [customWidths, setCustomWidths] = createSignal<Record<number, number>>(
    canRestoreView ? { ...cachedView!.customWidths } : {},
  );

  const [selectedCell, setSelectedCell] = createSignal<CellCoord | null>(null);
  const [editingCell, setEditingCell] = createSignal<CellCoord | null>(null);
  const [editDraft, setEditDraft] = createSignal("");
  const [contextMenu, setContextMenu] =
    createSignal<CsvContextMenuState | null>(null);

  const [scrollTop, setScrollTop] = createSignal(
    canRestoreView ? cachedView!.scrollTop : 0,
  );
  const [viewportHeight, setViewportHeight] = createSignal(600);
  const [wrappedLimit, setWrappedLimit] = createSignal(WRAPPED_PAGE_SIZE);

  const loadedDoc = createMemo(() => {
    const d = props.ctx.doc();
    return d && d.loaded ? d : undefined;
  });

  const isReadOnly = createMemo(() =>
    Boolean(loadedDoc()?.readOnly || transportCapabilities().readOnly),
  );

  const csvDoc = createMemo<CsvDocument>(() => {
    const doc = loadedDoc();
    if (!doc) {
      return {
        rows: [],
        columnCount: 0,
        delimiter: ",",
        lineEnding: "\n",
        hasBom: false,
        trailingNewline: false,
      };
    }
    return parseCsv(doc.content, {
      delimiter: delimiterOverride() ?? undefined,
      fileName: doc.name,
    });
  });

  const columnCount = createMemo(() => csvDoc().columnCount);

  const columnIndices = createMemo(() => {
    const count = columnCount();
    const list: number[] = [];
    for (let i = 0; i < count; i += 1) list.push(i);
    return list;
  });

  const headerLabels = createMemo<string[]>(() => {
    const doc = csvDoc();
    const useHeader = hasHeader() && doc.rows.length > 0;
    const labels: string[] = [];
    for (let c = 0; c < doc.columnCount; c += 1) {
      if (useHeader) {
        labels.push(doc.rows[0]?.[c] ?? "");
      } else {
        labels.push(getColumnLabel(c));
      }
    }
    return labels;
  });

  const totalDataRows = createMemo(() => {
    const len = csvDoc().rows.length;
    if (len === 0) return 0;
    return hasHeader() ? Math.max(0, len - 1) : len;
  });

  const viewRowIndices = createMemo<number[]>(() =>
    buildViewRowIndices(csvDoc().rows, {
      hasHeader: hasHeader(),
      filter: filter(),
      sort: sort(),
    }),
  );

  const numericColumns = createMemo<boolean[]>(() => {
    const doc = csvDoc();
    const startRow = hasHeader() && doc.rows.length > 0 ? 1 : 0;
    return detectNumericColumns(doc.rows, startRow, doc.columnCount);
  });

  const estimatedWidths = createMemo<number[]>(() => {
    const doc = csvDoc();
    return estimateColumnWidths(doc.rows, doc.columnCount, hasHeader());
  });

  const getColumnWidth = (col: number): number =>
    customWidths()[col] ?? estimatedWidths()[col] ?? 120;

  const isVirtualized = createMemo(
    () => !wrapText() && viewRowIndices().length > VIRTUALIZE_THRESHOLD,
  );

  const visibleSlice = createMemo(() => {
    const all = viewRowIndices();
    if (isVirtualized()) {
      const top = scrollTop();
      const vp = Math.max(200, viewportHeight());
      const start = Math.max(
        0,
        Math.floor(top / ROW_HEIGHT) - VIRTUAL_OVERSCAN,
      );
      const end = Math.min(
        all.length,
        Math.ceil((top + vp) / ROW_HEIGHT) + VIRTUAL_OVERSCAN,
      );
      return {
        indices: all.slice(start, end),
        startIndex: start,
        topSpacer: start * ROW_HEIGHT,
        bottomSpacer: (all.length - end) * ROW_HEIGHT,
        truncatedCount: 0,
      };
    }

    if (wrapText() && all.length > wrappedLimit()) {
      const lim = wrappedLimit();
      return {
        indices: all.slice(0, lim),
        startIndex: 0,
        topSpacer: 0,
        bottomSpacer: 0,
        truncatedCount: all.length - lim,
      };
    }

    return {
      indices: all,
      startIndex: 0,
      topSpacer: 0,
      bottomSpacer: 0,
      truncatedCount: 0,
    };
  });

  const gutterWidth = createMemo(() => {
    const digits = String(Math.max(1, csvDoc().rows.length)).length;
    return Math.max(44, digits * 8 + 20);
  });

  const totalTableWidth = createMemo(() => {
    let total = gutterWidth();
    const count = columnCount();
    for (let c = 0; c < count; c += 1) {
      total += getColumnWidth(c);
    }
    return total;
  });

  const applyDocMutation = (mutate: (current: CsvDocument) => CsvDocument) => {
    const doc = loadedDoc();
    if (!doc || isReadOnly()) return;
    const currentCsv = csvDoc();
    const nextCsv = mutate(currentCsv);
    const nextText = serializeCsv(nextCsv);
    if (nextText === doc.content) return;

    undoStack.push(doc.content);
    if (undoStack.length > MAX_HISTORY) {
      undoStack.shift();
    }
    redoStack = [];
    props.ctx.workspace.updateContent(doc.id, nextText, {
      sourceTabId: props.ctx.tabId,
    });
  };

  const handleUndo = () => {
    const doc = loadedDoc();
    if (!doc || isReadOnly() || undoStack.length === 0) return;
    const prev = undoStack.pop()!;
    redoStack.push(doc.content);
    setEditingCell(null);
    props.ctx.workspace.updateContent(doc.id, prev, {
      sourceTabId: props.ctx.tabId,
    });
  };

  const handleRedo = () => {
    const doc = loadedDoc();
    if (!doc || isReadOnly() || redoStack.length === 0) return;
    const next = redoStack.pop()!;
    undoStack.push(doc.content);
    setEditingCell(null);
    props.ctx.workspace.updateContent(doc.id, next, {
      sourceTabId: props.ctx.tabId,
    });
  };

  const startEditing = (row: number, col: number) => {
    if (isReadOnly()) return;
    const doc = csvDoc();
    const currentVal = doc.rows[row]?.[col] ?? "";
    setSelectedCell({ row, col });
    setEditingCell({ row, col });
    setEditDraft(currentVal);
    requestAnimationFrame(() => {
      if (!editInputEl) return;
      editInputEl.focus();
      editInputEl.select();
    });
  };

  const commitEdit = () => {
    const editing = editingCell();
    if (!editing) return;
    const nextValue = editDraft();
    setEditingCell(null);
    applyDocMutation((current) =>
      updateCsvCell(current, editing.row, editing.col, nextValue),
    );
  };

  const cancelEdit = () => {
    setEditingCell(null);
    scrollEl?.focus();
  };

  const scrollRowIntoView = (rawRowIdx: number) => {
    if (!scrollEl) return;
    if (hasHeader() && rawRowIdx === 0) {
      scrollEl.scrollTop = 0;
      return;
    }
    const visIdx = viewRowIndices().indexOf(rawRowIdx);
    if (visIdx === -1) return;
    if (isVirtualized()) {
      const headerHeight = 32;
      const rowTop = visIdx * ROW_HEIGHT;
      const rowBottom = rowTop + ROW_HEIGHT;
      const curTop = scrollEl.scrollTop;
      const curBottom = curTop + scrollEl.clientHeight - headerHeight;
      if (rowTop < curTop) {
        scrollEl.scrollTop = rowTop;
      } else if (rowBottom > curBottom) {
        scrollEl.scrollTop = Math.max(
          0,
          rowBottom - (scrollEl.clientHeight - headerHeight),
        );
      }
    } else {
      const rowEl = scrollEl.querySelector<HTMLElement>(
        `tr[data-raw-row="${rawRowIdx}"]`,
      );
      rowEl?.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
  };

  const moveSelection = (deltaVisRow: number, deltaCol: number) => {
    const cols = columnCount();
    const visible = viewRowIndices();
    if (cols === 0) return;

    const current = selectedCell();
    if (!current) {
      const firstRow = visible.length > 0 ? visible[0]! : hasHeader() ? 0 : -1;
      if (firstRow >= 0) {
        setSelectedCell({ row: firstRow, col: 0 });
        scrollRowIntoView(firstRow);
      }
      return;
    }

    let nextCol = current.col + deltaCol;
    let rowStep = deltaVisRow;
    if (nextCol < 0) {
      nextCol = cols - 1;
      rowStep -= 1;
    } else if (nextCol >= cols) {
      nextCol = 0;
      rowStep += 1;
    }

    if (rowStep === 0) {
      setSelectedCell({ row: current.row, col: nextCol });
      return;
    }

    // Build navigable row sequence (header row if enabled + visible data rows)
    const navigableRows =
      hasHeader() && csvDoc().rows.length > 0 ? [0, ...visible] : visible;
    if (navigableRows.length === 0) return;

    const curPos = navigableRows.indexOf(current.row);
    const nextPos =
      curPos === -1
        ? 0
        : Math.max(0, Math.min(navigableRows.length - 1, curPos + rowStep));
    const nextRow = navigableRows[nextPos]!;
    setSelectedCell({ row: nextRow, col: nextCol });
    scrollRowIntoView(nextRow);
  };

  const cycleSort = (col: number) => {
    setSort((prev) => {
      if (!prev || prev.col !== col) return { col, direction: "asc" };
      if (prev.direction === "asc") return { col, direction: "desc" };
      return null;
    });
  };

  const copyToClipboard = (text: string) => {
    void navigator.clipboard?.writeText(text).catch(() => undefined);
  };

  const handleAppendRow = () => {
    const doc = csvDoc();
    if (doc.rows.length === 0) {
      applyDocMutation((cur) => ({
        ...cur,
        rows: [
          ["Column 1", "Column 2"],
          ["", ""],
        ],
        columnCount: 2,
      }));
      setSelectedCell({ row: 1, col: 0 });
      return;
    }
    const targetIdx = doc.rows.length;
    applyDocMutation((cur) => insertCsvRow(cur, targetIdx));
    setSelectedCell({ row: targetIdx, col: 0 });
    requestAnimationFrame(() => scrollRowIntoView(targetIdx));
  };

  const handleAppendColumn = () => {
    const doc = csvDoc();
    const targetCol = doc.columnCount;
    const headerName = `Column ${targetCol + 1}`;
    applyDocMutation((cur) =>
      insertCsvColumn(cur, targetCol, {
        hasHeader: hasHeader(),
        headerName,
      }),
    );
    setSelectedCell({ row: 0, col: targetCol });
  };

  const openCellContextMenu = (
    e: MouseEvent,
    rawRowIdx: number,
    colIdx: number | null,
  ) => {
    e.preventDefault();
    const doc = csvDoc();
    const rowData = doc.rows[rawRowIdx] ?? [];
    if (colIdx !== null) {
      setSelectedCell({ row: rawRowIdx, col: colIdx });
    }

    const items: ContextMenuItem[] = [];
    if (colIdx !== null) {
      const cellVal = rowData[colIdx] ?? "";
      items.push(
        {
          id: "edit-cell",
          label: "Edit cell",
          shortcut: "Enter",
          onSelect: () => startEditing(rawRowIdx, colIdx),
        },
        {
          id: "copy-cell",
          label: "Copy cell",
          shortcut: "⌘C",
          onSelect: () => copyToClipboard(cellVal),
        },
      );
    }

    items.push({
      id: "copy-row",
      label: "Copy row",
      onSelect: () => copyToClipboard(rowData.join("\t")),
    });

    items.push(
      {
        id: "insert-row-above",
        label: "Insert row above",
        separatorBefore: true,
        onSelect: () => applyDocMutation((cur) => insertCsvRow(cur, rawRowIdx)),
      },
      {
        id: "insert-row-below",
        label: "Insert row below",
        onSelect: () =>
          applyDocMutation((cur) => insertCsvRow(cur, rawRowIdx + 1)),
      },
      {
        id: "delete-row",
        label: "Delete row",
        onSelect: () => {
          applyDocMutation((cur) => deleteCsvRow(cur, rawRowIdx));
          setSelectedCell(null);
        },
      },
    );

    if (colIdx !== null) {
      items.push(
        {
          id: "insert-col-left",
          label: "Insert column left",
          separatorBefore: true,
          onSelect: () =>
            applyDocMutation((cur) =>
              insertCsvColumn(cur, colIdx, {
                hasHeader: hasHeader(),
                headerName: `Column ${cur.columnCount + 1}`,
              }),
            ),
        },
        {
          id: "insert-col-right",
          label: "Insert column right",
          onSelect: () =>
            applyDocMutation((cur) =>
              insertCsvColumn(cur, colIdx + 1, {
                hasHeader: hasHeader(),
                headerName: `Column ${cur.columnCount + 1}`,
              }),
            ),
        },
        {
          id: "delete-col",
          label: "Delete column",
          disabled: doc.columnCount <= 1,
          onSelect: () => {
            applyDocMutation((cur) => deleteCsvColumn(cur, colIdx));
            setSelectedCell(null);
            setSort((prev) => {
              if (!prev) return null;
              if (prev.col === colIdx) return null;
              if (prev.col > colIdx) {
                return { ...prev, col: prev.col - 1 };
              }
              return prev;
            });
          },
        },
      );
    }

    setContextMenu({ x: e.clientX, y: e.clientY, items });
  };

  const openHeaderContextMenu = (e: MouseEvent, colIdx: number) => {
    e.preventDefault();
    const doc = csvDoc();
    const curSort = sort();
    const items: ContextMenuItem[] = [];

    if (hasHeader() && doc.rows.length > 0) {
      items.push({
        id: "edit-header",
        label: "Rename column",
        onSelect: () => startEditing(0, colIdx),
      });
    }

    items.push(
      {
        id: "sort-asc",
        label: "Sort ascending",
        separatorBefore: items.length > 0,
        onSelect: () => setSort({ col: colIdx, direction: "asc" }),
      },
      {
        id: "sort-desc",
        label: "Sort descending",
        onSelect: () => setSort({ col: colIdx, direction: "desc" }),
      },
    );

    if (curSort && curSort.col === colIdx) {
      items.push({
        id: "clear-sort",
        label: "Clear sort",
        onSelect: () => setSort(null),
      });
    }

    items.push(
      {
        id: "insert-col-left",
        label: "Insert column left",
        separatorBefore: true,
        onSelect: () =>
          applyDocMutation((cur) =>
            insertCsvColumn(cur, colIdx, {
              hasHeader: hasHeader(),
              headerName: `Column ${cur.columnCount + 1}`,
            }),
          ),
      },
      {
        id: "insert-col-right",
        label: "Insert column right",
        onSelect: () =>
          applyDocMutation((cur) =>
            insertCsvColumn(cur, colIdx + 1, {
              hasHeader: hasHeader(),
              headerName: `Column ${cur.columnCount + 1}`,
            }),
          ),
      },
      {
        id: "delete-col",
        label: "Delete column",
        disabled: doc.columnCount <= 1,
        onSelect: () => {
          applyDocMutation((cur) => deleteCsvColumn(cur, colIdx));
          setSelectedCell(null);
          setSort((prev) => {
            if (!prev) return null;
            if (prev.col === colIdx) return null;
            if (prev.col > colIdx) return { ...prev, col: prev.col - 1 };
            return prev;
          });
        },
      },
    );

    if (customWidths()[colIdx] !== undefined) {
      items.push({
        id: "reset-width",
        label: "Reset column width",
        separatorBefore: true,
        onSelect: () => {
          setCustomWidths((prev) => {
            const next = { ...prev };
            delete next[colIdx];
            return next;
          });
        },
      });
    }

    setContextMenu({ x: e.clientX, y: e.clientY, items });
  };

  const startColumnResize = (e: MouseEvent, colIdx: number) => {
    e.preventDefault();
    e.stopPropagation();
    activeResizeCleanup?.();

    const startX = e.clientX;
    const startWidth = getColumnWidth(colIdx);
    let moved = false;

    const handleMove = (ev: MouseEvent) => {
      const delta = ev.clientX - startX;
      if (Math.abs(delta) > 2) moved = true;
      const nextWidth = Math.max(
        MIN_COL_WIDTH,
        Math.min(MAX_COL_WIDTH, Math.round(startWidth + delta)),
      );
      setCustomWidths((prev) => ({ ...prev, [colIdx]: nextWidth }));
    };

    const handleUp = () => {
      cleanup();
      if (moved) {
        suppressNextHeaderClick = true;
        window.setTimeout(() => {
          suppressNextHeaderClick = false;
        }, 0);
      }
    };

    const cleanup = () => {
      window.removeEventListener("mousemove", handleMove);
      window.removeEventListener("mouseup", handleUp);
      document.body.classList.remove("is-col-resizing");
      activeResizeCleanup = null;
    };

    activeResizeCleanup = cleanup;
    document.body.classList.add("is-col-resizing");
    window.addEventListener("mousemove", handleMove);
    window.addEventListener("mouseup", handleUp);
  };

  const handleGridKeyDown = (e: KeyboardEvent) => {
    if (editingCell()) return;
    if (document.activeElement === filterInputEl) return;

    const sel = selectedCell();
    if (e.key === "ArrowDown") {
      e.preventDefault();
      moveSelection(1, 0);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      moveSelection(-1, 0);
    } else if (e.key === "ArrowRight") {
      e.preventDefault();
      moveSelection(0, 1);
    } else if (e.key === "ArrowLeft") {
      e.preventDefault();
      moveSelection(0, -1);
    } else if (e.key === "Tab") {
      e.preventDefault();
      moveSelection(0, e.shiftKey ? -1 : 1);
    } else if ((e.key === "Enter" || e.key === "F2") && sel) {
      e.preventDefault();
      startEditing(sel.row, sel.col);
    } else if (e.key === "Escape") {
      setSelectedCell(null);
      setContextMenu(null);
    } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "c" && sel) {
      const browserSel = window.getSelection()?.toString();
      if (!browserSel) {
        e.preventDefault();
        copyToClipboard(csvDoc().rows[sel.row]?.[sel.col] ?? "");
      }
    }
  };

  const handleEditKeyDown = (e: KeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      cancelEdit();
      return;
    }
    if (e.key === "Enter" && !e.shiftKey && !e.altKey) {
      e.preventDefault();
      e.stopPropagation();
      commitEdit();
      moveSelection(1, 0);
      scrollEl?.focus();
      return;
    }
    if (e.key === "Tab") {
      e.preventDefault();
      e.stopPropagation();
      commitEdit();
      moveSelection(0, e.shiftKey ? -1 : 1);
      scrollEl?.focus();
    }
  };

  // Reset wrapped pagination when filter/sort changes
  createEffect(
    () => ({ q: filter(), s: sort(), w: wrapText() }),
    () => {
      setWrappedLimit(WRAPPED_PAGE_SIZE);
    },
  );

  // Consume pending line navigation targets
  createEffect(
    () => ({ doc: loadedDoc(), pending: props.ctx.pendingLocation() }),
    ({ doc, pending }) => {
      if (!doc || !pending || pending.docId !== doc.id) return;
      const totalRows = csvDoc().rows.length;
      if (totalRows > 0) {
        const clampedRow = Math.max(0, Math.min(totalRows - 1, pending.line));
        setSelectedCell({ row: clampedRow, col: 0 });
        requestAnimationFrame(() => scrollRowIntoView(clampedRow));
      }
      props.ctx.clearPendingLocation(pending.seq);
    },
  );

  // Sync status bar items
  createEffect(
    () => ({
      doc: csvDoc(),
      totalData: totalDataRows(),
      shown: viewRowIndices().length,
      filtering: filter().trim().length > 0,
      sel: selectedCell(),
      header: hasHeader(),
    }),
    ({ doc, totalData, shown, filtering, sel, header }) => {
      const items: StatusItem[] = [];
      const rowLabel = filtering
        ? `${shown} / ${totalData} ${totalData === 1 ? "row" : "rows"}`
        : `${totalData} ${totalData === 1 ? "row" : "rows"}`;
      const colLabel = `${doc.columnCount} ${doc.columnCount === 1 ? "col" : "cols"}`;
      items.push({ id: "csv-dims", label: `${rowLabel} × ${colLabel}` });

      if (sel) {
        const rowTag =
          header && sel.row === 0
            ? "Header"
            : `R${header ? sel.row : sel.row + 1}`;
        items.push({
          id: "csv-cell",
          label: `${rowTag}, ${getColumnLabel(sel.col)}`,
        });
      }

      items.push({
        id: "csv-delim",
        label: getDelimiterLabel(doc.delimiter),
        title: "Click to cycle delimiter",
        onClick: () => {
          const curIdx = CSV_DELIMITER_OPTIONS.findIndex(
            (opt) => opt.value === doc.delimiter,
          );
          const next =
            CSV_DELIMITER_OPTIONS[(curIdx + 1) % CSV_DELIMITER_OPTIONS.length]!;
          setDelimiterOverride(next.value);
        },
      });

      items.push({
        id: "csv-encoding",
        label: doc.hasBom ? "UTF-8 BOM" : "UTF-8",
      });

      props.ctx.setStatusItems(items);
      return () => {
        props.ctx.setStatusItems([]);
      };
    },
  );

  // Measure viewport, restore scroll position, attach global shortcuts, persist viewState
  onSettled(() => {
    const mountedDocId = props.ctx.doc()?.id ?? "";

    if (canRestoreView && scrollEl) {
      requestAnimationFrame(() => {
        if (!scrollEl) return;
        scrollEl.scrollTop = cachedView!.scrollTop;
        scrollEl.scrollLeft = cachedView!.scrollLeft;
        setScrollTop(cachedView!.scrollTop);
      });
    }

    let resizeObserver: ResizeObserver | null = null;
    if (scrollEl) {
      setViewportHeight(scrollEl.clientHeight || 600);
      if (typeof ResizeObserver !== "undefined") {
        resizeObserver = new ResizeObserver((entries) => {
          const h = entries[0]?.contentRect.height;
          if (h && h > 0) setViewportHeight(h);
        });
        resizeObserver.observe(scrollEl);
      }
    }

    const onKeyDown = (e: KeyboardEvent) => {
      if (!props.ctx.isActivePane()) return;
      if (!(e.metaKey || e.ctrlKey)) return;

      const key = e.key.toLowerCase();
      if (key === "f") {
        e.preventDefault();
        filterInputEl?.focus();
        filterInputEl?.select();
        return;
      }

      if (editingCell() || document.activeElement === filterInputEl) return;
      if (key === "z" && !e.shiftKey) {
        if (undoStack.length > 0) {
          e.preventDefault();
          handleUndo();
        }
      } else if ((key === "z" && e.shiftKey) || key === "y") {
        if (redoStack.length > 0) {
          e.preventDefault();
          handleRedo();
        }
      }
    };

    window.addEventListener("keydown", onKeyDown);

    return () => {
      window.removeEventListener("keydown", onKeyDown);
      resizeObserver?.disconnect();
      activeResizeCleanup?.();
      props.ctx.setStatusItems([]);
      if (mountedDocId) {
        props.ctx.setViewState<CsvViewSnapshot>({
          kind: "csv",
          docId: mountedDocId,
          hasHeader: hasHeader(),
          wrapText: wrapText(),
          delimiterOverride: delimiterOverride(),
          filter: filter(),
          sort: sort(),
          customWidths: customWidths(),
          scrollTop: scrollEl?.scrollTop ?? scrollTop(),
          scrollLeft: scrollEl?.scrollLeft ?? 0,
        });
      }
    };
  });

  const activeSortLabel = createMemo(() => {
    const s = sort();
    if (!s) return null;
    const label = headerLabels()[s.col] || getColumnLabel(s.col);
    return {
      label,
      direction: s.direction,
    };
  });

  return (
    <div class="csv-editor">
      <div class="csv-toolbar" role="toolbar" aria-label="CSV table controls">
        <div class="csv-toolbar-group csv-toolbar-left">
          <div class="csv-search-box">
            <span class="csv-search-icon" aria-hidden="true">
              <CsvSearchIcon size={13} />
            </span>
            <input
              ref={(el) => {
                filterInputEl = el;
              }}
              type="text"
              class="csv-search-input"
              placeholder="Filter rows…"
              value={filter()}
              onInput={(e) => setFilter(e.currentTarget.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  e.preventDefault();
                  if (filter()) {
                    setFilter("");
                  } else {
                    scrollEl?.focus();
                  }
                }
              }}
            />
            <Show when={filter().length > 0}>
              <span class="csv-search-count">
                {viewRowIndices().length}/{totalDataRows()}
              </span>
              <button
                type="button"
                class="csv-search-clear"
                title="Clear filter"
                onClick={() => {
                  setFilter("");
                  filterInputEl?.focus();
                }}
              >
                <CsvClearIcon size={12} />
              </button>
            </Show>
          </div>

          <Show when={activeSortLabel()}>
            {(info) => (
              <button
                type="button"
                class="csv-sort-chip"
                title="Click to clear sorting"
                onClick={() => setSort(null)}
              >
                <span class="csv-sort-chip-name">{info().label}</span>
                <span class="csv-sort-chip-dir">
                  {info().direction === "asc" ? "↑" : "↓"}
                </span>
                <CsvClearIcon size={11} />
              </button>
            )}
          </Show>
        </div>

        <div class="csv-toolbar-group">
          <label class="csv-delim-control" title="Field delimiter">
            <select
              class="csv-delim-select"
              aria-label="Field delimiter"
              value={delimiterOverride() ?? "auto"}
              onChange={(e) => {
                const val = e.currentTarget.value;
                setDelimiterOverride(
                  val === "auto" ? null : (val as CsvDelimiter),
                );
              }}
            >
              <option value="auto">
                Auto (
                {CSV_DELIMITER_OPTIONS.find(
                  (opt) => opt.value === csvDoc().delimiter,
                )?.shortLabel ?? ","}
                )
              </option>
              <For each={CSV_DELIMITER_OPTIONS}>
                {(opt) => <option value={opt.value}>{opt.label}</option>}
              </For>
            </select>
          </label>

          <span class="csv-toolbar-sep" />

          <button
            type="button"
            class={{ "csv-tool-btn": true, "is-active": hasHeader() }}
            title={
              hasHeader()
                ? "First row is header (click to show as data)"
                : "Show first row as column headers"
            }
            onClick={() => setHasHeader((v) => !v)}
          >
            <CsvHeaderRowIcon />
          </button>

          <button
            type="button"
            class={{ "csv-tool-btn": true, "is-active": wrapText() }}
            title={wrapText() ? "Disable text wrap" : "Wrap cell text"}
            onClick={() => setWrapText((v) => !v)}
          >
            <CsvWrapIcon />
          </button>

          <Show when={!isReadOnly()}>
            <span class="csv-toolbar-sep" />

            <button
              type="button"
              class="csv-tool-btn"
              title="Append row"
              disabled={!loadedDoc()}
              onClick={handleAppendRow}
            >
              <CsvAddRowIcon />
            </button>

            <button
              type="button"
              class="csv-tool-btn"
              title="Append column"
              disabled={!loadedDoc()}
              onClick={handleAppendColumn}
            >
              <CsvAddColIcon />
            </button>
          </Show>
        </div>
      </div>

      <Show
        when={loadedDoc()}
        fallback={
          <div class="csv-state-view">
            <p class="media-fallback-hint">Loading table…</p>
          </div>
        }
      >
        <Show
          when={csvDoc().rows.length > 0 && columnCount() > 0}
          fallback={
            <div class="csv-state-view">
              <p class="media-fallback-title">Empty CSV file</p>
              <p class="media-fallback-hint">
                Add rows to start building a table, or switch to Plain text
              </p>
              <Show when={!isReadOnly()}>
                <button
                  type="button"
                  class="subtle-btn csv-empty-action"
                  onClick={handleAppendRow}
                >
                  Create table
                </button>
              </Show>
            </div>
          }
        >
          <div
            ref={(el) => {
              scrollEl = el;
            }}
            class={{
              "csv-scroll": true,
              "is-wrapped": wrapText(),
            }}
            tabindex={0}
            onScroll={(e) => {
              setScrollTop(e.currentTarget.scrollTop);
              if (contextMenu()) setContextMenu(null);
            }}
            onKeyDown={handleGridKeyDown}
          >
            <table
              class="csv-table"
              style={{ width: `${totalTableWidth()}px` }}
            >
              <colgroup>
                <col style={{ width: `${gutterWidth()}px` }} />
                <For each={columnIndices()}>
                  {(colIdx) => (
                    <col style={{ width: `${getColumnWidth(colIdx)}px` }} />
                  )}
                </For>
              </colgroup>

              <thead>
                <tr>
                  <th class="csv-corner-cell" title="Row number" scope="col">
                    #
                  </th>
                  <For each={columnIndices()}>
                    {(colIdx) => {
                      const isSorted = () => sort()?.col === colIdx;
                      const sortDir = () =>
                        isSorted() ? sort()?.direction : null;
                      const isEditingHeader = () => {
                        const ed = editingCell();
                        return (
                          hasHeader() &&
                          ed !== null &&
                          ed.row === 0 &&
                          ed.col === colIdx
                        );
                      };
                      const isSelectedHeader = () => {
                        const sel = selectedCell();
                        return (
                          hasHeader() &&
                          sel !== null &&
                          sel.row === 0 &&
                          sel.col === colIdx
                        );
                      };
                      const label = () => headerLabels()[colIdx] ?? "";
                      const isNumeric = () => numericColumns()[colIdx] ?? false;

                      return (
                        <th
                          scope="col"
                          class={{
                            "csv-th": true,
                            "is-sorted": isSorted(),
                            "is-selected": isSelectedHeader(),
                            "is-editing": isEditingHeader(),
                            "is-numeric": isNumeric(),
                          }}
                          title={label() || getColumnLabel(colIdx)}
                          onClick={() => {
                            if (suppressNextHeaderClick) return;
                            if (isEditingHeader()) return;
                            cycleSort(colIdx);
                          }}
                          onDblClick={(e) => {
                            e.stopPropagation();
                            if (hasHeader()) {
                              startEditing(0, colIdx);
                            }
                          }}
                          onContextMenu={(e) =>
                            openHeaderContextMenu(e, colIdx)
                          }
                        >
                          <Show
                            when={isEditingHeader()}
                            fallback={
                              <div class="csv-th-inner">
                                <span
                                  class={{
                                    "csv-th-label": true,
                                    "is-empty": label().length === 0,
                                  }}
                                >
                                  {label() || getColumnLabel(colIdx)}
                                </span>
                                <Show when={sortDir()}>
                                  {(dir) => (
                                    <span
                                      class="csv-sort-indicator"
                                      aria-hidden="true"
                                    >
                                      {dir() === "asc" ? (
                                        <CsvSortAscIcon size={12} />
                                      ) : (
                                        <CsvSortDescIcon size={12} />
                                      )}
                                    </span>
                                  )}
                                </Show>
                              </div>
                            }
                          >
                            <textarea
                              ref={(el) => {
                                editInputEl = el;
                              }}
                              class="csv-cell-editor"
                              rows={1}
                              value={editDraft()}
                              onInput={(e) =>
                                setEditDraft(e.currentTarget.value)
                              }
                              onKeyDown={handleEditKeyDown}
                              onBlur={commitEdit}
                              onClick={(e) => e.stopPropagation()}
                            />
                          </Show>

                          <div
                            class="csv-col-resizer"
                            title="Drag to resize column (double-click to reset)"
                            onMouseDown={(e) => startColumnResize(e, colIdx)}
                            onClick={(e) => e.stopPropagation()}
                            onDblClick={(e) => {
                              e.stopPropagation();
                              setCustomWidths((prev) => {
                                const next = { ...prev };
                                delete next[colIdx];
                                return next;
                              });
                            }}
                          />
                        </th>
                      );
                    }}
                  </For>
                </tr>
              </thead>

              <tbody>
                <Show when={visibleSlice().topSpacer > 0}>
                  <tr class="csv-spacer-row" aria-hidden="true">
                    <td
                      colspan={columnCount() + 1}
                      style={{ height: `${visibleSlice().topSpacer}px` }}
                    />
                  </tr>
                </Show>

                <Show
                  when={viewRowIndices().length > 0}
                  fallback={
                    <tr class="csv-empty-row">
                      <td colspan={columnCount() + 1}>
                        {filter().trim().length > 0
                          ? `No rows match "${filter().trim()}"`
                          : "No data rows"}
                      </td>
                    </tr>
                  }
                >
                  <For each={visibleSlice().indices}>
                    {(rawRowIdx, sliceIdx) => {
                      const rowData = () => csvDoc().rows[rawRowIdx] ?? [];
                      const displayRowNum = () =>
                        hasHeader() ? rawRowIdx : rawRowIdx + 1;
                      const isAltRow = () =>
                        (visibleSlice().startIndex + sliceIdx()) % 2 === 1;

                      return (
                        <tr
                          class={{ "csv-row": true, "is-alt": isAltRow() }}
                          data-raw-row={rawRowIdx}
                        >
                          <td
                            class="csv-gutter-cell"
                            onContextMenu={(e) =>
                              openCellContextMenu(e, rawRowIdx, null)
                            }
                          >
                            {displayRowNum()}
                          </td>
                          <For each={columnIndices()}>
                            {(colIdx) => {
                              const cellVal = () => rowData()[colIdx] ?? "";
                              const isSelected = () => {
                                const sel = selectedCell();
                                return (
                                  sel !== null &&
                                  sel.row === rawRowIdx &&
                                  sel.col === colIdx
                                );
                              };
                              const isEditing = () => {
                                const ed = editingCell();
                                return (
                                  ed !== null &&
                                  ed.row === rawRowIdx &&
                                  ed.col === colIdx
                                );
                              };
                              const isNumeric = () =>
                                numericColumns()[colIdx] ?? false;

                              return (
                                <td
                                  class={{
                                    "csv-cell": true,
                                    "is-selected": isSelected(),
                                    "is-editing": isEditing(),
                                    "is-numeric": isNumeric(),
                                  }}
                                  title={
                                    !wrapText() && cellVal().length > 0
                                      ? cellVal()
                                      : undefined
                                  }
                                  onClick={() => {
                                    if (isEditing()) return;
                                    setSelectedCell({
                                      row: rawRowIdx,
                                      col: colIdx,
                                    });
                                    scrollEl?.focus();
                                  }}
                                  onDblClick={() =>
                                    startEditing(rawRowIdx, colIdx)
                                  }
                                  onContextMenu={(e) =>
                                    openCellContextMenu(e, rawRowIdx, colIdx)
                                  }
                                >
                                  <Show
                                    when={isEditing()}
                                    fallback={
                                      <div class="csv-cell-text">
                                        {cellVal()}
                                      </div>
                                    }
                                  >
                                    <textarea
                                      ref={(el) => {
                                        editInputEl = el;
                                      }}
                                      class="csv-cell-editor"
                                      rows={
                                        cellVal().includes("\n")
                                          ? Math.min(
                                              6,
                                              cellVal().split("\n").length,
                                            )
                                          : 1
                                      }
                                      value={editDraft()}
                                      onInput={(e) =>
                                        setEditDraft(e.currentTarget.value)
                                      }
                                      onKeyDown={handleEditKeyDown}
                                      onBlur={commitEdit}
                                    />
                                  </Show>
                                </td>
                              );
                            }}
                          </For>
                        </tr>
                      );
                    }}
                  </For>
                </Show>

                <Show when={visibleSlice().bottomSpacer > 0}>
                  <tr class="csv-spacer-row" aria-hidden="true">
                    <td
                      colspan={columnCount() + 1}
                      style={{ height: `${visibleSlice().bottomSpacer}px` }}
                    />
                  </tr>
                </Show>

                <Show when={visibleSlice().truncatedCount > 0}>
                  <tr class="csv-load-more-row">
                    <td colspan={columnCount() + 1}>
                      <button
                        type="button"
                        class="subtle-btn"
                        onClick={() =>
                          setWrappedLimit((lim) => lim + WRAPPED_PAGE_SIZE)
                        }
                      >
                        Show more rows ({visibleSlice().truncatedCount}{" "}
                        remaining)
                      </button>
                    </td>
                  </tr>
                </Show>
              </tbody>
            </table>
          </div>
        </Show>
      </Show>

      <Show when={contextMenu()}>
        {(menu) => (
          <ContextMenu
            x={menu().x}
            y={menu().y}
            items={menu().items}
            onClose={() => setContextMenu(null)}
          />
        )}
      </Show>
    </div>
  );
}
