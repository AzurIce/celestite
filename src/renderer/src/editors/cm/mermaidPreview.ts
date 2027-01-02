import {
  type EditorState,
  type Extension,
  RangeSetBuilder,
  StateEffect,
  StateField,
} from "@codemirror/state";
import {
  Decoration,
  type DecorationSet,
  EditorView,
  ViewPlugin,
  type ViewUpdate,
  WidgetType,
} from "@codemirror/view";
import {
  findMarkdownComments,
  isRangeInsideComments,
} from "./markdownComments";
import { findMermaidBlocks, type MermaidBlockRange } from "./mermaidBlocks";
import {
  getCachedMermaidSvg,
  getCurrentMermaidTheme,
  type MermaidThemeMode,
  renderMermaidDiagram,
  subscribeMermaidTheme,
} from "./mermaidRenderer";

interface TrackedMermaidBlock extends MermaidBlockRange {
  id: number;
  trimmedSource: string;
  theme: MermaidThemeMode;
  svg: string | null;
  error: string | null;
  stale: boolean;
}

interface MermaidFieldState {
  theme: MermaidThemeMode;
  blocks: TrackedMermaidBlock[];
}

interface RenderResultPayload {
  trimmedSource: string;
  theme: MermaidThemeMode;
  svg: string | null;
  error: string | null;
}

interface ScrollAnchor {
  pos: number;
  relTop: number;
}

interface ViewScrollAnchors {
  pending: ScrollAnchor | null;
  lastKey: (ScrollAnchor & { time: number }) | null;
}

interface PendingDeco {
  from: number;
  to: number;
  deco: Decoration;
  isReplace?: boolean;
}

const RENDER_DEBOUNCE_MS = 220;

const setFocusEffect = StateEffect.define<boolean>();
const setThemeEffect = StateEffect.define<MermaidThemeMode>();
const setRenderResultEffect = StateEffect.define<RenderResultPayload>();

const widgetCleanups = new WeakMap<HTMLElement, () => void>();

function attachHeightCache(
  rootEl: HTMLElement,
  bodyEl: HTMLElement,
  blockId: number,
  heightCache: Map<number, number>,
): void {
  const cached = heightCache.get(blockId);
  if (cached && cached > 0) {
    bodyEl.style.minHeight = `${cached}px`;
  }

  let settled = false;
  const releaseMinHeight = () => {
    if (settled) return;
    settled = true;
    bodyEl.style.minHeight = "";
  };

  const settleTimer = window.setTimeout(releaseMinHeight, 260);
  let observer: ResizeObserver | null = null;

  if (typeof ResizeObserver !== "undefined") {
    observer = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const h = Math.round(entry.contentRect.height);
        if (h > 20) {
          heightCache.set(blockId, h);
        }
      }
      if (!settled && bodyEl.scrollHeight > 20) {
        window.requestAnimationFrame(releaseMinHeight);
      }
    });
    observer.observe(bodyEl);
  }

  widgetCleanups.set(rootEl, () => {
    window.clearTimeout(settleTimer);
    observer?.disconnect();
    const rect = bodyEl.getBoundingClientRect();
    if (rect.height > 20) {
      heightCache.set(blockId, Math.round(rect.height));
    }
  });
}

function getRelTopForPos(view: EditorView, pos: number): number {
  const clamped = Math.max(0, Math.min(pos, view.state.doc.length));
  const coords = view.coordsAtPos(clamped);
  if (coords) {
    return coords.top - view.scrollDOM.getBoundingClientRect().top;
  }
  return view.lineBlockAt(clamped).top - view.scrollDOM.scrollTop;
}

function isRangeTouched(
  state: EditorState,
  focused: boolean,
  from: number,
  to: number,
): boolean {
  if (!focused) return false;
  for (const range of state.selection.ranges) {
    if (range.from <= to && range.to >= from) {
      return true;
    }
  }
  return false;
}

function sameIdList(a: readonly number[], b: readonly number[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function copyTextToClipboard(text: string): void {
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    void navigator.clipboard.writeText(text).catch(() => {});
  }
}

function createCopyButton(source: string): HTMLButtonElement {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "cm-md-mermaid-action";
  btn.textContent = "Copy";
  btn.title = "Copy Mermaid source";
  let resetTimer: number | null = null;
  btn.addEventListener("mousedown", (e) => {
    e.preventDefault();
    e.stopPropagation();
  });
  btn.addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    copyTextToClipboard(source);
    btn.textContent = "Copied";
    if (resetTimer !== null) window.clearTimeout(resetTimer);
    resetTimer = window.setTimeout(() => {
      resetTimer = null;
      btn.textContent = "Copy";
    }, 1400);
  });
  return btn;
}

