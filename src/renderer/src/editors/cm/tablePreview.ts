import { redo, undo } from "@codemirror/commands";
import {
  type EditorState,
  type Extension,
  Prec,
  RangeSetBuilder,
  StateEffect,
  StateField,
} from "@codemirror/state";
import { Decoration, EditorView, keymap, WidgetType } from "@codemirror/view";
import {
  embeddedSelectionField,
  sameEmbeddedSelection,
  setEmbeddedSelectionEffect,
  type EmbeddedSelectionRange,
} from "./embeddedSelection";
import {
  findMarkdownComments,
  isRangeInsideComments,
} from "./markdownComments";
import { isAudioPath, isVideoPath } from "../extensions";
import { resolveMarkdownAssetUrl } from "../media";
import {
  bindAssetContainer,
  markAssetElementErrored,
} from "../../store/assetHotReload";
import {
  buildCellEditChange,
  buildDeleteColumnChange,
  buildDeleteRowChange,
  buildInsertColumnChange,
  buildInsertRowChange,
  buildSetColumnAlignChange,
  escapeTableCellText,
  extractMarkdownImages,
  findPipeTables,
  mapCellTextRangeToDocRange,
  type ParsedPipeTable,
  parseMarkdownImageDestination,
  splitTableRowCells,
  type TableAlign,
  unescapeTableCellText,
} from "./tableModel";

export interface TablePreviewOptions {
  docPath: string;
  onNavigate?: (target: string) => void;
  /**
   * Optional additional `StateField`s whose updates should recompute table
   * decorations (e.g. `notistPreview`'s `widgetField` / `decorField`).
   */
  extraDeps?: readonly StateField<unknown>[];
  /**
   * Optional hook returning the enclosing list nesting depth for a table span
   * (used by `NotistEditor` to align with LSP `list-item` spans).
   */
  getListDepth?: (state: EditorState, from: number, to: number) => number;
  /**
   * Optional hook returning pre-evaluated HTML `<table>...</table>` for a
   * table span (used by `NotistEditor` so cells render `#expr`, math, and
   * Notist attributes natively).
   */
  getRenderedTableHtml?: (
    state: EditorState,
    from: number,
    to: number,
  ) => string | null;
}

interface ActiveCellCoord {
  row: number;
  col: number;
}

interface PendingFocusTarget {
  tableFrom: number;
  row: number;
  col: number;
  selectAll?: boolean;
}

interface TableDomState {
  table: ParsedPipeTable;
  renderedCells: string[][] | null;
  docPath: string;
  view: EditorView;
  cardEl: HTMLElement;
  activeCell: ActiveCellCoord | null;
  cellElements: HTMLTableCellElement[][];
  toolbarEl: HTMLElement;
  contextActionsEl: HTMLElement;
  composing: boolean;
  isUpdatingFromInput: boolean;
  disposeAssets: (() => void) | null;
}

interface PendingDeco {
  from: number;
  to: number;
  deco: Decoration;
  isReplace?: boolean;
}

const toggleTableSourceEffect = StateEffect.define<{
  tableFrom: number;
  source: boolean;
}>();

const tableDomStates = new WeakMap<HTMLElement, TableDomState>();
const tableTrayAssetCleanups = new WeakMap<HTMLElement, () => void>();

function rebindTableAssets(dom: HTMLElement, state: TableDomState): void {
  state.disposeAssets?.();
  state.disposeAssets = bindAssetContainer(dom);
}

const CODE_ICON_SVG = `<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="5.5 4.5 2 8 5.5 11.5"/><polyline points="10.5 4.5 14 8 10.5 11.5"/><line x1="9" y1="3" x2="7" y2="13"/></svg>`;

const TABLE_ICON_SVG = `<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="3" width="12" height="10" rx="1.5"/><line x1="2" y1="6.5" x2="14" y2="6.5"/><line x1="6.5" y1="6.5" x2="6.5" y2="13"/><line x1="10.5" y1="6.5" x2="10.5" y2="13"/></svg>`;

/**
 * Extracts per-cell HTML strings from a Notist-rendered `<table>...</table>`
 * fragment using `DOMParser`. Row 0 is the header (`<thead>`), rows 1+ are
 * body rows (`<tbody>`).
 */
export function extractNotistTableCellHtml(
  tableHtml: string | null,
): string[][] | null {
  if (!tableHtml || typeof DOMParser === "undefined") return null;
  try {
    const doc = new DOMParser().parseFromString(tableHtml, "text/html");
    const tableEl = doc.querySelector("table");
    if (!tableEl) return null;
    const rows: string[][] = [];
    const headerRow = tableEl.querySelector("thead tr");
    if (headerRow) {
      rows.push(Array.from(headerRow.children).map((cell) => cell.innerHTML));
    }
    const bodyRows = tableEl.querySelectorAll("tbody tr");
    for (const tr of Array.from(bodyRows)) {
      rows.push(Array.from(tr.children).map((cell) => cell.innerHTML));
    }
    return rows.length > 0 ? rows : null;
  } catch {
    return null;
  }
}

/**
 * Renders safe pure-Markup inline content (bold, italic, strike, code, links,
 * and `![alt](src)` images) into `container` using DOM APIs only (no raw HTML).
 */
export function renderInlineMarkdownInto(
  container: HTMLElement,
  text: string,
  docPath: string,
  onNavigate?: (target: string) => void,
): void {
  container.textContent = "";
  if (!text) return;
  appendInlineNodes(container, text, docPath, onNavigate, 0);
}

function appendInlineNodes(
  parent: Node,
  text: string,
  docPath: string,
  onNavigate: ((target: string) => void) | undefined,
  depth: number,
): void {
  if (depth > 4) {
    parent.appendChild(document.createTextNode(text));
    return;
  }

  let i = 0;
  let buf = "";

  const flush = () => {
    if (buf) {
      parent.appendChild(document.createTextNode(buf));
      buf = "";
    }
  };

  while (i < text.length) {
    // Backslash escape
    if (text[i] === "\\" && i + 1 < text.length) {
      const next = text[i + 1];
      if (/[\\`*_{}[\]()#+\-.!|~]/.test(next)) {
        buf += next;
        i += 2;
        continue;
      }
    }

    // Inline code (`...`)
    if (text[i] === "`") {
      let ticks = 1;
      while (i + ticks < text.length && text[i + ticks] === "`") ticks += 1;
      const close = text.indexOf("`".repeat(ticks), i + ticks);
      if (close >= 0) {
        flush();
        const code = document.createElement("code");
        code.className = "cm-md-inline-code";
        code.textContent = text.slice(i + ticks, close).trim();
        parent.appendChild(code);
        i = close + ticks;
        continue;
      }
    }

    // Image (`![alt](src)`) or Link (`[label](url)`)
    const isImage = text[i] === "!" && text[i + 1] === "[";
    const isLink = text[i] === "[";
    if (isImage || isLink) {
      const bracketStart = isImage ? i + 2 : i + 1;
      let j = bracketStart;
      let bracketDepth = 1;
      while (j < text.length && bracketDepth > 0) {
        if (text[j] === "\\") {
          j += 2;
          continue;
        }
        if (text[j] === "[") bracketDepth += 1;
        else if (text[j] === "]") bracketDepth -= 1;
        j += 1;
      }
      if (bracketDepth === 0 && text[j] === "(") {
        const label = text.slice(bracketStart, j - 1);
        let k = j + 1;
        let parenDepth = 1;
        while (k < text.length && parenDepth > 0) {
          if (text[k] === "\\") {
            k += 2;
            continue;
          }
          if (text[k] === "(") parenDepth += 1;
          else if (text[k] === ")") parenDepth -= 1;
          k += 1;
        }
        if (parenDepth === 0) {
          const dest = parseMarkdownImageDestination(text.slice(j + 1, k - 1));
          if (dest) {
            flush();
            if (isImage) {
              parent.appendChild(
                createMarkdownImageElement(
                  dest.src,
                  label,
                  dest.title,
                  docPath,
                  "cm-md-table-img",
                ),
              );
            } else {
              const a = document.createElement("a");
              a.className = "cm-md-link";
              a.href = dest.src;
              if (dest.title) a.title = dest.title;
              appendInlineNodes(a, label, docPath, onNavigate, depth + 1);
              a.addEventListener("click", (e) => {
                e.preventDefault();
                e.stopPropagation();
                onNavigate?.(dest.src);
              });
              parent.appendChild(a);
            }
            i = k;
            continue;
          }
        }
      }
    }

    // Strong (`**...**` or `__...__`)
    if (
      (text[i] === "*" && text[i + 1] === "*") ||
      (text[i] === "_" && text[i + 1] === "_")
    ) {
      const delim = text.slice(i, i + 2);
      const close = findClosingDelim(text, i + 2, delim);
      if (close > i + 2) {
        flush();
        const strong = document.createElement("strong");
        strong.className = "cm-md-strong";
        appendInlineNodes(
          strong,
          text.slice(i + 2, close),
          docPath,
          onNavigate,
          depth + 1,
        );
        parent.appendChild(strong);
        i = close + 2;
        continue;
      }
    }

    // Strikethrough (`~~...~~`)
    if (text[i] === "~" && text[i + 1] === "~") {
      const close = findClosingDelim(text, i + 2, "~~");
      if (close > i + 2) {
        flush();
        const del = document.createElement("del");
        del.className = "cm-md-strike";
        appendInlineNodes(
          del,
          text.slice(i + 2, close),
          docPath,
          onNavigate,
          depth + 1,
        );
        parent.appendChild(del);
        i = close + 2;
        continue;
      }
    }

    // Emphasis (`*...*` or `_..._`)
    if (text[i] === "*" || text[i] === "_") {
      const delim = text[i];
      const close = findClosingDelim(text, i + 1, delim);
      if (close > i + 1 && text[i + 1] !== " " && text[close - 1] !== " ") {
        flush();
        const em = document.createElement("em");
        em.className = "cm-md-em";
        appendInlineNodes(
          em,
          text.slice(i + 1, close),
          docPath,
          onNavigate,
          depth + 1,
        );
        parent.appendChild(em);
        i = close + 1;
        continue;
      }
    }

    buf += text[i];
    i += 1;
  }

  flush();
}

function findClosingDelim(text: string, from: number, delim: string): number {
  let i = from;
  while (i < text.length) {
    if (text[i] === "\\") {
      i += 2;
      continue;
    }
    if (text[i] === "`") {
      let ticks = 1;
      while (i + ticks < text.length && text[i + ticks] === "`") ticks += 1;
      const close = text.indexOf("`".repeat(ticks), i + ticks);
      if (close >= 0) {
        i = close + ticks;
        continue;
      }
    }
    if (text.startsWith(delim, i)) {
      return i;
    }
    i += 1;
  }
  return -1;
}

function upgradeNotistAudioImages(container: HTMLElement): void {
  const doc = container.ownerDocument ?? document;
  for (const img of Array.from(container.querySelectorAll("img"))) {
    const rawSrc =
      img.getAttribute("data-celestite-asset-src") ??
      img.getAttribute("data-src") ??
      img.getAttribute("src") ??
      "";
    if (!isAudioPath(rawSrc) || !img.parentNode) continue;
    const audio = doc.createElement("audio");
    audio.controls = true;
    audio.setAttribute("controls", "");
    audio.preload = "metadata";
    audio.setAttribute("preload", "metadata");
    const src = img.getAttribute("src") ?? rawSrc;
    if (src) {
      audio.setAttribute("src", src);
      audio.src = src;
    }
    const assetSrc = img.getAttribute("data-celestite-asset-src");
    if (assetSrc) audio.setAttribute("data-celestite-asset-src", assetSrc);
    const dataSrc = img.getAttribute("data-src");
    if (dataSrc) audio.setAttribute("data-src", dataSrc);
    const alt = img.getAttribute("alt");
    if (alt) audio.setAttribute("aria-label", alt);
    const title = img.getAttribute("title");
    if (title) audio.title = title;
    img.parentNode.replaceChild(audio, img);
  }
}

export function createMarkdownImageElement(
  rawSrc: string,
  alt: string,
  title: string | null,
  docPath: string,
  imgClass: string,
): HTMLElement {
  const resolved = resolveMarkdownAssetUrl(docPath, rawSrc);
  const isVideo = isVideoPath(rawSrc);
  const isAudio = !isVideo && isAudioPath(rawSrc);
  const wrap = document.createElement("span");
  wrap.className = isVideo
    ? "cm-md-img-wrap cm-md-video-wrap"
    : isAudio
      ? "cm-md-img-wrap cm-md-audio-wrap"
      : "cm-md-img-wrap";

  if (!resolved) {
    const fallback = document.createElement("span");
    fallback.className = "cm-md-img-fallback";
    const kind = isVideo ? "Video" : isAudio ? "Audio" : "Image";
    fallback.textContent = alt ? `[${kind}: ${alt}]` : `[${kind}: ${rawSrc}]`;
    wrap.appendChild(fallback);
    return wrap;
  }

  if (isVideo) {
    const video = document.createElement("video");
    video.className =
      imgClass === "cm-md-image"
        ? "cm-md-video"
        : imgClass === "cm-md-video"
          ? "cm-md-video"
          : `${imgClass} cm-md-video`;
    video.src = resolved;
    video.controls = true;
    video.preload = "metadata";
    video.playsInline = true;
    video.setAttribute("playsinline", "");
    if (alt) video.setAttribute("aria-label", alt);
    if (title) video.title = title;

    video.addEventListener("error", () => {
      if (video.parentNode !== wrap) return;
      wrap.classList.remove("cm-md-video-wrap");
      const toolbar = wrap.querySelector(".cm-md-media-toolbar");
      toolbar?.remove();
      const fallback = document.createElement("span");
      fallback.className = "cm-md-img-fallback";
      fallback.textContent = alt
        ? `Missing video: ${alt} (${rawSrc})`
        : `Missing video: ${rawSrc}`;
      wrap.replaceChild(fallback, video);

      markAssetElementErrored(video, fallback, (nextUrl) => {
        if (fallback.parentNode !== wrap) return;
        video.setAttribute("src", nextUrl);
        video.src = nextUrl;
        wrap.classList.add("cm-md-video-wrap");
        wrap.replaceChild(video, fallback);
        if (toolbar && !toolbar.parentNode) {
          wrap.appendChild(toolbar);
        }
      });
    });

    wrap.appendChild(video);
    return wrap;
  }

  if (isAudio) {
    const audio = document.createElement("audio");
    audio.className =
      imgClass === "cm-md-image"
        ? "cm-md-audio"
        : imgClass === "cm-md-audio"
          ? "cm-md-audio"
          : `${imgClass} cm-md-audio`;
    audio.src = resolved;
    audio.controls = true;
    audio.preload = "metadata";
    if (alt) audio.setAttribute("aria-label", alt);
    if (title) audio.title = title;

    audio.addEventListener("error", () => {
      if (audio.parentNode !== wrap) return;
      wrap.classList.remove("cm-md-audio-wrap");
      const toolbar = wrap.querySelector(".cm-md-media-toolbar");
      toolbar?.remove();
      const fallback = document.createElement("span");
      fallback.className = "cm-md-img-fallback";
      fallback.textContent = alt
        ? `Missing audio: ${alt} (${rawSrc})`
        : `Missing audio: ${rawSrc}`;
      wrap.replaceChild(fallback, audio);

      markAssetElementErrored(audio, fallback, (nextUrl) => {
        if (fallback.parentNode !== wrap) return;
        audio.setAttribute("src", nextUrl);
        audio.src = nextUrl;
        wrap.classList.add("cm-md-audio-wrap");
        wrap.replaceChild(audio, fallback);
        if (toolbar && !toolbar.parentNode) {
          wrap.appendChild(toolbar);
        }
      });
    });

    wrap.appendChild(audio);
    return wrap;
  }

  const img = document.createElement("img");
  img.className = imgClass;
  img.src = resolved;
  img.alt = alt;
  if (title) img.title = title;
  img.loading = "lazy";
  img.decoding = "async";

  img.addEventListener("error", () => {
    if (!wrap.isConnected || img.parentNode !== wrap) return;
    const fallback = document.createElement("span");
    fallback.className = "cm-md-img-fallback";
    fallback.textContent = alt
      ? `Missing image: ${alt} (${rawSrc})`
      : `Missing image: ${rawSrc}`;
    wrap.replaceChild(fallback, img);

    markAssetElementErrored(img, fallback, (nextUrl) => {
      if (fallback.parentNode !== wrap) return;
      img.setAttribute("src", nextUrl);
      img.src = nextUrl;
      wrap.replaceChild(img, fallback);
    });
  });

  wrap.appendChild(img);
  return wrap;
}

function nextAlignment(cur: TableAlign): TableAlign {
  switch (cur) {
    case "none":
      return "left";
    case "left":
      return "center";
    case "center":
      return "right";
    case "right":
      return "none";
  }
}

function alignLabel(align: TableAlign): string {
  switch (align) {
    case "left":
      return "L";
    case "center":
      return "C";
    case "right":
      return "R";
    default:
      return "Auto";
  }
}

function autoResizeTextarea(ta: HTMLTextAreaElement): void {
  ta.style.height = "auto";
  ta.style.height = `${Math.max(22, ta.scrollHeight)}px`;
}

function isCaretOnFirstLine(ta: HTMLTextAreaElement): boolean {
  const pos = ta.selectionStart ?? 0;
  return !ta.value.slice(0, pos).includes("\n");
}

function isCaretOnLastLine(ta: HTMLTextAreaElement): boolean {
  const pos = ta.selectionEnd ?? ta.value.length;
  return !ta.value.slice(pos).includes("\n");
}

function createToolbarButton(
  label: string,
  title: string,
  onClick: () => void,
  opts?: { html?: string; extraClass?: string },
): HTMLButtonElement {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = opts?.extraClass
    ? `cm-md-table-btn ${opts.extraClass}`
    : "cm-md-table-btn";
  btn.title = title;
  if (opts?.html) {
    btn.innerHTML = opts.html;
  } else {
    btn.textContent = label;
  }
  btn.addEventListener("mousedown", (e) => {
    e.preventDefault();
    e.stopPropagation();
  });
  btn.addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    onClick();
  });
  return btn;
}