type EnterBlockHandler = (
  view: EditorView,
  blockId: number,
  el: HTMLElement,
) => void;

class MermaidBlockWidget extends WidgetType {
  constructor(
    private readonly blockId: number,
    private readonly source: string,
    private readonly svg: string | null,
    private readonly stale: boolean,
    private readonly heightCache: Map<number, number>,
    private readonly onEnterBlock: EnterBlockHandler,
    readonly listDepth = 0,
  ) {
    super();
  }

  get estimatedHeight(): number {
    const cached = this.heightCache.get(this.blockId);
    return cached && cached > 0 ? cached + 24 : 120;
  }

  eq(other: MermaidBlockWidget): boolean {
    return (
      this.blockId === other.blockId &&
      this.source === other.source &&
      this.svg === other.svg &&
      this.stale === other.stale &&
      this.listDepth === other.listDepth
    );
  }

  toDOM(view: EditorView): HTMLElement {
    // Outer wrapper uses padding instead of vertical margin so CM6's
    // `getBoundingClientRect().height` height map includes vertical spacing.
    const wrap = document.createElement("div");
    wrap.className = "cm-md-mermaid-block-wrap";
    if (this.listDepth > 0) {
      wrap.style.setProperty("--list-depth", String(this.listDepth));
    }

    const root = document.createElement("div");
    root.className = "cm-md-mermaid-block";
    wrap.appendChild(root);

    const enterEditMode = () => {
      this.onEnterBlock(view, this.blockId, wrap);
    };

    const toolbar = document.createElement("div");
    toolbar.className = "cm-md-mermaid-toolbar";

    if (this.source.trim()) {
      toolbar.appendChild(createCopyButton(this.source));
    }

    const editBtn = document.createElement("button");
    editBtn.type = "button";
    editBtn.className = "cm-md-mermaid-action";
    editBtn.textContent = "Edit";
    editBtn.title = "Edit Mermaid source";
    editBtn.addEventListener("mousedown", (e) => {
      e.preventDefault();
      e.stopPropagation();
    });
    editBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      enterEditMode();
    });
    toolbar.appendChild(editBtn);
    root.appendChild(toolbar);

    const canvas = document.createElement("div");
    canvas.className = "cm-md-mermaid-canvas";

    if (this.svg) {
      canvas.innerHTML = this.svg;
    } else if (this.stale) {
      const loading = document.createElement("div");
      loading.className = "cm-md-mermaid-placeholder";
      loading.textContent = "Rendering Mermaid diagram…";
      canvas.appendChild(loading);
    } else {
      const empty = document.createElement("div");
      empty.className = "cm-md-mermaid-placeholder";
      empty.textContent = "Empty Mermaid diagram — click to edit";
      canvas.appendChild(empty);
    }

    root.appendChild(canvas);
    attachHeightCache(wrap, canvas, this.blockId, this.heightCache);

    root.addEventListener("mousedown", (e) => {
      const target = e.target as HTMLElement | null;
      if (target?.closest("button, a")) {
        return;
      }
      e.preventDefault();
      enterEditMode();
    });

    return wrap;
  }

  destroy(dom: HTMLElement): void {
    widgetCleanups.get(dom)?.();
    widgetCleanups.delete(dom);
  }

  ignoreEvent(event: Event): boolean {
    return event.type !== "mousedown";
  }
}

class MermaidErrorWidget extends WidgetType {
  constructor(
    private readonly blockId: number,
    private readonly message: string,
    private readonly onEnterBlock: EnterBlockHandler,
    readonly listDepth = 0,
  ) {
    super();
  }

  eq(other: MermaidErrorWidget): boolean {
    return (
      this.blockId === other.blockId &&
      this.message === other.message &&
      this.listDepth === other.listDepth
    );
  }

  toDOM(view: EditorView): HTMLElement {
    const wrap = document.createElement("div");
    wrap.className = "cm-md-mermaid-error-wrap";
    if (this.listDepth > 0) {
      wrap.style.setProperty("--list-depth", String(this.listDepth));
    }

    const el = document.createElement("div");
    el.className = "cm-md-mermaid-error";
    wrap.appendChild(el);

    const title = document.createElement("div");
    title.className = "cm-md-mermaid-error-title";
    title.textContent = "Mermaid syntax error — click to edit";
    el.appendChild(title);

    const detail = document.createElement("div");
    detail.className = "cm-md-mermaid-error-detail";
    detail.textContent = this.message;
    el.appendChild(detail);

    el.addEventListener("mousedown", (e) => {
      e.preventDefault();
      this.onEnterBlock(view, this.blockId, wrap);
    });

    return wrap;
  }