class TableSourceHeaderWidget extends WidgetType {
  constructor(
    private readonly tableFrom: number,
    readonly listDepth = 0,
  ) {
    super();
  }

  eq(other: TableSourceHeaderWidget): boolean {
    return (
      this.tableFrom === other.tableFrom && this.listDepth === other.listDepth
    );
  }

  toDOM(view: EditorView): HTMLElement {
    const wrap = document.createElement("div");
    wrap.className = "cm-md-table-source-header-wrap";
    if (this.listDepth > 0) {
      wrap.style.setProperty("--list-depth", String(this.listDepth));
    }

    const bar = document.createElement("div");
    bar.className = "cm-md-table-source-header";

    const title = document.createElement("span");
    title.className = "cm-md-table-source-title";
    title.textContent = "Table · Markdown source";
    bar.appendChild(title);

    const actions = document.createElement("div");
    actions.className = "cm-md-table-source-actions";

    const backBtn = createToolbarButton(
      "Table",
      "Return to interactive table view (Esc)",
      () => {
        view.dispatch({
          effects: toggleTableSourceEffect.of({
            tableFrom: this.tableFrom,
            source: false,
          }),
        });
        view.focus();
      },
      {
        html: `${TABLE_ICON_SVG}<span>Table</span>`,
        extraClass: "cm-md-table-btn-primary",
      },
    );
    actions.appendChild(backBtn);
    bar.appendChild(actions);
    wrap.appendChild(bar);

    return wrap;
  }

  ignoreEvent(): boolean {
    return true;
  }
}

class TableSourcePreviewTrayWidget extends WidgetType {
  constructor(
    private readonly table: ParsedPipeTable,
    private readonly renderedHtml: string | null,
    private readonly docPath: string,
    private readonly onNavigate?: (target: string) => void,
    readonly listDepth = 0,
  ) {
    super();
  }

  eq(other: TableSourcePreviewTrayWidget): boolean {
    return (
      this.renderedHtml === other.renderedHtml &&
      this.docPath === other.docPath &&
      this.listDepth === other.listDepth &&
      tablesStructurallyEqual(this.table, other.table)
    );
  }

  toDOM(): HTMLElement {
    const wrap = document.createElement("div");
    wrap.className = "cm-md-table-source-tray-wrap";
    if (this.listDepth > 0) {
      wrap.style.setProperty("--list-depth", String(this.listDepth));
    }

    const tray = document.createElement("div");
    tray.className = "cm-md-table-source-tray";

    const header = document.createElement("div");
    header.className = "cm-md-table-source-tray-header";
    header.textContent = "Live Preview";
    tray.appendChild(header);

    const body = document.createElement("div");
    body.className = "cm-md-table-source-tray-body";

    const cellsHtml = extractNotistTableCellHtml(this.renderedHtml);
    const tableEl = document.createElement("table");
    tableEl.className = "cm-md-table";

    const thead = document.createElement("thead");
    const headTr = document.createElement("tr");
    for (let c = 0; c < this.table.columnCount; c++) {
      const th = document.createElement("th");
      applyCellAlignment(th, this.table.alignments[c] ?? "none");
      const raw = this.table.rows[0]?.cells[c]?.text ?? "";
      renderCellDisplay(
        th,
        raw,
        cellsHtml?.[0]?.[c] ?? null,
        this.docPath,
        this.onNavigate,
      );
      headTr.appendChild(th);
    }
    thead.appendChild(headTr);
    tableEl.appendChild(thead);

    const tbody = document.createElement("tbody");
    for (let r = 1; r < this.table.rows.length; r++) {
      const tr = document.createElement("tr");
      for (let c = 0; c < this.table.columnCount; c++) {
        const td = document.createElement("td");
        applyCellAlignment(td, this.table.alignments[c] ?? "none");
        const raw = this.table.rows[r]?.cells[c]?.text ?? "";
        renderCellDisplay(
          td,
          raw,
          cellsHtml?.[r]?.[c] ?? null,
          this.docPath,
          this.onNavigate,
        );
        tr.appendChild(td);
      }
      tbody.appendChild(tr);
    }
    tableEl.appendChild(tbody);
    body.appendChild(tableEl);
    tray.appendChild(body);
    wrap.appendChild(tray);
    tableTrayAssetCleanups.set(wrap, bindAssetContainer(body));
    return wrap;
  }

  destroy(dom: HTMLElement): void {
    tableTrayAssetCleanups.get(dom)?.();
    tableTrayAssetCleanups.delete(dom);
  }

  ignoreEvent(): boolean {
    return true;
  }
}

function applyCellAlignment(cell: HTMLElement, align: TableAlign): void {
  if (align === "none") {
    cell.style.textAlign = "";
  } else {
    cell.style.textAlign = align;
  }
}

function renderCellDisplay(
  cellEl: HTMLElement,
  rawText: string,
  notistCellHtml: string | null,
  docPath: string,
  onNavigate?: (target: string) => void,
): void {
  cellEl.textContent = "";
  const content = document.createElement("div");
  content.className = "cm-md-table-cell-view";

  if (notistCellHtml !== null) {
    content.innerHTML = notistCellHtml;
    upgradeNotistAudioImages(content);
    if (onNavigate) {
      content.addEventListener("click", (e) => {
        const link = (
          e.target as HTMLElement | null
        )?.closest<HTMLAnchorElement>("a[data-notist-href]");
        if (link) {
          e.preventDefault();
          e.stopPropagation();
          const target = link.getAttribute("data-notist-href");
          if (target) onNavigate(target);
        }
      });
    }
  } else {
    renderInlineMarkdownInto(content, rawText, docPath, onNavigate);
  }

  if (
    !content.hasChildNodes() ||
    (content.textContent === "" &&
      !content.querySelector("img") &&
      !content.querySelector("video") &&
      !content.querySelector("audio"))
  ) {
    const empty = document.createElement("span");
    empty.className = "cm-md-table-cell-empty";
    empty.textContent = "\u00a0";
    content.appendChild(empty);
  }

  cellEl.appendChild(content);
}

function tablesStructurallyEqual(
  a: ParsedPipeTable,
  b: ParsedPipeTable,
): boolean {
  if (
    a.from !== b.from ||
    a.to !== b.to ||
    a.columnCount !== b.columnCount ||
    a.rows.length !== b.rows.length
  ) {
    return false;
  }
  for (let c = 0; c < a.columnCount; c++) {
    if (a.alignments[c] !== b.alignments[c]) return false;
  }
  for (let r = 0; r < a.rows.length; r++) {
    const rowA = a.rows[r];
    const rowB = b.rows[r];
    if (rowA.cells.length !== rowB.cells.length) return false;
    for (let c = 0; c < rowA.cells.length; c++) {
      if (rowA.cells[c].rawText !== rowB.cells[c].rawText) return false;
    }
  }
  return true;
}

class InteractiveTableWidget extends WidgetType {
  constructor(
    private readonly table: ParsedPipeTable,
    private readonly renderedHtml: string | null,
    private readonly docPath: string,
    private readonly onNavigate: ((target: string) => void) | undefined,
    private readonly pendingFocus: { current: PendingFocusTarget | null },
    readonly listDepth = 0,
  ) {
    super();
  }

  eq(other: InteractiveTableWidget): boolean {
    return (
      this.renderedHtml === other.renderedHtml &&
      this.docPath === other.docPath &&
      this.listDepth === other.listDepth &&
      tablesStructurallyEqual(this.table, other.table)
    );
  }

  toDOM(view: EditorView): HTMLElement {
    // Outer wrapper uses padding instead of vertical margin so CM6's
    // `getBoundingClientRect().height` height map includes vertical spacing.
    const wrap = document.createElement("div");
    wrap.className = "cm-md-table-block";
    if (this.listDepth > 0) {
      wrap.style.setProperty("--list-depth", String(this.listDepth));
    }

    const root = document.createElement("div");
    root.className = "cm-md-table-card";
    root.dataset.tableFrom = String(this.table.from);
    wrap.appendChild(root);

    const toolbar = document.createElement("div");
    toolbar.className = "cm-md-table-toolbar";

    const contextActions = document.createElement("div");
    contextActions.className = "cm-md-table-toolbar-group";

    const baseActions = document.createElement("div");
    baseActions.className = "cm-md-table-toolbar-group";

    toolbar.appendChild(contextActions);
    toolbar.appendChild(baseActions);
    root.appendChild(toolbar);

    const scroller = document.createElement("div");
    scroller.className = "cm-md-table-scroll";

    const tableEl = document.createElement("table");
    tableEl.className = "cm-md-table";
    scroller.appendChild(tableEl);
    root.appendChild(scroller);

    const state: TableDomState = {
      table: this.table,
      renderedCells: extractNotistTableCellHtml(this.renderedHtml),
      docPath: this.docPath,
      view,
      cardEl: root,
      activeCell: null,
      cellElements: [],
      toolbarEl: toolbar,
      contextActionsEl: contextActions,
      composing: false,
      isUpdatingFromInput: false,
      disposeAssets: null,
    };
    tableDomStates.set(wrap, state);

    baseActions.appendChild(
      createToolbarButton("+ Row", "Append row at bottom", () => {
        const t = state.table;
        const change = buildInsertRowChange(t, t.rows.length - 1);
        this.pendingFocus.current = {
          tableFrom: t.from,
          row: t.rows.length,
          col: state.activeCell?.col ?? 0,
        };
        state.view.dispatch({ changes: change });
      }),
    );

    baseActions.appendChild(
      createToolbarButton("+ Col", "Append column at right", () => {
        const t = state.table;
        const change = buildInsertColumnChange(t, t.columnCount - 1);
        this.pendingFocus.current = {
          tableFrom: t.from,
          row: state.activeCell?.row ?? 0,
          col: t.columnCount,
        };
        state.view.dispatch({ changes: change });
      }),
    );

    baseActions.appendChild(
      createToolbarButton(
        "Source",
        "Edit raw Markdown table source",
        () => {
          const t = state.table;
          state.activeCell = null;
          root.classList.remove("is-editing");
          state.view.dispatch({
            selection: { anchor: t.from },
            effects: toggleTableSourceEffect.of({
              tableFrom: t.from,
              source: true,
            }),
          });
          state.view.focus();
        },
        { html: CODE_ICON_SVG, extraClass: "cm-md-table-btn-icon" },
      ),
    );

    this.populateTableStructure(root, tableEl, state);
    this.consumePendingFocus(root, state);
    rebindTableAssets(wrap, state);

    return wrap;
  }

  destroy(dom: HTMLElement): void {
    const state = tableDomStates.get(dom);
    if (state) {
      state.disposeAssets?.();
      state.disposeAssets = null;
    }
  }

  updateDOM(dom: HTMLElement, view: EditorView): boolean {
    const state = tableDomStates.get(dom);
    if (!state) return false;

    const prevTable = state.table;
    const nextTable = this.table;
    const nextRenderedCells = extractNotistTableCellHtml(this.renderedHtml);
    const card = state.cardEl;

    state.view = view;
    state.table = nextTable;
    state.renderedCells = nextRenderedCells;
    state.docPath = this.docPath;
    card.dataset.tableFrom = String(nextTable.from);
    if (this.listDepth > 0) {
      dom.style.setProperty("--list-depth", String(this.listDepth));
    } else {
      dom.style.removeProperty("--list-depth");
    }

    const sameShape =
      prevTable.rows.length === nextTable.rows.length &&
      prevTable.columnCount === nextTable.columnCount;

    if (!sameShape) {
      const tableEl = card.querySelector("table.cm-md-table");
      if (!tableEl) return false;
      state.activeCell = null;
      card.classList.remove("is-editing");
      this.populateTableStructure(card, tableEl as HTMLTableElement, state);
      this.consumePendingFocus(card, state);
      rebindTableAssets(dom, state);
      return true;
    }

    // Same dimensions: update every non-active cell in-place so the active
    // textarea (selection & IME composition) is never disturbed!
    for (let r = 0; r < nextTable.rows.length; r++) {
      for (let c = 0; c < nextTable.columnCount; c++) {
        const cellEl = state.cellElements[r]?.[c];
        if (!cellEl) continue;
        applyCellAlignment(cellEl, nextTable.alignments[c] ?? "none");

        const isActive =
          state.activeCell !== null &&
          state.activeCell.row === r &&
          state.activeCell.col === c;
        if (isActive) {
          // If change came from outside (e.g. Undo / remote edit), sync textarea
          const ta = cellEl.querySelector<HTMLTextAreaElement>(
            "textarea.cm-md-table-cell-input",
          );
          const expected = nextTable.rows[r]?.cells[c]?.text ?? "";
          if (ta && !state.composing && !state.isUpdatingFromInput) {
            if (ta.value !== expected) {
              ta.value = expected;
              autoResizeTextarea(ta);
              this.refreshCellMediaPreview(cellEl, expected, state.docPath);
            }
          }
          continue;
        }

        const raw = nextTable.rows[r]?.cells[c]?.text ?? "";
        renderCellDisplay(
          cellEl,
          raw,
          nextRenderedCells?.[r]?.[c] ?? null,
          this.docPath,
          this.onNavigate,
        );
      }
    }

    this.refreshContextToolbar(card, state);
    this.consumePendingFocus(card, state);
    rebindTableAssets(dom, state);
    return true;
  }