  ignoreEvent(event: Event): boolean {
    return event.type !== "mousedown";
  }
}

class MermaidPreviewTrayWidget extends WidgetType {
  constructor(
    private readonly blockId: number,
    private readonly source: string,
    private readonly svg: string | null,
    private readonly error: string | null,
    private readonly stale: boolean,
    private readonly heightCache: Map<number, number>,
    readonly listDepth = 0,
  ) {
    super();
  }

  get estimatedHeight(): number {
    const cached = this.heightCache.get(this.blockId);
    return cached && cached > 0 ? cached + 54 : 140;
  }

  eq(other: MermaidPreviewTrayWidget): boolean {
    return (
      this.blockId === other.blockId &&
      this.source === other.source &&
      this.svg === other.svg &&
      this.error === other.error &&
      this.stale === other.stale &&
      this.listDepth === other.listDepth
    );
  }

  toDOM(): HTMLElement {
    const wrap = document.createElement("div");
    wrap.className = "cm-md-mermaid-tray-wrap";
    if (this.listDepth > 0) {
      wrap.style.setProperty("--list-depth", String(this.listDepth));
    }

    const tray = document.createElement("div");
    tray.className = this.stale
      ? "cm-md-mermaid-tray cm-md-mermaid-tray-stale"
      : "cm-md-mermaid-tray";
    wrap.appendChild(tray);

    const header = document.createElement("div");
    header.className = "cm-md-mermaid-tray-header";

    const label = document.createElement("span");
    label.textContent = this.stale
      ? "Mermaid · updating…"
      : "Mermaid · Live Preview";
    header.appendChild(label);

    if (this.source.trim()) {
      header.appendChild(createCopyButton(this.source));
    }

    tray.appendChild(header);

    if (this.error) {
      const errEl = document.createElement("div");
      errEl.className = "cm-md-mermaid-tray-error";
      errEl.textContent = this.error;
      tray.appendChild(errEl);
    }

    const body = document.createElement("div");
    body.className = "cm-md-mermaid-tray-body";

    if (this.svg) {
      body.innerHTML = this.svg;
    } else if (this.stale) {
      const loading = document.createElement("div");
      loading.className = "cm-md-mermaid-placeholder";
      loading.textContent = "Rendering Mermaid diagram…";
      body.appendChild(loading);
    } else if (!this.error) {
      const empty = document.createElement("div");
      empty.className = "cm-md-mermaid-placeholder";
      empty.textContent = "Write Mermaid syntax above to preview";
      body.appendChild(empty);
    }

    if (body.childNodes.length > 0) {
      attachHeightCache(wrap, body, this.blockId, this.heightCache);
      tray.appendChild(body);
    }

    tray.addEventListener("mousedown", (e) => {
      const target = e.target as HTMLElement | null;
      if (target?.closest("button, a")) return;
      // Keep focus inside the CodeMirror editor when clicking the preview tray
      e.preventDefault();
    });

    return wrap;
  }

  destroy(dom: HTMLElement): void {
    widgetCleanups.get(dom)?.();
    widgetCleanups.delete(dom);
  }

  ignoreEvent(): boolean {
    return true;
  }
}