  private populateTableStructure(
    root: HTMLElement,
    tableEl: HTMLTableElement,
    state: TableDomState,
  ): void {
    tableEl.textContent = "";
    state.cellElements = [];

    const thead = document.createElement("thead");
    const tbody = document.createElement("tbody");

    for (let r = 0; r < state.table.rows.length; r++) {
      const isHeader = r === 0;
      const tr = document.createElement("tr");
      const rowEls: HTMLTableCellElement[] = [];

      for (let c = 0; c < state.table.columnCount; c++) {
        const cellEl = document.createElement(isHeader ? "th" : "td");
        cellEl.className = isHeader
          ? "cm-md-table-cell cm-md-table-th"
          : "cm-md-table-cell cm-md-table-td";
        cellEl.dataset.row = String(r);
        cellEl.dataset.col = String(c);
        applyCellAlignment(cellEl, state.table.alignments[c] ?? "none");

        const raw = state.table.rows[r]?.cells[c]?.text ?? "";
        renderCellDisplay(
          cellEl,
          raw,
          state.renderedCells?.[r]?.[c] ?? null,
          state.docPath,
          this.onNavigate,
        );

        cellEl.addEventListener("mousedown", (e) => {
          const target = e.target as HTMLElement | null;
          if (
            target?.closest(
              "a[href], a[data-notist-href], textarea, video, audio",
            )
          ) {
            return;
          }
          e.preventDefault();
          e.stopPropagation();
          this.activateCell(root, state, r, c);
        });

        tr.appendChild(cellEl);
        rowEls.push(cellEl);
      }

      if (isHeader) thead.appendChild(tr);
      else tbody.appendChild(tr);
      state.cellElements.push(rowEls);
    }

    tableEl.appendChild(thead);
    tableEl.appendChild(tbody);
    this.refreshContextToolbar(root, state);
  }

  private consumePendingFocus(root: HTMLElement, state: TableDomState): void {
    const pending = this.pendingFocus.current;
    if (!pending || pending.tableFrom !== state.table.from) return;
    this.pendingFocus.current = null;
    const row = Math.max(0, Math.min(pending.row, state.table.rows.length - 1));
    const col = Math.max(0, Math.min(pending.col, state.table.columnCount - 1));
    queueMicrotask(() => {
      if (!root.isConnected) return;
      this.activateCell(root, state, row, col, pending.selectAll);
    });
  }

  private refreshContextToolbar(root: HTMLElement, state: TableDomState): void {
    const ctx = state.contextActionsEl;
    ctx.textContent = "";
    const active = state.activeCell;
    if (!active) return;

    const { row, col } = active;
    const curAlign = state.table.alignments[col] ?? "none";

    ctx.appendChild(
      createToolbarButton(
        `Align: ${alignLabel(curAlign)}`,
        "Cycle column alignment (Auto / Left / Center / Right)",
        () => {
          const t = state.table;
          const change = buildSetColumnAlignChange(
            t,
            col,
            nextAlignment(t.alignments[col] ?? "none"),
          );
          if (change) {
            state.view.dispatch({ changes: change });
          }
        },
      ),
    );

    if (row >= 1) {
      ctx.appendChild(
        createToolbarButton("− Row", "Delete current row", () => {
          const t = state.table;
          const change = buildDeleteRowChange(state.view.state.doc, t, row);
          if (!change) return;
          this.pendingFocus.current = {
            tableFrom: t.from,
            row: Math.max(0, row - 1),
            col,
          };
          state.view.dispatch({ changes: change });
        }),
      );
    }

    if (state.table.columnCount > 1) {
      ctx.appendChild(
        createToolbarButton("− Col", "Delete current column", () => {
          const t = state.table;
          const change = buildDeleteColumnChange(t, col);
          if (!change) return;
          this.pendingFocus.current = {
            tableFrom: t.from,
            row,
            col: Math.max(0, col - 1),
          };
          state.view.dispatch({ changes: change });
        }),
      );
    }

    // Keep root ref used for future focus-class styling
    root.classList.add("is-editing");
  }

  private refreshCellMediaPreview(
    cellEl: HTMLElement,
    text: string,
    docPath: string,
  ): void {
    const existing = cellEl.querySelector(".cm-md-table-cell-media");
    const imgs = extractMarkdownImages(text);
    if (imgs.length === 0) {
      existing?.remove();
      return;
    }

    const strip =
      (existing as HTMLElement | null) ?? document.createElement("div");
    strip.className = "cm-md-table-cell-media";
    strip.textContent = "";
    for (const img of imgs) {
      strip.appendChild(
        createMarkdownImageElement(
          img.src,
          img.alt,
          img.title,
          docPath,
          "cm-md-table-img-preview",
        ),
      );
    }
    if (!existing) {
      cellEl.prepend(strip);
    }
  }

  private deactivateCell(
    root: HTMLElement,
    state: TableDomState,
    commit: boolean,
  ): void {
    const prev = state.activeCell;
    if (!prev) return;

    const cellEl = state.cellElements[prev.row]?.[prev.col];
    if (cellEl) {
      const ta = cellEl.querySelector<HTMLTextAreaElement>(
        "textarea.cm-md-table-cell-input",
      );
      if (commit && ta) {
        this.commitCellValue(state, prev.row, prev.col, ta.value, ta);
      }
      cellEl.classList.remove("is-active");
      const latestRaw = state.table.rows[prev.row]?.cells[prev.col]?.text ?? "";
      renderCellDisplay(
        cellEl,
        latestRaw,
        state.renderedCells?.[prev.row]?.[prev.col] ?? null,
        state.docPath,
        this.onNavigate,
      );
      if (root.parentElement) {
        rebindTableAssets(root.parentElement, state);
      }
    }

    state.activeCell = null;
    root.classList.remove("is-editing");
    this.refreshContextToolbar(root, state);
  }

  private computeCellEmbeddedSelection(
    table: ParsedPipeTable,
    row: number,
    col: number,
    ta: HTMLTextAreaElement,
    postChange?: { from: number; to: number; insert: string },
  ): EmbeddedSelectionRange | null {
    const selStart = ta.selectionStart ?? 0;
    const selEnd = ta.selectionEnd ?? selStart;
    const direction = ta.selectionDirection;
    const lo = Math.min(selStart, selEnd);
    const hi = Math.max(selStart, selEnd);

    const rowObj = table.rows[row];
    if (!rowObj) return null;

    let targetCell = rowObj.cells[col];
    if (postChange) {
      if (
        targetCell &&
        postChange.from === targetCell.rawFrom &&
        postChange.to === targetCell.rawTo
      ) {
        const escaped = escapeTableCellText(ta.value);
        const contentFrom = escaped
          ? targetCell.rawFrom + 1
          : targetCell.rawFrom;
        targetCell = {
          rawFrom: targetCell.rawFrom,
          rawTo: targetCell.rawFrom + postChange.insert.length,
          contentFrom,
          contentTo: contentFrom + escaped.length,
          rawText: escaped,
          text: unescapeTableCellText(escaped),
        };
      } else {
        const split = splitTableRowCells(
          postChange.insert,
          postChange.from,
          Number.MAX_SAFE_INTEGER,
        );
        if (split?.cells[col]) {
          targetCell = split.cells[col];
        }
      }
    }

    if (!targetCell) {
      const pos = postChange
        ? postChange.from + postChange.insert.length
        : rowObj.to;
      return { from: pos, to: pos, anchor: pos, head: pos };
    }

    const mapped = mapCellTextRangeToDocRange(targetCell, selStart, selEnd, {
      cellValue: ta.value,
      direction,
    });
    const selectedText =
      mapped.from < mapped.to ? ta.value.slice(lo, hi) : undefined;
    return {
      ...mapped,
      ...(selectedText !== undefined && selectedText.length > 0
        ? { text: selectedText }
        : {}),
    };
  }

  private publishCellSelection(
    state: TableDomState,
    row: number,
    col: number,
    ta: HTMLTextAreaElement,
  ): void {
    const next = this.computeCellEmbeddedSelection(state.table, row, col, ta);
    const current = state.view.state.field(embeddedSelectionField, false);
    if (sameEmbeddedSelection(current, next)) return;
    state.view.dispatch({
      effects: setEmbeddedSelectionEffect.of(next),
    });
  }

  private commitCellValue(
    state: TableDomState,
    row: number,
    col: number,
    value: string,
    ta?: HTMLTextAreaElement,
  ): void {
    const change = buildCellEditChange(state.table, row, col, value);
    if (!change) {
      if (ta) {
        this.publishCellSelection(state, row, col, ta);
      }
      return;
    }
    const embeddedSel = ta
      ? this.computeCellEmbeddedSelection(state.table, row, col, ta, change)
      : null;
    state.isUpdatingFromInput = true;
    try {
      state.view.dispatch({
        changes: change,
        ...(embeddedSel
          ? { effects: setEmbeddedSelectionEffect.of(embeddedSel) }
          : {}),
      });
    } finally {
      state.isUpdatingFromInput = false;
    }
  }

  private activateCell(
    root: HTMLElement,
    state: TableDomState,
    row: number,
    col: number,
    selectAll = false,
  ): void {
    if (
      state.activeCell &&
      state.activeCell.row === row &&
      state.activeCell.col === col
    ) {
      const existingTa = state.cellElements[row]?.[
        col
      ]?.querySelector<HTMLTextAreaElement>("textarea.cm-md-table-cell-input");
      existingTa?.focus();
      return;
    }

    this.deactivateCell(root, state, true);

    const cellEl = state.cellElements[row]?.[col];
    if (!cellEl) return;

    state.activeCell = { row, col };
    root.classList.add("is-editing");
    cellEl.classList.add("is-active");
    cellEl.textContent = "";

    const rawText = state.table.rows[row]?.cells[col]?.text ?? "";

    const ta = document.createElement("textarea");
    ta.className = "cm-md-table-cell-input";
    ta.rows = 1;
    ta.spellcheck = false;
    ta.value = rawText;

    cellEl.appendChild(ta);
    this.refreshCellMediaPreview(cellEl, rawText, state.docPath);
    this.refreshContextToolbar(root, state);

    const syncNow = () => {
      autoResizeTextarea(ta);
      this.refreshCellMediaPreview(cellEl, ta.value, state.docPath);
      this.commitCellValue(state, row, col, ta.value, ta);
    };

    const syncSelectionOnly = () => {
      if (state.composing) return;
      this.publishCellSelection(state, row, col, ta);
    };

    ta.addEventListener("compositionstart", () => {
      state.composing = true;
    });
    ta.addEventListener("compositionend", () => {
      state.composing = false;
      syncNow();
    });
    ta.addEventListener("input", () => {
      autoResizeTextarea(ta);
      if (!state.composing) {
        syncNow();
      }
    });
    ta.addEventListener("focus", syncSelectionOnly);
    ta.addEventListener("select", syncSelectionOnly);
    ta.addEventListener("keyup", syncSelectionOnly);
    ta.addEventListener("mouseup", syncSelectionOnly);

    ta.addEventListener("keydown", (e) => {
      if (state.composing || e.isComposing) return;

      const mod = e.metaKey || e.ctrlKey;
      if (mod && !e.altKey && e.key.toLowerCase() === "z") {
        e.preventDefault();
        e.stopPropagation();
        if (e.shiftKey) redo(state.view);
        else undo(state.view);
        return;
      }

      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        this.deactivateCell(root, state, true);
        const exitPos = Math.min(state.table.to, state.view.state.doc.length);
        state.view.dispatch({ selection: { anchor: exitPos } });
        state.view.focus();
        return;
      }

      if (e.key === "Tab") {
        e.preventDefault();
        e.stopPropagation();
        syncNow();
        const cols = state.table.columnCount;
        const rows = state.table.rows.length;
        if (!e.shiftKey) {
          if (col + 1 < cols) {
            this.activateCell(root, state, row, col + 1, true);
          } else if (row + 1 < rows) {
            this.activateCell(root, state, row + 1, 0, true);
          } else {
            // Last cell -> append a new row and jump to its first cell
            const t = state.table;
            const change = buildInsertRowChange(t, rows - 1);
            this.pendingFocus.current = {
              tableFrom: t.from,
              row: rows,
              col: 0,
            };
            state.view.dispatch({ changes: change });
          }
        } else {
          if (col > 0) {
            this.activateCell(root, state, row, col - 1, true);
          } else if (row > 0) {
            this.activateCell(root, state, row - 1, cols - 1, true);
          } else {
            this.exitTableToEditor(root, state, "before");
          }
        }
        return;
      }

      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        e.stopPropagation();
        syncNow();
        if (row + 1 < state.table.rows.length) {
          this.activateCell(root, state, row + 1, col);
        } else {
          const t = state.table;
          const change = buildInsertRowChange(t, state.table.rows.length - 1);
          this.pendingFocus.current = {
            tableFrom: t.from,
            row: state.table.rows.length,
            col,
          };
          state.view.dispatch({ changes: change });
        }
        return;
      }

      if (e.key === "ArrowUp" && isCaretOnFirstLine(ta)) {
        e.preventDefault();
        e.stopPropagation();
        syncNow();
        if (row > 0) {
          this.activateCell(root, state, row - 1, col);
        } else {
          this.exitTableToEditor(root, state, "before");
        }
        return;
      }

      if (e.key === "ArrowDown" && isCaretOnLastLine(ta)) {
        e.preventDefault();
        e.stopPropagation();
        syncNow();
        if (row + 1 < state.table.rows.length) {
          this.activateCell(root, state, row + 1, col);
        } else {
          this.exitTableToEditor(root, state, "after");
        }
      }
    });

    ta.addEventListener("blur", () => {
      // Delay slightly so toolbar button clicks don't prematurely tear down
      queueMicrotask(() => {
        if (
          state.activeCell &&
          state.activeCell.row === row &&
          state.activeCell.col === col &&
          document.activeElement !== ta
        ) {
          this.deactivateCell(root, state, true);
        }
      });
    });

    ta.focus();
    autoResizeTextarea(ta);
    if (selectAll) {
      ta.select();
    } else {
      ta.setSelectionRange(ta.value.length, ta.value.length);
    }
    this.publishCellSelection(state, row, col, ta);
  }

  private exitTableToEditor(
    root: HTMLElement,
    state: TableDomState,
    direction: "before" | "after",
  ): void {
    const t = state.table;
    this.deactivateCell(root, state, true);
    const doc = state.view.state.doc;
    if (direction === "before") {
      if (t.startLine > 1) {
        const prevLine = doc.line(t.startLine - 1);
        state.view.dispatch({
          selection: { anchor: prevLine.to },
          scrollIntoView: true,
        });
      } else {
        state.view.dispatch({
          changes: { from: 0, to: 0, insert: "\n" },
          selection: { anchor: 0 },
          scrollIntoView: true,
        });
      }
    } else {
      if (t.endLine < doc.lines) {
        const nextLine = doc.line(t.endLine + 1);
        state.view.dispatch({
          selection: { anchor: nextLine.from },
          scrollIntoView: true,
        });
      } else {
        const endPos = doc.length;
        state.view.dispatch({
          changes: { from: endPos, to: endPos, insert: "\n" },
          selection: { anchor: endPos + 1 },
          scrollIntoView: true,
        });
      }
    }
    state.view.focus();
  }

  ignoreEvent(): boolean {
    return true;
  }
}

function isSelectionInsideSpan(
  state: EditorState,
  from: number,
  to: number,
): boolean {
  for (const range of state.selection.ranges) {
    if (range.from <= to && range.to >= from) {
      return true;
    }
  }
  return false;
}