const mermaidPreviewTheme = EditorView.theme({
  ".cm-md-mermaid-block-wrap": {
    margin: "0",
    padding: "4px 0 4px calc(var(--list-depth, 0) * var(--list-step, 1.5em))",
    width: "100%",
    boxSizing: "border-box",
  },
  ".cm-md-mermaid-block": {
    position: "relative",
    width: "100%",
    boxSizing: "border-box",
    margin: "0",
    padding: "8px 0",
    borderRadius: "6px",
    border: "none",
    backgroundColor: "transparent",
    outline: "1px solid transparent",
    outlineOffset: "2px",
    cursor: "pointer",
    maxWidth: "100%",
    transition: "outline-color var(--dur-fast, 120ms) var(--ease, ease)",
  },
  ".cm-md-mermaid-block:hover": {
    outlineColor: "var(--border-subtle)",
  },
  ".cm-md-mermaid-toolbar": {
    position: "absolute",
    top: "8px",
    right: "8px",
    display: "flex",
    alignItems: "center",
    gap: "4px",
    opacity: "0",
    pointerEvents: "none",
    transition: "opacity var(--dur-fast, 120ms) var(--ease, ease)",
    zIndex: "2",
  },
  ".cm-md-mermaid-block:hover .cm-md-mermaid-toolbar, .cm-md-mermaid-toolbar:has(.cm-md-mermaid-action:focus-visible)":
    {
      opacity: "1",
      pointerEvents: "auto",
    },
  ".cm-md-mermaid-action": {
    appearance: "none",
    fontFamily: "var(--font-ui)",
    fontSize: "11px",
    fontWeight: "500",
    lineHeight: "1",
    color: "var(--text-muted)",
    backgroundColor: "var(--bg-elevated)",
    border: "1px solid var(--border)",
    borderRadius: "4px",
    padding: "4px 7px",
    cursor: "pointer",
    transition:
      "color var(--dur-fast, 120ms) var(--ease, ease), background-color var(--dur-fast, 120ms) var(--ease, ease), border-color var(--dur-fast, 120ms) var(--ease, ease)",
  },
  ".cm-md-mermaid-action:hover": {
    color: "var(--text-primary)",
    backgroundColor: "var(--bg-hover)",
    borderColor: "var(--border-strong)",
  },
  ".cm-md-mermaid-canvas": {
    display: "flex",
    justifyContent: "center",
    alignItems: "center",
    overflowX: "auto",
    lineHeight: "1.4",
    fontFamily: "var(--font-ui)",
  },
  ".cm-md-mermaid-canvas svg, .cm-md-mermaid-tray-body svg": {
    display: "block",
    maxWidth: "100%",
    height: "auto",
  },
  ".cm-md-mermaid-placeholder": {
    fontFamily: "var(--font-ui)",
    fontSize: "12px",
    color: "var(--text-muted)",
    padding: "12px 0",
    userSelect: "none",
  },
  ".cm-md-mermaid-error-wrap": {
    margin: "0",
    padding: "4px 0 4px calc(var(--list-depth, 0) * var(--list-step, 1.5em))",
  },
  ".cm-md-mermaid-error": {
    margin: "0",
    padding: "10px 14px",
    borderRadius: "8px",
    fontFamily: "var(--font-mono)",
    fontSize: "12px",
    color: "#e05252",
    backgroundColor: "rgba(224, 82, 82, 0.08)",
    border: "1px solid rgba(224, 82, 82, 0.3)",
    cursor: "pointer",
  },
  ".cm-md-mermaid-error-title": {
    fontFamily: "var(--font-ui)",
    fontSize: "11px",
    fontWeight: "600",
    marginBottom: "4px",
  },
  ".cm-md-mermaid-error-detail": {
    whiteSpace: "pre-wrap",
    wordBreak: "break-word",
    lineHeight: "1.5",
  },
  ".cm-md-mermaid-source": {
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
  ".cm-md-mermaid-source-start": {
    paddingTop: "10px !important",
    borderTop: "1px solid var(--border)",
    borderTopLeftRadius: "8px",
    borderTopRightRadius: "8px",
  },
  ".cm-md-mermaid-source-end": {
    paddingBottom: "10px !important",
  },
  ".cm-md-mermaid-fence": {
    color: "var(--text-muted)",
  },
  ".cm-md-mermaid-tray-wrap": {
    margin: "0",
    padding: "0 0 10px calc(var(--list-depth, 0) * var(--list-step, 1.5em))",
  },
  ".cm-md-mermaid-tray": {
    margin: "0",
    borderRadius: "0 0 8px 8px",
    border: "1px solid var(--border)",
    borderTop: "1px solid var(--border-subtle)",
    backgroundColor: "var(--bg-canvas)",
    overflow: "hidden",
    maxWidth: "100%",
  },
  ".cm-md-mermaid-tray-stale": {
    opacity: "0.78",
  },
  ".cm-md-mermaid-tray-header": {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: "8px",
    fontSize: "11px",
    fontFamily: "var(--font-ui)",
    fontWeight: "500",
    letterSpacing: "0.01em",
    color: "var(--text-muted)",
    backgroundColor: "var(--bg-chrome)",
    padding: "4px 10px 4px 14px",
    borderBottom: "1px solid var(--border-subtle)",
    minHeight: "26px",
  },
  ".cm-md-mermaid-tray-header .cm-md-mermaid-action": {
    padding: "2px 6px",
    fontSize: "10.5px",
  },
  ".cm-md-mermaid-tray-body": {
    display: "flex",
    justifyContent: "center",
    alignItems: "center",
    padding: "14px",
    overflowX: "auto",
    lineHeight: "1.4",
    fontFamily: "var(--font-ui)",
  },
  ".cm-md-mermaid-tray-error": {
    fontFamily: "var(--font-mono)",
    fontSize: "12px",
    color: "#e05252",
    padding: "8px 14px",
    borderBottom: "1px solid var(--border-subtle)",
    whiteSpace: "pre-wrap",
    wordBreak: "break-word",
    lineHeight: "1.5",
  },
});

export function createMermaidPreviewExtension(): Extension {
  const heightCache = new Map<number, number>();
  const anchorsByView = new WeakMap<EditorView, ViewScrollAnchors>();
  let nextBlockId = 1;

  const getAnchors = (view: EditorView): ViewScrollAnchors => {
    let entry = anchorsByView.get(view);
    if (!entry) {
      entry = { pending: null, lastKey: null };
      anchorsByView.set(view, entry);
    }
    return entry;
  };

  const setPendingAnchor = (view: EditorView, pos: number, relTop: number) => {
    getAnchors(view).pending = { pos, relTop };
  };

  const focusField = StateField.define<boolean>({
    create: () => false,
    update(value, tr) {
      for (const effect of tr.effects) {
        if (effect.is(setFocusEffect)) {
          return effect.value;
        }
      }
      return value;
    },
  });

  const scanMermaidBlocks = (doc: EditorState["doc"]): MermaidBlockRange[] => {
    const blocks = findMermaidBlocks(doc);
    if (blocks.length === 0) return blocks;
    const comments = findMarkdownComments(doc);
    if (comments.length === 0) return blocks;
    return blocks.filter((b) => !isRangeInsideComments(comments, b.from, b.to));
  };

  const buildInitialBlocks = (
    doc: EditorState["doc"],
    theme: MermaidThemeMode,
  ): TrackedMermaidBlock[] => {
    return scanMermaidBlocks(doc).map((range) => {
      const trimmedSource = range.source.trim();
      const cachedSvg = trimmedSource
        ? (getCachedMermaidSvg(range.source, theme) ?? null)
        : null;
      return {
        ...range,
        id: nextBlockId++,
        trimmedSource,
        theme,
        svg: cachedSvg,
        error: null,
        stale: Boolean(trimmedSource) && cachedSvg === null,
      };
    });
  };

  const mermaidField = StateField.define<MermaidFieldState>({
    create(state) {
      const theme = getCurrentMermaidTheme();
      return {
        theme,
        blocks: buildInitialBlocks(state.doc, theme),
      };
    },
    update(prev, tr) {
      let theme = prev.theme;
      let blocks = prev.blocks;
      let changed = false;

      if (tr.docChanged) {
        changed = true;
        const scanned = scanMermaidBlocks(tr.state.doc);

        // Map previous blocks into new document coordinates so we preserve block IDs
        // (height cache stability) and last-known-good SVG while editing.
        const mappedPrev = prev.blocks.map((old) => ({
          old,
          from: tr.changes.mapPos(old.from, 1),
          to: tr.changes.mapPos(old.to, -1),
          used: false,
        }));

        blocks = scanned.map((range, idx) => {
          let matched = mappedPrev.find(
            (m) => !m.used && m.from <= range.to && m.to >= range.from,
          );
          if (!matched && idx < mappedPrev.length && !mappedPrev[idx].used) {
            matched = mappedPrev[idx];
          }
          if (matched) matched.used = true;
          const old = matched?.old;

          const trimmedSource = range.source.trim();
          const cachedSvg = trimmedSource
            ? (getCachedMermaidSvg(range.source, theme) ?? null)
            : null;

          if (
            old &&
            old.trimmedSource === trimmedSource &&
            old.theme === theme
          ) {
            return {
              ...range,
              id: old.id,
              trimmedSource,
              theme,
              svg: cachedSvg ?? old.svg,
              error: cachedSvg !== null ? null : old.error,
              stale: cachedSvg !== null ? false : old.stale,
            };
          }

          if (!trimmedSource) {
            return {
              ...range,
              id: old ? old.id : nextBlockId++,
              trimmedSource,
              theme,
              svg: null,
              error: null,
              stale: false,
            };
          }

          if (cachedSvg !== null) {
            return {
              ...range,
              id: old ? old.id : nextBlockId++,
              trimmedSource,
              theme,
              svg: cachedSvg,
              error: null,
              stale: false,
            };
          }

          return {
            ...range,
            id: old ? old.id : nextBlockId++,
            trimmedSource,
            theme,
            svg: old?.svg ?? null,
            error: old?.error ?? null,
            stale: true,
          };
        });
      }

      for (const effect of tr.effects) {
        if (effect.is(setThemeEffect) && effect.value !== theme) {
          theme = effect.value;
          changed = true;
          blocks = blocks.map((b) => {
            if (!b.trimmedSource) {
              return { ...b, theme, svg: null, error: null, stale: false };
            }
            const cachedSvg = getCachedMermaidSvg(b.source, theme) ?? null;
            if (cachedSvg !== null) {
              return { ...b, theme, svg: cachedSvg, error: null, stale: false };
            }
            return { ...b, theme, stale: true };
          });
        } else if (effect.is(setRenderResultEffect)) {
          const res = effect.value;
          let updatedAny = false;
          const nextBlocks = blocks.map((b) => {
            if (
              b.trimmedSource !== res.trimmedSource ||
              b.theme !== res.theme
            ) {
              return b;
            }
            updatedAny = true;
            if (res.svg !== null) {
              return { ...b, svg: res.svg, error: null, stale: false };
            }
            return {
              ...b,
              error: res.error,
              stale: false,
            };
          });
          if (updatedAny) {
            blocks = nextBlocks;
            changed = true;
          }
        }
      }

      return changed ? { theme, blocks } : prev;
    },
  });

  const handleEnterBlock: EnterBlockHandler = (view, blockId, el) => {
    const block = view.state
      .field(mermaidField)
      .blocks.find((b) => b.id === blockId);
    const rawPos = block ? block.contentFrom : view.posAtDOM(el);
    const targetPos = Math.max(0, Math.min(rawPos, view.state.doc.length));
    const relTop =
      el.getBoundingClientRect().top -
      view.scrollDOM.getBoundingClientRect().top;
    setPendingAnchor(view, targetPos, relTop);
    view.dispatch({
      selection: { anchor: targetPos },
      effects: setFocusEffect.of(true),
      scrollIntoView: false,
    });
    view.contentDOM.focus({ preventScroll: true });
  };

  const getActiveBlockIds = (state: EditorState): number[] => {
    const focused = state.field(focusField);
    const { blocks } = state.field(mermaidField);
    const active: number[] = [];
    for (const b of blocks) {
      if (isRangeTouched(state, focused, b.from, b.to)) {
        active.push(b.id);
      }
    }
    return active;
  };

  const buildDecorations = (state: EditorState): DecorationSet => {
    const doc = state.doc;
    const focused = state.field(focusField);
    const { blocks } = state.field(mermaidField);
    if (blocks.length === 0) return Decoration.none;

    const pending: PendingDeco[] = [];

    for (const b of blocks) {
      const active = isRangeTouched(state, focused, b.from, b.to);

      if (!active) {
        if (b.error) {
          pending.push({
            from: b.from,
            to: b.to,
            isReplace: true,
            deco: Decoration.replace({
              widget: new MermaidErrorWidget(
                b.id,
                b.error,
                handleEnterBlock,
                b.listDepth,
              ),
              block: true,
            }),
          });
        } else {
          pending.push({
            from: b.from,
            to: b.to,
            isReplace: true,
            deco: Decoration.replace({
              widget: new MermaidBlockWidget(
                b.id,
                b.source,
                b.svg,
                b.stale,
                heightCache,
                handleEnterBlock,
                b.listDepth,
              ),
              block: true,
            }),
          });
        }
      } else {
        const depthAttr =
          b.listDepth > 0
            ? { style: `--list-depth: ${b.listDepth}` }
            : undefined;
        for (let ln = b.startLine; ln <= b.endLine; ln++) {
          const lineObj = doc.line(ln);
          const classes = ["cm-md-mermaid-source"];
          if (ln === b.startLine) classes.push("cm-md-mermaid-source-start");
          if (ln === b.endLine) classes.push("cm-md-mermaid-source-end");
          pending.push({
            from: lineObj.from,
            to: lineObj.from,
            deco: Decoration.line({
              class: classes.join(" "),
              attributes: depthAttr,
            }),
          });
        }

        if (b.openFenceTo > b.openFenceFrom) {
          pending.push({
            from: b.openFenceFrom,
            to: b.openFenceTo,
            deco: Decoration.mark({ class: "cm-md-mermaid-fence" }),
          });
        }

        if (b.closeFenceTo > b.closeFenceFrom) {
          pending.push({
            from: b.closeFenceFrom,
            to: b.closeFenceTo,
            deco: Decoration.mark({ class: "cm-md-mermaid-fence" }),
          });
        }

        pending.push({
          from: b.to,
          to: b.to,
          deco: Decoration.widget({
            widget: new MermaidPreviewTrayWidget(
              b.id,
              b.source,
              b.svg,
              b.error,
              b.stale,
              heightCache,
              b.listDepth,
            ),
            block: true,
            side: 1,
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
  };

  const decorationProvider = EditorView.decorations.compute(
    [mermaidField, focusField, "selection", "doc"],
    (state) => buildDecorations(state),
  );

  const isWindowBlurForView = (view: EditorView): boolean =>
    typeof document !== "undefined" &&
    !document.hasFocus() &&
    document.activeElement === view.contentDOM;

  const collapseActiveBlocksAndBlur = (view: EditorView) => {
    if (!view.state.field(focusField)) return;
    const activeIds = getActiveBlockIds(view.state);
    if (activeIds.length > 0) {
      const firstActive = view.state
        .field(mermaidField)
        .blocks.find((b) => activeIds.includes(b.id));
      if (firstActive) {
        const anchorPos = Math.max(
          0,
          Math.min(firstActive.from, view.state.doc.length),
        );
        setPendingAnchor(view, anchorPos, getRelTopForPos(view, anchorPos));
      }
    }
    view.dispatch({ effects: setFocusEffect.of(false) });
  };

  const coordinatorPlugin = ViewPlugin.fromClass(
    class {
      private destroyed = false;
      private renderTimer: number | null = null;
      private unsubscribeTheme: (() => void) | null = null;
      private readonly onMouseDownCapture: (e: MouseEvent) => void;
      private readonly onKeyDownCapture: (e: KeyboardEvent) => void;
      private readonly onWindowFocus: () => void;

      constructor(private readonly view: EditorView) {
        this.unsubscribeTheme = subscribeMermaidTheme((nextTheme) => {
          if (this.destroyed) return;
          if (this.view.state.field(mermaidField).theme !== nextTheme) {
            this.view.dispatch({ effects: setThemeEffect.of(nextTheme) });
          }
        });

        this.onMouseDownCapture = (e: MouseEvent) => {
          const target = e.target as HTMLElement | null;
          if (
            target?.closest(
              ".cm-md-mermaid-block-wrap, .cm-md-mermaid-block, .cm-md-mermaid-error-wrap, .cm-md-mermaid-error, .cm-md-mermaid-tray-wrap, .cm-md-mermaid-tray",
            )
          ) {
            return;
          }
          const activeIds = getActiveBlockIds(this.view.state);
          if (activeIds.length === 0) return;

          const clickPos = this.view.posAtCoords({
            x: e.clientX,
            y: e.clientY,
          });
          if (clickPos === null) return;

          const blocks = this.view.state.field(mermaidField).blocks;
          const insideActive = blocks.some(
            (b) =>
              activeIds.includes(b.id) &&
              clickPos >= b.from &&
              clickPos <= b.to,
          );
          if (insideActive) return;

          const relTop = getRelTopForPos(this.view, clickPos);
          setPendingAnchor(this.view, clickPos, relTop);
        };

        this.onKeyDownCapture = (e: KeyboardEvent) => {
          if (
            e.key !== "ArrowUp" &&
            e.key !== "ArrowDown" &&
            e.key !== "PageUp" &&
            e.key !== "PageDown" &&
            e.key !== "Home" &&
            e.key !== "End"
          ) {
            return;
          }
          const head = this.view.state.selection.main.head;
          getAnchors(this.view).lastKey = {
            pos: head,
            relTop: getRelTopForPos(this.view, head),
            time: performance.now(),
          };
        };

        this.onWindowFocus = () => {
          queueMicrotask(() => {
            if (this.destroyed) return;
            if (
              document.hasFocus() &&
              !this.view.hasFocus &&
              this.view.state.field(focusField)
            ) {
              collapseActiveBlocksAndBlur(this.view);
            }
          });
        };

        view.dom.addEventListener("mousedown", this.onMouseDownCapture, true);
        view.dom.addEventListener("keydown", this.onKeyDownCapture, true);
        window.addEventListener("focus", this.onWindowFocus);

        const currentTheme = getCurrentMermaidTheme();
        if (view.state.field(mermaidField).theme !== currentTheme) {
          queueMicrotask(() => {
            if (
              !this.destroyed &&
              this.view.state.field(mermaidField).theme !== currentTheme
            ) {
              this.view.dispatch({ effects: setThemeEffect.of(currentTheme) });
            }
          });
        }

        if (view.hasFocus && !view.state.field(focusField)) {
          queueMicrotask(() => {
            if (
              !this.destroyed &&
              this.view.hasFocus &&
              !this.view.state.field(focusField)
            ) {
              this.view.dispatch({ effects: setFocusEffect.of(true) });
            }
          });
        }

        this.scheduleRender(0);
      }

      update(update: ViewUpdate) {
        const hasStale = update.state
          .field(mermaidField)
          .blocks.some((b) => b.stale);
        const themeChanged =
          update.startState.field(mermaidField).theme !==
          update.state.field(mermaidField).theme;

        if (hasStale && (update.docChanged || themeChanged)) {
          this.scheduleRender(themeChanged ? 0 : RENDER_DEBOUNCE_MS);
        }

        const prevActive = getActiveBlockIds(update.startState);
        const nextActive = getActiveBlockIds(update.state);
        const anchors = getAnchors(update.view);

        if (!sameIdList(prevActive, nextActive)) {
          let anchor = anchors.pending;
          anchors.pending = null;

          if (
            !anchor &&
            anchors.lastKey &&
            performance.now() - anchors.lastKey.time < 120
          ) {
            const newHead = update.state.selection.main.head;
            const scrollerHeight = update.view.scrollDOM.clientHeight;
            const clampedRelTop = Math.max(
              24,
              Math.min(scrollerHeight - 48, anchors.lastKey.relTop),
            );
            anchor = { pos: newHead, relTop: clampedRelTop };
            anchors.lastKey = null;
          }

          if (anchor) {
            const targetAnchor = anchor;
            update.view.requestMeasure({
              read(v) {
                const currentRelTop = getRelTopForPos(v, targetAnchor.pos);
                return currentRelTop - targetAnchor.relTop;
              },
              write(delta, v) {
                if (Math.abs(delta) >= 1) {
                  v.scrollDOM.scrollTop += delta;
                }
              },
            });
          }
        } else if (update.selectionSet) {
          anchors.pending = null;
        }
      }

      private scheduleRender(delayMs: number) {
        if (this.renderTimer !== null) {
          window.clearTimeout(this.renderTimer);
          this.renderTimer = null;
        }

        const run = () => {
          this.renderTimer = null;
          if (this.destroyed) return;
          const field = this.view.state.field(mermaidField);
          const seen = new Set<string>();

          for (const block of field.blocks) {
            if (!block.stale || !block.trimmedSource) continue;
            const dedupKey = `${block.theme}\0${block.trimmedSource}`;
            if (seen.has(dedupKey)) continue;
            seen.add(dedupKey);

            const targetSource = block.trimmedSource;
            const targetTheme = block.theme;

            void renderMermaidDiagram(block.source, targetTheme).then((res) => {
              if (this.destroyed) return;
              const currentBlocks = this.view.state.field(mermaidField).blocks;
              const stillNeeded = currentBlocks.some(
                (b) =>
                  b.trimmedSource === targetSource &&
                  b.theme === targetTheme &&
                  b.stale,
              );
              if (!stillNeeded) return;

              this.view.dispatch({
                effects: setRenderResultEffect.of({
                  trimmedSource: targetSource,
                  theme: targetTheme,
                  svg: res.svg,
                  error: res.error,
                }),
              });
            });
          }
        };

        if (delayMs <= 0) {
          queueMicrotask(run);
        } else {
          this.renderTimer = window.setTimeout(run, delayMs);
        }
      }

      destroy() {
        this.destroyed = true;
        if (this.renderTimer !== null) {
          window.clearTimeout(this.renderTimer);
          this.renderTimer = null;
        }
        this.view.dom.removeEventListener(
          "mousedown",
          this.onMouseDownCapture,
          true,
        );
        this.view.dom.removeEventListener(
          "keydown",
          this.onKeyDownCapture,
          true,
        );
        window.removeEventListener("focus", this.onWindowFocus);
        this.unsubscribeTheme?.();
        this.unsubscribeTheme = null;
      }
    },
  );

  const focusHandlers = EditorView.domEventHandlers({
    focus(_event, view) {
      if (!view.state.field(focusField)) {
        view.dispatch({ effects: setFocusEffect.of(true) });
      }
    },
    blur(_event, view) {
      if (isWindowBlurForView(view)) return;
      collapseActiveBlocksAndBlur(view);
    },
  });

  return [
    focusField,
    mermaidField,
    decorationProvider,
    focusHandlers,
    coordinatorPlugin,
    mermaidPreviewTheme,
  ];
}