const tablePreviewTheme = EditorView.theme({
  ".cm-md-table-block": {
    margin: "0",
    padding: "6px 0 6px calc(var(--list-depth, 0) * var(--list-step, 1.5em))",
    width: "100%",
    boxSizing: "border-box",
  },
  ".cm-md-table-card": {
    position: "relative",
    width: "100%",
    boxSizing: "border-box",
    margin: "0",
    borderRadius: "8px",
    border: "1px solid var(--border-subtle)",
    backgroundColor: "var(--bg-canvas)",
    whiteSpace: "normal",
    wordBreak: "normal",
    overflowWrap: "normal",
    transition: "border-color 120ms ease",
  },
  ".cm-md-table-card:hover, .cm-md-table-card.is-editing": {
    borderColor: "var(--border)",
  },
  ".cm-md-table-toolbar": {
    position: "absolute",
    top: "-13px",
    right: "10px",
    zIndex: "5",
    display: "flex",
    alignItems: "center",
    gap: "4px",
    padding: "2px 4px",
    borderRadius: "6px",
    border: "1px solid var(--border)",
    backgroundColor: "var(--bg-elevated, var(--bg-canvas))",
    boxShadow: "0 2px 8px rgba(0, 0, 0, 0.06)",
    opacity: "0",
    pointerEvents: "none",
    transition: "opacity 120ms ease",
  },
  ".cm-md-table-card:hover .cm-md-table-toolbar, .cm-md-table-card.is-editing .cm-md-table-toolbar":
    {
      opacity: "1",
      pointerEvents: "auto",
    },
  ".cm-md-table-toolbar-group": {
    display: "flex",
    alignItems: "center",
    gap: "2px",
  },
  ".cm-md-table-btn": {
    display: "inline-flex",
    alignItems: "center",
    gap: "4px",
    padding: "2px 6px",
    borderRadius: "4px",
    border: "1px solid transparent",
    backgroundColor: "transparent",
    color: "var(--text-secondary)",
    fontFamily: "var(--font-ui)",
    fontSize: "11px",
    lineHeight: "1.4",
    cursor: "pointer",
    whiteSpace: "nowrap",
  },
  ".cm-md-table-btn:hover": {
    backgroundColor: "var(--bg-hover)",
    color: "var(--text-primary)",
  },
  ".cm-md-table-btn-icon": {
    padding: "3px 5px",
  },
  ".cm-md-table-btn-primary": {
    borderColor: "var(--border)",
    backgroundColor: "var(--bg-canvas)",
    color: "var(--text-primary)",
  },
  ".cm-md-table-scroll": {
    overflowX: "auto",
    borderRadius: "7px",
  },
  ".cm-md-table": {
    width: "100%",
    borderCollapse: "collapse",
    fontSize: "14px",
    lineHeight: "1.55",
  },
  ".cm-md-table th, .cm-md-table td": {
    borderBottom: "1px solid var(--border-subtle)",
    borderRight: "1px solid var(--border-subtle)",
    padding: "8px 11px",
    verticalAlign: "top",
    minWidth: "72px",
    boxSizing: "border-box",
  },
  ".cm-md-table th:last-child, .cm-md-table td:last-child": {
    borderRight: "none",
  },
  ".cm-md-table tbody tr:last-child td": {
    borderBottom: "none",
  },
  ".cm-md-table th": {
    backgroundColor: "var(--bg-chrome)",
    fontWeight: "600",
    color: "var(--text-primary)",
    textAlign: "left",
  },
  ".cm-md-table-cell": {
    cursor: "text",
    transition: "background-color 100ms ease",
  },
  ".cm-md-table-cell:hover:not(.is-active)": {
    backgroundColor: "var(--bg-hover)",
  },
  ".cm-md-table-cell.is-active": {
    backgroundColor: "var(--bg-canvas)",
    boxShadow: "inset 0 0 0 1.5px var(--border-strong)",
    padding: "6px 9px",
  },
  ".cm-md-table-cell-view": {
    minHeight: "1.4em",
    wordBreak: "break-word",
  },
  ".cm-md-table-cell-view img, .cm-md-table-img": {
    display: "block",
    maxWidth: "100%",
    height: "auto",
    borderRadius: "5px",
    margin: "2px 0",
  },
  ".cm-md-table-cell-view video, .cm-md-table-img.cm-md-video": {
    display: "block",
    maxWidth: "100%",
    maxHeight: "240px",
    height: "auto",
    boxSizing: "border-box",
    borderRadius: "5px",
    margin: "2px 0",
    backgroundColor: "var(--bg-chrome)",
    cursor: "default",
  },
  ".cm-md-table-cell-view audio, .cm-md-table-img.cm-md-audio": {
    display: "block",
    width: "min(100%, 300px)",
    maxWidth: "100%",
    boxSizing: "border-box",
    margin: "2px 0",
    cursor: "default",
  },
  ".cm-md-table-img-preview.cm-md-audio": {
    width: "min(100%, 300px)",
    maxWidth: "100%",
  },
  ".cm-md-table-cell-empty": {
    opacity: "0",
    userSelect: "none",
  },
  ".cm-md-table-cell-media": {
    display: "flex",
    flexWrap: "wrap",
    gap: "6px",
    marginBottom: "6px",
  },
  ".cm-md-table-img-preview": {
    display: "block",
    maxWidth: "100%",
    maxHeight: "140px",
    height: "auto",
    borderRadius: "4px",
    border: "1px solid var(--border-subtle)",
  },
  ".cm-md-table-cell-input": {
    display: "block",
    width: "100%",
    minWidth: "60px",
    margin: "0",
    padding: "0",
    border: "none",
    outline: "none",
    resize: "none",
    overflow: "hidden",
    backgroundColor: "transparent",
    color: "var(--text-primary)",
    fontFamily: "var(--font-mono)",
    fontSize: "12.5px",
    lineHeight: "1.55",
  },
  ".cm-md-img-wrap": {
    display: "inline-block",
    maxWidth: "100%",
    verticalAlign: "middle",
  },
  ".cm-md-img-fallback": {
    display: "inline-block",
    padding: "2px 7px",
    borderRadius: "4px",
    border: "1px dashed var(--border-strong)",
    backgroundColor: "var(--bg-chrome)",
    color: "var(--text-muted)",
    fontFamily: "var(--font-mono)",
    fontSize: "12px",
  },
  /* Source mode card for tables (normal document-flow wrapped lines) */
  ".cm-md-table-source-header-wrap": {
    margin: "0",
    padding: "8px 0 0 calc(var(--list-depth, 0) * var(--list-step, 1.5em))",
  },
  ".cm-md-table-source-header": {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: "8px",
    margin: "0",
    padding: "5px 12px",
    borderRadius: "8px 8px 0 0",
    border: "1px solid var(--border)",
    borderBottom: "1px solid var(--border-subtle)",
    backgroundColor: "var(--bg-chrome)",
    fontFamily: "var(--font-ui)",
    fontSize: "11px",
    color: "var(--text-muted)",
  },
  ".cm-md-table-source-title": {
    fontWeight: "500",
    letterSpacing: "0.01em",
  },
  ".cm-md-table-source-actions": {
    display: "flex",
    alignItems: "center",
    gap: "4px",
  },
  ".cm-md-table-source": {
    backgroundColor: "var(--bg-code-surface, var(--bg-chrome))",
    fontFamily: "var(--font-mono)",
    fontSize: "var(--code-font-size, 13px)",
    lineHeight: "1.6",
    color: "var(--text-primary)",
    borderLeft: "1px solid var(--border)",
    borderRight: "1px solid var(--border)",
    marginLeft: "calc(var(--list-depth, 0) * var(--list-step, 1.5em))",
    paddingLeft: "14px !important",
    paddingRight: "14px !important",
  },
  ".cm-md-table-source-start": {
    paddingTop: "8px !important",
  },
  ".cm-md-table-source-end": {
    paddingBottom: "8px !important",
  },
  ".cm-md-table-source-tray-wrap": {
    margin: "0",
    padding: "0 0 10px calc(var(--list-depth, 0) * var(--list-step, 1.5em))",
  },
  ".cm-md-table-source-tray": {
    margin: "0",
    borderRadius: "0 0 8px 8px",
    border: "1px solid var(--border)",
    borderTop: "1px solid var(--border-subtle)",
    backgroundColor: "var(--bg-canvas)",
    overflow: "hidden",
    whiteSpace: "normal",
    wordBreak: "normal",
    overflowWrap: "normal",
  },
  ".cm-md-table-source-tray-header": {
    fontSize: "11px",
    fontFamily: "var(--font-ui)",
    fontWeight: "500",
    color: "var(--text-muted)",
    backgroundColor: "var(--bg-chrome)",
    padding: "4px 12px",
    borderBottom: "1px solid var(--border-subtle)",
  },
  ".cm-md-table-source-tray-body": {
    padding: "10px 12px",
    overflowX: "auto",
  },
});

export function createTablePreviewExtension(
  options: TablePreviewOptions,
): Extension {
  const pendingFocus: { current: PendingFocusTarget | null } = {
    current: null,
  };

  const scanTables = (doc: EditorState["doc"]): ParsedPipeTable[] => {
    const tables = findPipeTables(doc);
    if (tables.length === 0) return tables;
    const comments = findMarkdownComments(doc);
    if (comments.length === 0) return tables;
    return tables.filter((t) => !isRangeInsideComments(comments, t.from, t.to));
  };

  const tablesField = StateField.define<ParsedPipeTable[]>({
    create(state) {
      return scanTables(state.doc);
    },
    update(prev, tr) {
      if (!tr.docChanged) return prev;
      return scanTables(tr.state.doc);
    },
  });

  const sourceTablesField = StateField.define<number[]>({
    create: () => [],
    update(prev, tr) {
      let next = prev;
      if (tr.docChanged && next.length > 0) {
        next = next.map((pos) => tr.changes.mapPos(pos, 1));
      }

      let explicitToggle = false;
      for (const effect of tr.effects) {
        if (effect.is(toggleTableSourceEffect)) {
          explicitToggle = true;
          const { tableFrom, source } = effect.value;
          const filtered = next.filter((p) => p !== tableFrom);
          next = source ? [...filtered, tableFrom] : filtered;
        }
      }

      if (next.length === 0) return next;

      const tables = tr.state.field(tablesField);
      const validSet = new Set(tables.map((t) => t.from));
      let pruned = next.filter((pos) => validSet.has(pos));

      // Auto-return to interactive table control when cursor leaves source block
      if (!explicitToggle && tr.selection && pruned.length > 0) {
        pruned = pruned.filter((pos) => {
          const tbl = tables.find((t) => t.from === pos);
          return tbl
            ? isSelectionInsideSpan(tr.state, tbl.from, tbl.to)
            : false;
        });
      }

      if (
        pruned.length === prev.length &&
        pruned.every((v, idx) => v === prev[idx])
      ) {
        return prev;
      }
      return pruned;
    },
  });

  const deps: (StateField<unknown> | "doc" | "selection")[] = [
    tablesField,
    sourceTablesField,
    ...(options.extraDeps ?? []),
  ];

  const decorationsProvider = EditorView.decorations.compute(deps, (state) => {
    const tables = state.field(tablesField);
    if (tables.length === 0) return Decoration.none;

    const sourceSet = new Set(state.field(sourceTablesField));
    const doc = state.doc;
    const pending: PendingDeco[] = [];

    for (const table of tables) {
      const renderedHtml =
        options.getRenderedTableHtml?.(state, table.from, table.to) ?? null;
      const listDepth =
        options.getListDepth?.(state, table.from, table.to) ?? table.listDepth;

      if (sourceSet.has(table.from)) {
        pending.push({
          from: table.from,
          to: table.from,
          deco: Decoration.widget({
            widget: new TableSourceHeaderWidget(table.from, listDepth),
            block: true,
            side: -1,
          }),
        });

        const depthAttr =
          listDepth > 0 ? { style: `--list-depth: ${listDepth}` } : undefined;
        for (let ln = table.startLine; ln <= table.endLine; ln++) {
          const lineObj = doc.line(ln);
          const cls = ["cm-md-table-source"];
          if (ln === table.startLine) cls.push("cm-md-table-source-start");
          if (ln === table.endLine) cls.push("cm-md-table-source-end");
          pending.push({
            from: lineObj.from,
            to: lineObj.from,
            deco: Decoration.line({
              class: cls.join(" "),
              attributes: depthAttr,
            }),
          });
        }

        pending.push({
          from: table.to,
          to: table.to,
          deco: Decoration.widget({
            widget: new TableSourcePreviewTrayWidget(
              table,
              renderedHtml,
              options.docPath,
              options.onNavigate,
              listDepth,
            ),
            block: true,
            side: 1,
          }),
        });
      } else {
        pending.push({
          from: table.from,
          to: table.to,
          isReplace: true,
          deco: Decoration.replace({
            widget: new InteractiveTableWidget(
              table,
              renderedHtml,
              options.docPath,
              options.onNavigate,
              pendingFocus,
              listDepth,
            ),
            block: true,
          }),
        });
      }
    }

    pending.sort(
      (a, b) =>
        a.from - b.from || a.deco.startSide - b.deco.startSide || a.to - b.to,
    );

    const builder = new RangeSetBuilder<Decoration>();
    let lastReplaceTo = -1;
    for (const item of pending) {
      if (item.isReplace) {
        if (item.from < lastReplaceTo) continue;
        lastReplaceTo = item.to;
      }
      builder.add(item.from, item.to, item.deco);
    }
    return builder.finish();
  });

  const focusTableCellFromEditor = (
    view: EditorView,
    table: ParsedPipeTable,
    row: number,
    col: number,
  ): boolean => {
    const card = view.dom.querySelector<HTMLElement>(
      `.cm-md-table-card[data-table-from="${table.from}"]`,
    );
    if (!card) return false;
    const cell = card.querySelector<HTMLElement>(
      `[data-row="${row}"][data-col="${col}"]`,
    );
    if (!cell) return false;
    cell.dispatchEvent(
      new MouseEvent("mousedown", { bubbles: true, cancelable: true }),
    );
    return true;
  };

  const tableNavKeymap = Prec.high(
    keymap.of([
      {
        key: "ArrowDown",
        run(view) {
          const sel = view.state.selection;
          if (sel.ranges.length !== 1 || !sel.main.empty) return false;
          const line = view.state.doc.lineAt(sel.main.head);
          const sourceSet = new Set(view.state.field(sourceTablesField));
          const tables = view.state.field(tablesField);
          const target = tables.find(
            (t) => t.startLine === line.number + 1 && !sourceSet.has(t.from),
          );
          if (!target) return false;
          return focusTableCellFromEditor(view, target, 0, 0);
        },
      },
      {
        key: "ArrowUp",
        run(view) {
          const sel = view.state.selection;
          if (sel.ranges.length !== 1 || !sel.main.empty) return false;
          const line = view.state.doc.lineAt(sel.main.head);
          const sourceSet = new Set(view.state.field(sourceTablesField));
          const tables = view.state.field(tablesField);
          const target = tables.find(
            (t) => t.endLine === line.number - 1 && !sourceSet.has(t.from),
          );
          if (!target) return false;
          return focusTableCellFromEditor(
            view,
            target,
            target.rows.length - 1,
            0,
          );
        },
      },
      {
        key: "Escape",
        run(view) {
          const sources = view.state.field(sourceTablesField);
          if (sources.length === 0) return false;
          const tables = view.state.field(tablesField);
          for (const pos of sources) {
            const tbl = tables.find((t) => t.from === pos);
            if (tbl && isSelectionInsideSpan(view.state, tbl.from, tbl.to)) {
              view.dispatch({
                effects: toggleTableSourceEffect.of({
                  tableFrom: tbl.from,
                  source: false,
                }),
              });
              return true;
            }
          }
          return false;
        },
      },
    ]),
  );

  return [
    tablesField,
    sourceTablesField,
    decorationsProvider,
    tableNavKeymap,
    tablePreviewTheme,
  ];
}
