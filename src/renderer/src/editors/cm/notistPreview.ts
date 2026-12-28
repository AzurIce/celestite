import {
  type ChangeDesc,
  type EditorState,
  type Extension,
  Prec,
  RangeSetBuilder,
  StateEffect,
  StateField,
  type Text,
} from "@codemirror/state";
import {
  Decoration,
  type DecorationSet,
  EditorView,
  keymap,
  ViewPlugin,
  type ViewUpdate,
  WidgetType,
} from "@codemirror/view";
import type { NotistClient } from "../../notist/client";
import { extractCodeBlockLanguage } from "../../notist/documentHost";
import {
  codeHighlightCache,
  highlightCodeBlocks,
  makeCodeHighlightKey,
  resolveCodeBlockLanguage,
} from "../../highlighting/client";
import type {
  EditorDecor,
  RenderedPreviewWidgetItem,
  Utf16Range,
  WidgetSlotKind,
} from "../../notist/types";
import {
  bindAssetContainer,
  markAssetElementErrored,
  stripAssetVersionParam,
} from "../../store/assetHotReload";
import { isAudioPath } from "../extensions";
import {
  computeNotistListDepthAtRange,
  extractNotistListItems,
  formatListContIndentStyle,
  formatListPrefixStyle,
  ListBulletWidget,
  listLayoutMetricsPlugin,
  measureIndentColumns,
  measureVisualSpaces,
  sharedListLayoutTheme,
  type NotistListItemSpan,
} from "./listLayout";
import {
  findMarkdownComments,
  isLspCommentDecorKind,
  isRangeInsideComments,
  markdownCommentKeymap,
  markdownCommentTheme,
  resolveCommentDecorItems,
  type CommentDecorInput,
  type CommentSpan,
} from "./markdownComments";
import { isMermaidInfoString } from "./mermaidBlocks";
import {
  handleEditorLinkClick,
  interceptLinkModifierMouseDown,
  type EditorLinkNavigateHandler,
} from "./linkNavigation";
import { createTablePreviewExtension } from "./tablePreview";

export interface NotistPreviewOptions {
  rootPath: string;
  path: string;
  client: NotistClient;
  onNavigate?: EditorLinkNavigateHandler;
}

interface PendingDeco {
  from: number;
  to: number;
  deco: Decoration;
  isReplace?: boolean;
}

interface DecorFieldState {
  version: number;
  decors: EditorDecor[];
}

export interface TrackedWidget {
  slotId: number;
  kind: WidgetSlotKind;
  from: number;
  to: number;
  isBlock: boolean;
  html: string | null;
  error: string | null;
  stale: boolean;
}

interface WidgetFieldState {
  version: number;
  widgets: TrackedWidget[];
}

const setFocusEffect = StateEffect.define<boolean>();
const setDecorsEffect = StateEffect.define<DecorFieldState>();
const setWidgetsEffect = StateEffect.define<{
  version: number;
  widgets: RenderedPreviewWidgetItem[];
}>();

interface ScrollAnchor {
  pos: number;
  /** Desired offset from top of `view.scrollDOM` viewport in pixels */
  relTop: number;
}

const widgetCleanups = new WeakMap<HTMLElement, () => void>();

function addWidgetCleanup(rootEl: HTMLElement, fn: () => void): void {
  const prev = widgetCleanups.get(rootEl);
  if (!prev) {
    widgetCleanups.set(rootEl, fn);
    return;
  }
  widgetCleanups.set(rootEl, () => {
    prev();
    fn();
  });
}

function measureWidgetContentWidth(bodyEl: HTMLElement): number | null {
  const bodyRect = bodyEl.getBoundingClientRect();
  if (bodyRect.width <= 0) return null;

  let firstEl: Element | null = null;
  for (let i = 0; i < bodyEl.children.length; i++) {
    const child = bodyEl.children[i]!;
    const tag = child.tagName.toUpperCase();
    if (tag === "STYLE" || tag === "SCRIPT") continue;
    firstEl = child;
    break;
  }
  if (!firstEl) return null;

  let rightEdge = firstEl.getBoundingClientRect().right - bodyRect.left;

  // Custom elements (e.g. Pele / Lit components) may have a full-width block
  // host whose inner Shadow DOM card has a narrower visual max-width.
  if (firstEl instanceof HTMLElement && firstEl.shadowRoot) {
    let shadowMaxRight = 0;
    for (let i = 0; i < firstEl.shadowRoot.children.length; i++) {
      const sc = firstEl.shadowRoot.children[i]!;
      const tag = sc.tagName.toUpperCase();
      if (tag === "STYLE" || tag === "SCRIPT") continue;
      const scRect = sc.getBoundingClientRect();
      if (scRect.width > 0 && scRect.height > 0) {
        shadowMaxRight = Math.max(shadowMaxRight, scRect.right - bodyRect.left);
      }
    }
    if (shadowMaxRight > 0 && shadowMaxRight < rightEdge - 2) {
      rightEdge = shadowMaxRight;
    }
  }

  if (rightEdge <= 0 || rightEdge >= bodyRect.width - 2) {
    return null;
  }
  return Math.max(
    48,
    Math.min(Math.round(rightEdge), Math.round(bodyRect.width)),
  );
}

/**
 * Preserves rendered widget body height across collapsed <-> expanded swaps so
 * async Web Components (e.g. Pele / KaTeX / Mermaid) do not momentarily flash
 * to 0px and clamp `scrollTop`. When `widthAnchorEl` is provided, also syncs
 * `--widget-content-w` from the rendered child width so the hover-only `</>`
 * badge stays anchored to the widget's real right edge.
 */
function attachWidgetHeightCache(
  rootEl: HTMLElement,
  bodyEl: HTMLElement,
  slotId: number,
  heightCache: Map<number, number>,
  widthAnchorEl?: HTMLElement,
): void {
  const cached = heightCache.get(slotId);
  if (cached && cached > 0) {
    bodyEl.style.minHeight = `${cached}px`;
  }

  const syncContentWidth = () => {
    if (!widthAnchorEl) return;
    const measured = measureWidgetContentWidth(bodyEl);
    if (measured !== null) {
      widthAnchorEl.style.setProperty("--widget-content-w", `${measured}px`);
    } else {
      widthAnchorEl.style.removeProperty("--widget-content-w");
    }
  };

  let settled = false;
  const releaseMinHeight = () => {
    if (settled) return;
    settled = true;
    bodyEl.style.minHeight = "";
    syncContentWidth();
  };

  const settleTimer = window.setTimeout(releaseMinHeight, 260);
  let observer: ResizeObserver | null = null;
  const observedTargets = new Set<Element>();

  const observeChildTargets = () => {
    if (!observer) return;
    const first = bodyEl.firstElementChild;
    if (first && !observedTargets.has(first)) {
      observedTargets.add(first);
      observer.observe(first);
    }
    if (first instanceof HTMLElement && first.shadowRoot) {
      for (let i = 0; i < first.shadowRoot.children.length; i++) {
        const sc = first.shadowRoot.children[i]!;
        const tag = sc.tagName.toUpperCase();
        if (tag === "STYLE" || tag === "SCRIPT") continue;
        if (!observedTargets.has(sc)) {
          observedTargets.add(sc);
          observer.observe(sc);
        }
      }
    }
  };

  if (typeof ResizeObserver !== "undefined") {
    observer = new ResizeObserver((entries) => {
      for (const entry of entries) {
        if (entry.target === bodyEl) {
          const h = Math.round(entry.contentRect.height);
          if (h > 20) {
            heightCache.set(slotId, h);
          }
        }
      }
      observeChildTargets();
      syncContentWidth();
      if (!settled && bodyEl.scrollHeight > 20) {
        window.requestAnimationFrame(releaseMinHeight);
      }
    });
    observedTargets.add(bodyEl);
    observer.observe(bodyEl);
    observeChildTargets();
  }

  if (widthAnchorEl && typeof window !== "undefined") {
    window.requestAnimationFrame(() => {
      observeChildTargets();
      syncContentWidth();
    });
  }

  addWidgetCleanup(rootEl, () => {
    window.clearTimeout(settleTimer);
    observer?.disconnect();
    observedTargets.clear();
    const rect = bodyEl.getBoundingClientRect();
    if (rect.height > 20) {
      heightCache.set(slotId, Math.round(rect.height));
    }
  });
}

/**
 * Resolves the effective replacement range for a widget. For block widgets
 * (`isBlock === true`), extends `from` back to `line.from` when `[line.from, from)`
 * contains only spaces/tabs (and similarly absorbs trailing whitespace on the
 * closing line), eliminating residual empty `.cm-line` gaps above indented
 * block components inside lists.
 */
export function resolveBlockWidgetSpan(
  doc: Text,
  from: number,
  to: number,
  isBlock: boolean,
): { from: number; to: number } {
  const docLen = doc.length;
  let resolvedFrom = Math.max(0, Math.min(from, docLen));
  let resolvedTo = Math.max(resolvedFrom, Math.min(to, docLen));
  if (!isBlock || resolvedTo <= resolvedFrom) {
    return { from: resolvedFrom, to: resolvedTo };
  }

  const startLine = doc.lineAt(resolvedFrom);
  if (
    resolvedFrom > startLine.from &&
    /^[ \t]+$/.test(doc.sliceString(startLine.from, resolvedFrom))
  ) {
    resolvedFrom = startLine.from;
  }

  const endLine = doc.lineAt(resolvedTo);
  if (
    resolvedTo < endLine.to &&
    /^[ \t]+$/.test(doc.sliceString(resolvedTo, endLine.to))
  ) {
    resolvedTo = endLine.to;
  }

  return { from: resolvedFrom, to: resolvedTo };
}

function getRelTopForPos(view: EditorView, pos: number): number {
  const clamped = Math.max(0, Math.min(pos, view.state.doc.length));
  const coords = view.coordsAtPos(clamped);
  if (coords) {
    return coords.top - view.scrollDOM.getBoundingClientRect().top;
  }
  return view.lineBlockAt(clamped).top - view.scrollDOM.scrollTop;
}

function getActiveBlockSlots(
  state: EditorState,
  widgets: TrackedWidget[],
): number[] {
  const focused = state.field(focusField);
  const active: number[] = [];
  for (const w of widgets) {
    if (!w.isBlock || w.kind === "table") continue;
    const span = resolveBlockWidgetSpan(state.doc, w.from, w.to, w.isBlock);
    if (span.to <= span.from) continue;
    if (isRangeTouched(state, focused, span.from, span.to)) {
      active.push(w.slotId);
    }
  }
  return active;
}

function sameSlotList(a: readonly number[], b: readonly number[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

class CheckboxWidget extends WidgetType {
  constructor(private readonly checked: boolean) {
    super();
  }

  toDOM(view: EditorView): HTMLElement {
    const input = document.createElement("input");
    input.type = "checkbox";
    input.className = "cm-notist-checkbox";
    input.checked = this.checked;
    input.addEventListener("mousedown", (e) => {
      e.preventDefault();
    });
    input.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      const pos = view.posAtDOM(input);
      const current = view.state.doc.sliceString(pos, pos + 3);
      if (current === "[ ]" || current === "[x]" || current === "[X]") {
        const next = this.checked ? "[ ]" : "[x]";
        view.dispatch({
          changes: { from: pos, to: pos + 3, insert: next },
        });
      }
    });
    return input;
  }

  eq(other: CheckboxWidget): boolean {
    return other.checked === this.checked;
  }

  ignoreEvent(): boolean {
    return true;
  }
}

class HorizontalRuleWidget extends WidgetType {
  toDOM(): HTMLElement {
    const hr = document.createElement("hr");
    hr.className = "cm-notist-hr";
    return hr;
  }
  eq(): boolean {
    return true;
  }
}

const NOTIST_CODE_ICON_SVG = `<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="5.5 4.5 2 8 5.5 11.5"/><polyline points="10.5 4.5 14 8 10.5 11.5"/><line x1="9" y1="3" x2="7" y2="13"/></svg>`;

const INTERACTIVE_ELEMENT_SELECTOR =
  "a, button, input, select, textarea, summary, label, video, audio, [role='button'], [data-interactive]";

/**
 * Checks `event.composedPath()` so interactive elements inside Web Component
 * Shadow DOMs (where `event.target` is retargeted to the host element) are
 * detected accurately.
 */
export function eventTargetsInteractiveControl(e: Event): boolean {
  const matchesInteractive = (node: unknown): boolean => {
    if (!node || typeof node !== "object") return false;
    const el = node as Element;
    if (typeof el.matches === "function") {
      return el.matches(INTERACTIVE_ELEMENT_SELECTOR);
    }
    return false;
  };
  const path = typeof e.composedPath === "function" ? e.composedPath() : [];
  if (path.length > 0) {
    for (const node of path) {
      if (matchesInteractive(node)) return true;
    }
    return false;
  }
  const target = e.target as Element | null;
  if (!target) return false;
  if (typeof target.closest === "function") {
    return Boolean(target.closest(INTERACTIVE_ELEMENT_SELECTOR));
  }
  return matchesInteractive(target);
}

const NOTIST_SOURCE_MAP_ATTRS = [
  "data-notist-line",
  "data-notist-line-end",
  "data-notist-start",
  "data-notist-end",
  "notist-text",
] as const;

function htmlContainsMediaElement(html: string): boolean {
  if (/<(?:video|audio)\b/i.test(html)) return true;
  const imgRe = /<img\b[^>]*\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;
  let match: RegExpExecArray | null;
  while ((match = imgRe.exec(html)) !== null) {
    const src = match[1] ?? match[2] ?? "";
    if (src && isAudioPath(src)) return true;
  }
  return false;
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
    for (const attr of NOTIST_SOURCE_MAP_ATTRS) {
      const val = img.getAttribute(attr);
      if (val !== null) audio.setAttribute(attr, val);
    }
    img.parentNode.replaceChild(audio, img);
  }
}

function formatMissingMediaFallbackText(media: Element): string {
  const kind = media.tagName.toLowerCase() === "audio" ? "audio" : "video";
  const rawSrc =
    media.getAttribute("data-celestite-asset-src") ??
    media.getAttribute("data-src") ??
    media.getAttribute("src") ??
    media.querySelector?.("source")?.getAttribute("src") ??
    "";
  const alt =
    media.getAttribute("aria-label") ?? media.getAttribute("title") ?? "";
  const cleanSrc = rawSrc.trim() ? stripAssetVersionParam(rawSrc.trim()) : "";
  const label = cleanSrc || "unknown";
  return alt.trim()
    ? `Missing ${kind}: ${alt.trim()} (${label})`
    : `Missing ${kind}: ${label}`;
}

function attachNotistMediaErrorFallbacks(
  container: HTMLElement,
  onAfterReplace?: () => void,
  onAfterRecover?: () => void,
): void {
  const doc = container.ownerDocument ?? document;
  const mediaEls = Array.from(container.querySelectorAll("video, audio"));
  for (const media of mediaEls) {
    const onError = () => {
      if (!media.parentNode) return;
      const fallback = doc.createElement("span");
      fallback.className = "cm-notist-media-fallback";
      fallback.textContent = formatMissingMediaFallbackText(media);
      media.parentNode.replaceChild(fallback, media);
      onAfterReplace?.();

      markAssetElementErrored(media, fallback, (nextUrl) => {
        if (!fallback.parentNode) return;
        const sources = Array.from(media.querySelectorAll("source"));
        if (sources.length > 0) {
          for (const source of sources) {
            source.setAttribute("src", nextUrl);
            if ("src" in source) {
              (source as HTMLSourceElement).src = nextUrl;
            }
          }
        }
        if (media.hasAttribute("src") || sources.length === 0) {
          media.setAttribute("src", nextUrl);
          if ("src" in media) {
            (media as HTMLMediaElement).src = nextUrl;
          }
        }
        fallback.parentNode.replaceChild(media, fallback);
        onAfterRecover?.();
      });
    };
    media.addEventListener("error", onError);
    for (const source of Array.from(media.querySelectorAll("source"))) {
      source.addEventListener("error", onError);
    }
  }
}

function findNotistHrefInEvent(e: Event): string | null {
  const path = typeof e.composedPath === "function" ? e.composedPath() : [];
  for (const node of path) {
    if (node instanceof HTMLAnchorElement) {
      const target = node.getAttribute("data-notist-href");
      if (target) return target;
    }
  }
  const fallback = (e.target as HTMLElement | null)?.closest<HTMLAnchorElement>(
    "a[data-notist-href]",
  );
  return fallback?.getAttribute("data-notist-href") ?? null;
}

export class NotistHtmlWidget extends WidgetType {
  constructor(
    private readonly slotId: number,
    private readonly kind: WidgetSlotKind,
    private readonly html: string,
    private readonly isBlock: boolean,
    private readonly heightCache: Map<number, number>,
    private readonly onBeforeEnter?: (pos: number, relTop: number) => void,
    private readonly onNavigate?: (target: string) => void,
    readonly listDepth = 0,
  ) {
    super();
  }

  private get isInteractiveBlock(): boolean {
    return this.isBlock && this.kind === "notist-block-expr";
  }

  private get hasMediaElement(): boolean {
    return htmlContainsMediaElement(this.html);
  }

  get estimatedHeight(): number {
    if (!this.isBlock) return -1;
    const cached = this.heightCache.get(this.slotId);
    return cached && cached > 0 ? cached + 8 : -1;
  }

  eq(other: NotistHtmlWidget): boolean {
    // Keep DOM & Web Component instances alive whenever rendered HTML is unchanged.
    return (
      this.slotId === other.slotId &&
      this.kind === other.kind &&
      this.html === other.html &&
      this.isBlock === other.isBlock &&
      this.listDepth === other.listDepth
    );
  }

  toDOM(view: EditorView): HTMLElement {
    if (this.isBlock) {
      // Outer wrapper uses padding instead of vertical margin so CM6's
      // `getBoundingClientRect().height` height map includes vertical spacing.
      const wrap = document.createElement("div");
      wrap.className = "cm-notist-block-wrap";
      if (this.listDepth > 0) {
        wrap.style.setProperty("--list-depth", String(this.listDepth));
      }

      const el = document.createElement("div");
      const widgetClasses = ["cm-notist-block-widget"];
      if (this.isInteractiveBlock) {
        widgetClasses.push("cm-notist-block-interactive");
      }
      if (this.kind === "math-block") {
        widgetClasses.push("cm-notist-block-math");
      }
      el.className = widgetClasses.join(" ");

      const enterSourceMode = () => {
        const pos = view.posAtDOM(wrap);
        const relTop =
          wrap.getBoundingClientRect().top -
          view.scrollDOM.getBoundingClientRect().top;
        this.onBeforeEnter?.(pos, relTop);
        view.dispatch({
          selection: { anchor: pos },
          effects: setFocusEffect.of(true),
          scrollIntoView: false,
        });
        view.contentDOM.focus({ preventScroll: true });
      };

      const toolbar = document.createElement("div");
      toolbar.className = "cm-notist-block-toolbar";

      const sourceBtn = document.createElement("button");
      sourceBtn.type = "button";
      sourceBtn.className = "cm-notist-block-action";
      sourceBtn.title = "Edit Notist source";
      sourceBtn.innerHTML = NOTIST_CODE_ICON_SVG;
      sourceBtn.addEventListener("mousedown", (e) => {
        e.preventDefault();
        e.stopPropagation();
      });
      sourceBtn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        enterSourceMode();
      });
      toolbar.appendChild(sourceBtn);
      el.appendChild(toolbar);

      const body = document.createElement("div");
      body.className = "cm-notist-block-body";
      body.innerHTML = this.html;
      upgradeNotistAudioImages(body);
      let widgetDisposed = false;
      const pendingCodeTargets: Array<{
        codeEl: HTMLElement;
        lang: string;
        text: string;
        key: string;
      }> = [];
      for (const pre of Array.from(body.querySelectorAll("pre"))) {
        const lang = extractCodeBlockLanguage(pre);
        const codeEl = pre.querySelector("code");
        if (
          !lang ||
          !codeEl ||
          codeEl.childElementCount > 0 ||
          !resolveCodeBlockLanguage(lang)
        ) {
          continue;
        }
        const text = codeEl.textContent ?? "";
        if (!text) continue;
        const key = makeCodeHighlightKey(lang, text);
        const cached = codeHighlightCache.get(key);
        if (cached !== undefined) {
          codeEl.innerHTML = cached;
        } else {
          pendingCodeTargets.push({ codeEl, lang, text, key });
        }
      }
      if (pendingCodeTargets.length > 0) {
        void highlightCodeBlocks(
          pendingCodeTargets.map((t) => ({ lang: t.lang, text: t.text })),
        ).then((htmlByKey) => {
          if (widgetDisposed) return;
          for (const t of pendingCodeTargets) {
            if (!t.codeEl.isConnected || t.codeEl.childElementCount > 0) {
              continue;
            }
            const highlighted = htmlByKey[t.key];
            if (highlighted) {
              t.codeEl.innerHTML = highlighted;
            }
          }
        });
      }
      addWidgetCleanup(wrap, () => {
        widgetDisposed = true;
      });
      const syncBlockAudioClass = () => {
        const hasAudioOnly =
          Boolean(body.querySelector("audio")) && !body.querySelector("video");
        if (hasAudioOnly) {
          el.classList.add("cm-notist-block-audio");
        } else {
          el.classList.remove("cm-notist-block-audio");
        }
      };
      syncBlockAudioClass();
      attachNotistMediaErrorFallbacks(
        body,
        syncBlockAudioClass,
        syncBlockAudioClass,
      );
      addWidgetCleanup(wrap, bindAssetContainer(body));
      el.appendChild(body);
      wrap.appendChild(el);

      attachWidgetHeightCache(wrap, body, this.slotId, this.heightCache, el);

      body.addEventListener("click", (e) => {
        const target = findNotistHrefInEvent(e);
        if (target) {
          e.preventDefault();
          e.stopPropagation();
          this.onNavigate?.(target);
        }
      });

      // Block-level Notist expressions (`#fn(...)`, Web Components) leave body
      // pointer events untouched so users can click, drag, and select text
      // freely; source editing is entered via the top-right `</>` button or
      // keyboard arrow navigation. Static blocks (e.g. MathBlock) still open
      // on direct click as well.
      if (!this.isInteractiveBlock) {
        body.addEventListener("mousedown", (e) => {
          if (eventTargetsInteractiveControl(e)) return;
          e.preventDefault();
          enterSourceMode();
        });
      }

      return wrap;
    }

    const el = document.createElement("span");
    el.className = "cm-notist-inline-widget";
    el.innerHTML = this.html;
    upgradeNotistAudioImages(el);

    const enterInlineSourceMode = () => {
      const pos = view.posAtDOM(el);
      view.dispatch({
        selection: { anchor: pos },
        effects: setFocusEffect.of(true),
        scrollIntoView: false,
      });
      view.contentDOM.focus({ preventScroll: true });
    };

    const hasInlineMedia = Boolean(el.querySelector("video, audio"));
    if (hasInlineMedia) {
      el.classList.add("cm-notist-inline-media");
      const syncInlineAudioClass = () => {
        const hasAudioOnly =
          Boolean(el.querySelector("audio")) && !el.querySelector("video");
        if (hasAudioOnly) {
          el.classList.add("cm-notist-inline-audio");
        } else {
          el.classList.remove("cm-notist-inline-audio");
        }
      };
      syncInlineAudioClass();

      const toolbar = document.createElement("span");
      toolbar.className = "cm-notist-media-toolbar";

      const sourceBtn = document.createElement("button");
      sourceBtn.type = "button";
      sourceBtn.className = "cm-notist-block-action";
      sourceBtn.title = "Edit Notist source";
      sourceBtn.setAttribute("aria-label", "Edit Notist source");
      sourceBtn.innerHTML = NOTIST_CODE_ICON_SVG;
      sourceBtn.addEventListener("mousedown", (e) => {
        e.preventDefault();
        e.stopPropagation();
      });
      sourceBtn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        enterInlineSourceMode();
      });
      toolbar.appendChild(sourceBtn);
      el.appendChild(toolbar);

      attachNotistMediaErrorFallbacks(
        el,
        () => {
          if (!el.querySelector("video, audio")) {
            toolbar.remove();
            el.classList.remove("cm-notist-inline-media");
            el.classList.remove("cm-notist-inline-audio");
          } else {
            syncInlineAudioClass();
          }
        },
        () => {
          if (el.querySelector("video, audio")) {
            el.classList.add("cm-notist-inline-media");
            syncInlineAudioClass();
            if (!toolbar.parentNode) {
              el.appendChild(toolbar);
            }
          }
        },
      );
    } else {
      attachNotistMediaErrorFallbacks(el);
    }

    addWidgetCleanup(el, bindAssetContainer(el));

    el.addEventListener("click", (e) => {
      const target = findNotistHrefInEvent(e);
      if (target) {
        e.preventDefault();
        e.stopPropagation();
        this.onNavigate?.(target);
      }
    });

    el.addEventListener("mousedown", (e) => {
      if (eventTargetsInteractiveControl(e)) return;
      e.preventDefault();
      enterInlineSourceMode();
    });

    return el;
  }

  destroy(dom: HTMLElement): void {
    widgetCleanups.get(dom)?.();
    widgetCleanups.delete(dom);
  }

  ignoreEvent(event: Event): boolean {
    if (this.isInteractiveBlock || this.hasMediaElement) {
      return true;
    }
    if (eventTargetsInteractiveControl(event)) {
      return true;
    }
    return event.type !== "mousedown";
  }
}

class NotistErrorWidget extends WidgetType {
  constructor(
    private readonly message: string,
    private readonly isBlock: boolean,
    private readonly onBeforeEnter?: (pos: number, relTop: number) => void,
    readonly listDepth = 0,
  ) {
    super();
  }

  eq(other: NotistErrorWidget): boolean {
    return (
      this.message === other.message &&
      this.isBlock === other.isBlock &&
      this.listDepth === other.listDepth
    );
  }

  toDOM(view: EditorView): HTMLElement {
    const el = document.createElement(this.isBlock ? "div" : "span");
    el.className = this.isBlock
      ? "cm-notist-widget-error cm-notist-widget-error-block"
      : "cm-notist-widget-error cm-notist-widget-error-inline";
    el.textContent = this.message;

    const root = this.isBlock
      ? (() => {
          const wrap = document.createElement("div");
          wrap.className = "cm-notist-widget-error-wrap";
          if (this.listDepth > 0) {
            wrap.style.setProperty("--list-depth", String(this.listDepth));
          }
          wrap.appendChild(el);
          return wrap;
        })()
      : el;

    el.addEventListener("mousedown", (e) => {
      e.preventDefault();
      const pos = view.posAtDOM(root);
      if (this.isBlock) {
        const relTop =
          root.getBoundingClientRect().top -
          view.scrollDOM.getBoundingClientRect().top;
        this.onBeforeEnter?.(pos, relTop);
      }
      view.dispatch({
        selection: { anchor: pos },
        effects: setFocusEffect.of(true),
        scrollIntoView: false,
      });
      view.contentDOM.focus({ preventScroll: true });
    });
    return root;
  }

  ignoreEvent(event: Event): boolean {
    return event.type !== "mousedown";
  }
}

/**
 * Live preview tray attached directly below an active block widget while the
 * user edits its source code inside CodeMirror 6.
 */
class NotistLivePreviewTrayWidget extends WidgetType {
  constructor(
    private readonly slotId: number,
    private readonly html: string | null,
    private readonly error: string | null,
    private readonly stale: boolean,
    private readonly heightCache: Map<number, number>,
    private readonly onExitSource?: (view: EditorView) => void,
    private readonly onNavigate?: (target: string) => void,
    readonly listDepth = 0,
  ) {
    super();
  }

  get estimatedHeight(): number {
    const cached = this.heightCache.get(this.slotId);
    return cached && cached > 0 ? cached + 54 : -1;
  }

  eq(other: NotistLivePreviewTrayWidget): boolean {
    return (
      this.slotId === other.slotId &&
      this.html === other.html &&
      this.error === other.error &&
      this.stale === other.stale &&
      this.listDepth === other.listDepth
    );
  }

  toDOM(view: EditorView): HTMLElement {
    const wrap = document.createElement("div");
    wrap.className = "cm-notist-preview-tray-wrap";
    if (this.listDepth > 0) {
      wrap.style.setProperty("--list-depth", String(this.listDepth));
    }

    const tray = document.createElement("div");
    tray.className = this.stale
      ? "cm-notist-preview-tray cm-notist-preview-tray-stale"
      : "cm-notist-preview-tray";

    const header = document.createElement("div");
    header.className = "cm-notist-preview-tray-header";

    const title = document.createElement("span");
    title.textContent = this.stale
      ? "Live Preview · updating…"
      : "Live Preview";
    header.appendChild(title);

    if (this.onExitSource) {
      const doneBtn = document.createElement("button");
      doneBtn.type = "button";
      doneBtn.className = "cm-notist-preview-tray-done";
      doneBtn.textContent = "Done";
      doneBtn.title = "Finish editing source (Esc)";
      doneBtn.addEventListener("mousedown", (e) => {
        e.preventDefault();
        e.stopPropagation();
      });
      doneBtn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        this.onExitSource?.(view);
      });
      header.appendChild(doneBtn);
    }

    tray.appendChild(header);

    if (this.error) {
      const errEl = document.createElement("div");
      errEl.className = "cm-notist-preview-tray-error";
      errEl.textContent = this.error;
      tray.appendChild(errEl);
    }

    if (this.html) {
      const body = document.createElement("div");
      body.className = "cm-notist-preview-tray-body";
      body.innerHTML = this.html;
      upgradeNotistAudioImages(body);
      attachNotistMediaErrorFallbacks(body);
      addWidgetCleanup(wrap, bindAssetContainer(body));
      attachWidgetHeightCache(wrap, body, this.slotId, this.heightCache);
      body.addEventListener("click", (e) => {
        const target = findNotistHrefInEvent(e);
        if (target) {
          e.preventDefault();
          e.stopPropagation();
          this.onNavigate?.(target);
        }
      });
      tray.appendChild(body);
    }

    wrap.appendChild(tray);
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

const hideDeco = Decoration.replace({});
const hideBlockDeco = Decoration.replace({ block: true });
const bulletDecos = [
  Decoration.replace({ widget: new ListBulletWidget(0) }),
  Decoration.replace({ widget: new ListBulletWidget(1) }),
  Decoration.replace({ widget: new ListBulletWidget(2) }),
] as const;
const hrDeco = Decoration.replace({ widget: new HorizontalRuleWidget() });

function mapRange(changes: ChangeDesc, r: Utf16Range): Utf16Range {
  const from = changes.mapPos(r.from, 1);
  const to = Math.max(from, changes.mapPos(r.to, -1));
  return { from, to };
}

function mapDecor(changes: ChangeDesc, d: EditorDecor): EditorDecor {
  const span = mapRange(changes, d.span);
  const markers = d.markers.map((m) => mapRange(changes, m));
  const content = d.content ? mapRange(changes, d.content) : null;
  let kind = d.kind;
  if (typeof kind === "object" && kind !== null) {
    if (kind.type === "quote") {
      kind = {
        type: "quote",
        line_markers: kind.line_markers.map((m) => mapRange(changes, m)),
      };
    } else if (kind.type === "list-item") {
      kind = {
        ...kind,
        marker: mapRange(changes, kind.marker),
        checkbox: kind.checkbox
          ? {
              checked: kind.checkbox.checked,
              span: mapRange(changes, kind.checkbox.span),
            }
          : null,
      };
    } else if (kind.type === "code-block") {
      kind = {
        ...kind,
        open_fence: mapRange(changes, kind.open_fence),
        close_fence: kind.close_fence
          ? mapRange(changes, kind.close_fence)
          : null,
        info_span: kind.info_span ? mapRange(changes, kind.info_span) : null,
      };
    }
  }
  return { kind, span, markers, content };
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

function isLineTouched(
  state: EditorState,
  focused: boolean,
  pos: number,
): boolean {
  if (!focused) return false;
  const clamped = Math.max(0, Math.min(pos, state.doc.length));
  const line = state.doc.lineAt(clamped);
  return isRangeTouched(state, focused, line.from, line.to);
}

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

/**
 * Computes the visual list nesting depth for a `notist-attr` block at `[from, to]`.
 * Only counts enclosing `list-item` ancestors whose marker strictly precedes `from`,
 * so a leading `@Attr` attached immediately above a list item (even when that item's
 * LSP span includes the leading `@Attr`) inherits the item's own depth rather than
 * double-counting itself.
 */
function computeNotistAttrListDepth(
  doc: Text,
  listItems: readonly NotistListItemSpan[],
  from: number,
  to: number,
): number {
  if (listItems.length === 0) return 0;
  let effectiveTo = to;
  while (effectiveTo > from) {
    const ch = doc.sliceString(effectiveTo - 1, effectiveTo);
    if (ch === "\n" || ch === "\r") {
      effectiveTo -= 1;
    } else {
      break;
    }
  }
  let depth = 0;
  for (const item of listItems) {
    if (
      item.markerFrom < from &&
      item.spanFrom <= from &&
      effectiveTo <= item.spanTo
    ) {
      depth += 1;
    }
  }
  return depth;
}

export function buildNotistDecorSet(
  state: EditorState,
  decors: readonly EditorDecor[],
  focused: boolean,
): DecorationSet {
  const doc = state.doc;
  const docLen = doc.length;
  const pending: PendingDeco[] = [];

  const clamp = (n: number) => Math.max(0, Math.min(n, docLen));

  const addMark = (
    from: number,
    to: number,
    cls: string,
    attributes?: Record<string, string>,
  ) => {
    const f = clamp(from);
    const t = clamp(to);
    if (t <= f) return;
    pending.push({
      from: f,
      to: t,
      deco: Decoration.mark({ class: cls, attributes }),
    });
  };

  const addLine = (
    pos: number,
    cls: string,
    attributes?: Record<string, string>,
  ) => {
    const line = doc.lineAt(clamp(pos));
    pending.push({
      from: line.from,
      to: line.from,
      deco: Decoration.line({ class: cls, attributes }),
    });
  };

  const addReplace = (from: number, to: number, deco: Decoration) => {
    const f = clamp(from);
    const t = clamp(to);
    if (t <= f) return;
    pending.push({ from: f, to: t, deco, isReplace: true });
  };

  // Collect LSP comment decors and enclosing non-comment spans so local
  // `%% ... %%` fallback stays silent inside Notist code/attrs/widgets while
  // seamlessly handling comments before and after LSP comment support.
  const lspComments: CommentDecorInput[] = [];
  const excludedSpans: CommentSpan[] = [];
  for (const d of decors) {
    const from = clamp(d.span.from);
    const to = clamp(d.span.to);
    if (to <= from) continue;
    if (isLspCommentDecorKind(d.kind)) {
      lspComments.push({
        from,
        to,
        markers: d.markers,
        isBlock:
          typeof d.kind === "object" &&
          d.kind !== null &&
          "is_block" in d.kind &&
          typeof d.kind.is_block === "boolean"
            ? d.kind.is_block
            : undefined,
      });
    } else if (
      typeof d.kind === "object" &&
      d.kind !== null &&
      (d.kind.type === "code-block" ||
        d.kind.type === "inline-code" ||
        d.kind.type === "widget-slot" ||
        d.kind.type === "notist-import" ||
        d.kind.type === "notist-attr")
    ) {
      excludedSpans.push({ from, to });
    }
  }

  const comments = resolveCommentDecorItems(doc, lspComments, excludedSpans);
  for (const c of comments) {
    const touchFrom = c.isBlock ? c.blockFrom : c.from;
    const touchTo = c.isBlock ? c.blockTo : c.to;
    const active = isRangeTouched(state, focused, touchFrom, touchTo);
    if (!active) {
      if (c.isBlock) {
        addReplace(c.blockFrom, c.blockTo, hideBlockDeco);
      } else {
        addReplace(c.from, c.to, hideDeco);
      }
    } else {
      addMark(c.from, c.to, "cm-md-comment");
      for (const m of c.markers) {
        addMark(m.from, m.to, "cm-md-comment-marker");
      }
    }
  }

  const listItems = extractNotistListItems(doc, decors);
  const listItemByDecor = new Map(
    listItems.map((it) => [it.decor, it] as const),
  );
  const listItemLineSet = new Set(listItems.map((it) => it.startLine));
  const excludedContLines = new Set<number>();

  for (const d of decors) {
    if (typeof d.kind !== "object" || d.kind === null) continue;
    const from = clamp(d.span.from);
    const to = clamp(d.span.to);
    if (to < from) continue;
    if (
      d.kind.type === "code-block" ||
      d.kind.type === "quote" ||
      (d.kind.type === "widget-slot" && d.kind.is_block)
    ) {
      const startLn = doc.lineAt(from).number;
      const endPos = to > from ? to - 1 : from;
      const endLn = doc.lineAt(endPos).number;
      for (let ln = startLn; ln <= endLn; ln++) {
        excludedContLines.add(ln);
      }
    } else if (d.kind.type === "notist-attr") {
      const startLn = doc.lineAt(from).number;
      const endPos = to > from ? to - 1 : from;
      const endLn = doc.lineAt(endPos).number;
      const isBlockAttr =
        d.kind.is_doc ||
        endLn > startLn ||
        (from === doc.line(startLn).from && to >= doc.line(endLn).to);
      if (isBlockAttr) {
        for (let ln = startLn; ln <= endLn; ln++) {
          excludedContLines.add(ln);
        }
      }
    }
  }

  for (const d of decors) {
    if (isLspCommentDecorKind(d.kind)) continue;
    if (typeof d.kind !== "object" || d.kind === null) continue;

    const from = clamp(d.span.from);
    const to = clamp(d.span.to);
    if (to < from) continue;
    if (comments.length > 0 && isRangeInsideComments(comments, from, to)) {
      continue;
    }

    switch (d.kind.type) {
      case "heading": {
        addLine(from, `cm-notist-heading cm-notist-h${d.kind.level}`);
        const active = isLineTouched(state, focused, from);
        for (const m of d.markers) {
          if (!active) addReplace(m.from, m.to, hideDeco);
          else addMark(m.from, m.to, "cm-notist-syntax");
        }
        break;
      }
      case "strong":
      case "emph":
      case "strike":
      case "underline":
      case "inline-code": {
        const cls =
          d.kind.type === "strong"
            ? "cm-notist-strong"
            : d.kind.type === "emph"
              ? "cm-notist-em"
              : d.kind.type === "strike"
                ? "cm-notist-strike"
                : d.kind.type === "underline"
                  ? "cm-notist-underline"
                  : "cm-notist-inline-code";
        const active = isRangeTouched(state, focused, from, to);
        addMark(from, to, cls);
        for (const m of d.markers) {
          if (!active) addReplace(m.from, m.to, hideDeco);
          else addMark(m.from, m.to, "cm-notist-syntax");
        }
        break;
      }
      case "link": {
        const active = isRangeTouched(state, focused, from, to);
        const attributes = { "data-celestite-link": d.kind.target };
        if (!active && d.content) {
          for (const m of d.markers) {
            addReplace(m.from, m.to, hideDeco);
          }
          addMark(
            d.content.from,
            d.content.to,
            d.kind.wiki
              ? "cm-notist-link cm-notist-wikilink"
              : "cm-notist-link",
            attributes,
          );
        } else {
          addMark(from, to, "cm-notist-link-raw", attributes);
        }
        break;
      }
      case "quote": {
        const startLine = doc.lineAt(from).number;
        const endLine = doc.lineAt(to).number;
        for (let ln = startLine; ln <= endLine; ln++) {
          addLine(doc.line(ln).from, "cm-notist-blockquote");
        }
        for (const m of d.kind.line_markers) {
          if (
            comments.length > 0 &&
            isRangeInsideComments(comments, m.from, m.to)
          ) {
            continue;
          }
          if (!isLineTouched(state, focused, m.from)) {
            addReplace(m.from, m.to, hideDeco);
          } else {
            addMark(m.from, m.to, "cm-notist-syntax");
          }
        }
        break;
      }
      case "list-item": {
        const marker = d.kind.marker;
        const itemInfo = listItemByDecor.get(d);
        const depth = itemInfo?.depth ?? 0;
        const markerLine = doc.lineAt(clamp(marker.from));
        const lineActive = isLineTouched(state, focused, marker.from);
        const leadingText = doc.sliceString(
          markerLine.from,
          clamp(marker.from),
        );
        const hasLeadingWs =
          marker.from > markerLine.from && /^[ \t]+$/.test(leadingText);
        const leadingVisualSpaces = hasLeadingWs
          ? measureVisualSpaces(leadingText, state.tabSize)
          : 0;
        const hasSpaceAfterMarker =
          doc.sliceString(clamp(marker.to), clamp(marker.to + 1)) === " ";
        const markerEnd = hasSpaceAfterMarker ? marker.to + 1 : marker.to;
        const markerMonoLen = Math.max(
          0,
          clamp(marker.to) - clamp(marker.from),
        );

        addLine(markerLine.from, "cm-list-line", {
          style: `--list-depth: ${depth}`,
        });

        if (d.kind.checkbox) {
          const cb = d.kind.checkbox;
          if (!lineActive) {
            const hideStart = hasLeadingWs ? markerLine.from : marker.from;
            addReplace(hideStart, markerEnd, hideDeco);
            addReplace(
              cb.span.from,
              cb.span.to,
              Decoration.replace({ widget: new CheckboxWidget(cb.checked) }),
            );
            if (cb.checked) {
              const line = doc.lineAt(clamp(cb.span.from));
              if (line.to > clamp(cb.span.to) + 1) {
                addMark(cb.span.to + 1, line.to, "cm-notist-task-done");
              }
            }
          } else {
            const wsBetween = doc.sliceString(
              clamp(marker.to),
              clamp(cb.span.from),
            );
            const hasSpaceAfterCb =
              doc.sliceString(clamp(cb.span.to), clamp(cb.span.to + 1)) === " ";
            const cbMonoLen = Math.max(
              0,
              clamp(cb.span.to) - clamp(cb.span.from),
            );
            const prefixSpaces =
              leadingVisualSpaces +
              measureVisualSpaces(wsBetween, state.tabSize) +
              (hasSpaceAfterCb ? 1 : 0);
            const prefixMono = markerMonoLen + cbMonoLen;
            addLine(markerLine.from, "cm-list-line-prefix", {
              style: formatListPrefixStyle(prefixSpaces, prefixMono),
            });
            addMark(marker.from, marker.to, "cm-notist-syntax");
            addMark(cb.span.from, cb.span.to, "cm-notist-syntax");
          }
        } else if (!d.kind.ordered) {
          if (!lineActive) {
            if (hasLeadingWs) {
              addReplace(markerLine.from, marker.from, hideDeco);
            }
            addReplace(marker.from, markerEnd, bulletDecos[depth % 3]!);
          } else {
            const prefixSpaces =
              leadingVisualSpaces + (hasSpaceAfterMarker ? 1 : 0);
            addLine(markerLine.from, "cm-list-line-prefix", {
              style: formatListPrefixStyle(prefixSpaces, markerMonoLen),
            });
            addMark(marker.from, marker.to, "cm-notist-syntax");
          }
        } else {
          if (!lineActive && hasLeadingWs) {
            addReplace(markerLine.from, marker.from, hideDeco);
          }
          const prefixSpaces =
            (lineActive ? leadingVisualSpaces : 0) +
            (hasSpaceAfterMarker ? 1 : 0);
          addLine(markerLine.from, "cm-list-line-prefix", {
            style: formatListPrefixStyle(prefixSpaces, markerMonoLen),
          });
          addMark(marker.from, marker.to, "cm-notist-syntax");
        }
        break;
      }
      case "code-block": {
        if (isMermaidInfoString(d.kind.lang) && d.kind.close_fence !== null) {
          // Closed Mermaid fenced blocks are rendered by `mermaidPreview`.
          break;
        }
        const startLine = doc.lineAt(from).number;
        const endLine = doc.lineAt(to).number;
        for (let ln = startLine; ln <= endLine; ln++) {
          const lineObj = doc.line(ln);
          const classes = ["cm-notist-codeblock"];
          if (ln === startLine) classes.push("cm-notist-codeblock-start");
          if (ln === endLine) classes.push("cm-notist-codeblock-end");
          addLine(lineObj.from, classes.join(" "));
        }
        if (d.kind.open_fence.to > d.kind.open_fence.from) {
          addMark(
            d.kind.open_fence.from,
            d.kind.open_fence.to,
            "cm-notist-syntax",
          );
        }
        if (
          d.kind.close_fence &&
          d.kind.close_fence.to > d.kind.close_fence.from
        ) {
          addMark(
            d.kind.close_fence.from,
            d.kind.close_fence.to,
            "cm-notist-syntax",
          );
        }
        break;
      }
      case "divider": {
        if (!isLineTouched(state, focused, from)) {
          addReplace(from, to, hrDeco);
        } else {
          addMark(from, to, "cm-notist-syntax");
        }
        break;
      }
      case "notist-import": {
        addLine(from, "cm-notist-directive-line");
        addMark(from, to, "cm-notist-directive");
        break;
      }
      case "notist-attr": {
        const startLine = doc.lineAt(from).number;
        const endPos = to > from ? to - 1 : from;
        const endLine = doc.lineAt(endPos).number;
        const isBlockAttr =
          d.kind.is_doc ||
          endLine > startLine ||
          (from === doc.line(startLine).from && to >= doc.line(endLine).to);

        if (isBlockAttr) {
          const attrListDepth = d.kind.is_doc
            ? 0
            : computeNotistAttrListDepth(doc, listItems, from, to);
          const depthAttr =
            attrListDepth > 0
              ? { style: `--list-depth: ${attrListDepth}` }
              : undefined;
          for (let ln = startLine; ln <= endLine; ln++) {
            const lineObj = doc.line(ln);
            const classes = ["cm-notist-attr-block"];
            if (d.kind.is_doc) classes.push("cm-notist-attr-doc");
            if (ln === startLine) classes.push("cm-notist-attr-block-start");
            if (ln === endLine) classes.push("cm-notist-attr-block-end");
            addLine(lineObj.from, classes.join(" "), depthAttr);
          }
        } else {
          const active = isRangeTouched(state, focused, from, to);
          addMark(
            from,
            to,
            active ? "cm-notist-attr-inline" : "cm-notist-attr-badge",
          );
        }
        break;
      }
      case "comment":
      case "widget-slot":
        // Handled above / by `widgetField`
        break;
    }
  }

  // Apply aligned continuation indentation (`.cm-list-cont-line`) to lines
  // inside enclosing `list-item` spans that are not list-marker lines or block
  // containers (e.g. continuation paragraphs, standalone `![alt](url)` images).
  if (listItems.length > 0) {
    const contDepthByLine = new Map<number, number>();
    for (const item of listItems) {
      for (let ln = item.startLine + 1; ln <= item.endLine; ln++) {
        if (listItemLineSet.has(ln) || excludedContLines.has(ln)) continue;
        contDepthByLine.set(ln, (contDepthByLine.get(ln) ?? 0) + 1);
      }
    }

    for (const [ln, contDepth] of contDepthByLine) {
      if (ln < 1 || ln > doc.lines) continue;
      const line = doc.line(ln);
      if (line.text.trim().length === 0) continue;
      if (
        comments.length > 0 &&
        isRangeInsideComments(comments, line.from, line.to)
      ) {
        continue;
      }
      addLine(line.from, "cm-list-cont-line", {
        style: `--list-cont-depth: ${contDepth}`,
      });
      const { length: wsLen } = measureIndentColumns(line.text);
      if (wsLen > 0) {
        if (!isLineTouched(state, focused, line.from)) {
          addReplace(line.from, line.from + wsLen, hideDeco);
        } else {
          const visualSpaces = measureVisualSpaces(
            line.text.slice(0, wsLen),
            state.tabSize,
          );
          addLine(line.from, "cm-list-cont-line-active", {
            style: formatListContIndentStyle(visualSpaces),
          });
        }
      }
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
}

export function buildNotistWidgetDecorSet(
  state: EditorState,
  widgets: readonly TrackedWidget[],
  decors: readonly EditorDecor[],
  focused: boolean,
  heightCache: Map<number, number>,
  onBeforeEnterBlock: (pos: number, relTop: number) => void,
  onExitBlockSource: (view: EditorView) => void,
  onNavigate?: (target: string) => void,
): DecorationSet {
  const doc = state.doc;
  const docLen = doc.length;
  const comments = findMarkdownComments(doc);
  const pending: PendingDeco[] = [];

  for (const w of widgets) {
    // GFM Pipe Tables are rendered & edited in-place by `tablePreview`
    // (direct-manipulation structural control with `</>` source escape hatch).
    if (w.kind === "table") continue;
    const rawFrom = Math.max(0, Math.min(w.from, docLen));
    const rawTo = Math.max(rawFrom, Math.min(w.to, docLen));
    if (rawTo <= rawFrom) continue;
    if (
      comments.length > 0 &&
      isRangeInsideComments(comments, rawFrom, rawTo)
    ) {
      continue;
    }

    const span = resolveBlockWidgetSpan(doc, rawFrom, rawTo, w.isBlock);
    const replaceFrom = span.from;
    const replaceTo = span.to;
    const listDepth = w.isBlock
      ? computeNotistListDepthAtRange(doc, decors, rawFrom, rawTo)
      : 0;
    const active = isRangeTouched(state, focused, replaceFrom, replaceTo);

    if (!active) {
      if (w.html !== null) {
        pending.push({
          from: replaceFrom,
          to: replaceTo,
          isReplace: true,
          deco: Decoration.replace({
            widget: new NotistHtmlWidget(
              w.slotId,
              w.kind,
              w.html,
              w.isBlock,
              heightCache,
              onBeforeEnterBlock,
              onNavigate,
              listDepth,
            ),
            block: w.isBlock,
          }),
        });
      } else if (w.error) {
        pending.push({
          from: replaceFrom,
          to: replaceTo,
          isReplace: true,
          deco: Decoration.replace({
            widget: new NotistErrorWidget(
              w.error,
              w.isBlock,
              onBeforeEnterBlock,
              listDepth,
            ),
            block: w.isBlock,
          }),
        });
      }
    } else if (w.isBlock) {
      // Editing inside a block widget: style source lines as a monospace code card
      // seamlessly joined with the live preview tray directly below.
      const hasTray = w.html !== null || w.error !== null;
      const startLine = doc.lineAt(replaceFrom).number;
      const endPos = replaceTo > replaceFrom ? replaceTo - 1 : replaceFrom;
      const endLine = doc.lineAt(endPos).number;
      const depthAttr =
        listDepth > 0 ? { style: `--list-depth: ${listDepth}` } : undefined;

      for (let ln = startLine; ln <= endLine; ln++) {
        const lineObj = doc.line(ln);
        const classes = ["cm-notist-widget-source"];
        if (ln === startLine) classes.push("cm-notist-widget-source-start");
        if (ln === endLine) {
          classes.push("cm-notist-widget-source-end");
          if (!hasTray) classes.push("cm-notist-widget-source-standalone");
        }
        pending.push({
          from: lineObj.from,
          to: lineObj.from,
          deco: Decoration.line({
            class: classes.join(" "),
            attributes: depthAttr,
          }),
        });
      }

      if (hasTray) {
        const lineEnd = doc.line(endLine).to;
        pending.push({
          from: lineEnd,
          to: lineEnd,
          deco: Decoration.widget({
            widget: new NotistLivePreviewTrayWidget(
              w.slotId,
              w.html,
              w.error,
              w.stale,
              heightCache,
              onExitBlockSource,
              onNavigate,
              listDepth,
            ),
            block: true,
            side: 1,
          }),
        });
      }
    } else {
      // Editing inside an inline widget (e.g. inline math / #expr): subtle monospace pill
      pending.push({
        from: rawFrom,
        to: rawTo,
        deco: Decoration.mark({ class: "cm-notist-widget-source-inline" }),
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
}

const notistLivePreviewTheme = EditorView.theme({
  ".cm-notist-heading": {
    fontWeight: "500",
    color: "var(--text-primary)",
    letterSpacing: "-0.02em",
  },
  ".cm-notist-h1": {
    fontSize: "26px",
    lineHeight: "1.32",
    paddingTop: "4px",
    paddingBottom: "8px",
  },
  ".cm-notist-h2": {
    fontSize: "20px",
    lineHeight: "1.4",
    paddingTop: "14px",
    paddingBottom: "4px",
  },
  ".cm-notist-h3": {
    fontSize: "17px",
    lineHeight: "1.45",
    paddingTop: "10px",
    paddingBottom: "2px",
  },
  ".cm-notist-h4, .cm-notist-h5, .cm-notist-h6": {
    fontSize: "15px",
    lineHeight: "1.5",
    paddingTop: "6px",
  },
  ".cm-notist-strong": {
    fontWeight: "600",
  },
  ".cm-notist-em": {
    fontStyle: "italic",
  },
  ".cm-notist-strike": {
    textDecoration: "line-through",
    color: "var(--text-muted)",
  },
  ".cm-notist-underline": {
    textDecoration: "underline",
  },
  ".cm-notist-inline-code": {
    fontFamily: "var(--font-mono)",
    fontSize: "0.88em",
    backgroundColor: "var(--bg-hover)",
    border: "1px solid var(--border-subtle)",
    borderRadius: "4px",
    padding: "1px 5px",
  },
  ".cm-notist-link": {
    color: "var(--text-primary)",
    textDecoration: "underline",
    textDecorationColor: "var(--border-strong)",
    textUnderlineOffset: "3px",
    cursor: "pointer",
  },
  ".cm-notist-wikilink": {
    textDecorationStyle: "dotted",
  },
  ".cm-notist-link-raw": {
    textDecoration: "none",
  },
  ".cm-notist-syntax": {
    color: "var(--text-muted)",
    fontFamily: "var(--font-mono)",
    fontSize: "0.86em",
    fontWeight: "400",
  },
  ".cm-notist-blockquote": {
    borderLeft: "2px solid var(--border-strong)",
    paddingLeft: "14px !important",
    color: "var(--text-secondary)",
  },
  ".cm-notist-checkbox": {
    appearance: "none",
    width: "14px",
    height: "14px",
    margin: "0 6px -2px 0",
    borderRadius: "3px",
    border: "1.25px solid var(--border-strong)",
    backgroundColor: "transparent",
    cursor: "pointer",
    position: "relative",
    verticalAlign: "baseline",
    textIndent: "0",
  },
  ".cm-notist-checkbox:checked": {
    backgroundColor: "var(--text-primary)",
    borderColor: "var(--text-primary)",
  },
  ".cm-notist-checkbox:checked::after": {
    content: '""',
    position: "absolute",
    left: "4px",
    top: "1px",
    width: "4px",
    height: "7px",
    border: "solid var(--bg-canvas)",
    borderWidth: "0 1.5px 1.5px 0",
    transform: "rotate(45deg)",
  },
  ".cm-notist-task-done": {
    color: "var(--text-muted)",
    textDecoration: "line-through",
  },
  ".cm-notist-hr": {
    border: "none",
    borderTop: "1px solid var(--border)",
    margin: "12px 0",
  },
  ".cm-notist-codeblock": {
    backgroundColor: "var(--bg-code-surface, var(--bg-chrome))",
    fontFamily: "var(--font-mono)",
    fontSize: "13px",
    lineHeight: "1.6",
    paddingLeft: "14px !important",
    paddingRight: "14px !important",
    cursor: "text",
  },
  ".cm-notist-codeblock-start": {
    borderTopLeftRadius: "6px",
    borderTopRightRadius: "6px",
    paddingTop: "8px !important",
  },
  ".cm-notist-codeblock-end": {
    borderBottomLeftRadius: "6px",
    borderBottomRightRadius: "6px",
    paddingBottom: "8px !important",
  },
  ".cm-notist-directive-line": {
    color: "var(--text-muted)",
  },
  ".cm-notist-directive": {
    fontFamily: "var(--font-mono)",
    fontSize: "0.84em",
  },
  ".cm-notist-attr-inline": {
    fontFamily: "var(--font-mono)",
    fontSize: "0.86em",
    fontWeight: "400",
  },
  ".cm-notist-attr-badge": {
    fontFamily: "var(--font-mono)",
    fontSize: "0.8em",
    color: "var(--text-muted)",
    backgroundColor: "var(--bg-hover)",
    borderRadius: "4px",
    padding: "0 4px",
  },
  ".cm-notist-attr-block": {
    backgroundColor: "var(--bg-code-surface, var(--bg-chrome))",
    fontFamily: "var(--font-mono)",
    fontSize: "var(--code-font-size, 13px)",
    lineHeight: "1.6",
    color: "var(--text-secondary)",
    borderLeft: "2px solid var(--border-strong)",
    marginLeft: "calc(var(--list-depth, 0) * var(--list-step, 1.5em))",
    paddingLeft: "12px !important",
    paddingRight: "14px !important",
  },
  ".cm-notist-attr-block-start": {
    borderTopLeftRadius: "4px",
    borderTopRightRadius: "6px",
    paddingTop: "6px !important",
  },
  ".cm-notist-attr-block-end": {
    borderBottomLeftRadius: "4px",
    borderBottomRightRadius: "6px",
    paddingBottom: "6px !important",
  },
  ".cm-notist-block-wrap": {
    margin: "0",
    padding: "4px 0 4px calc(var(--list-depth, 0) * var(--list-step, 1.5em))",
  },
  ".cm-notist-block-widget": {
    position: "relative",
    margin: "0",
    borderRadius: "6px",
    border: "none",
    backgroundColor: "transparent",
    outline: "1px solid transparent",
    outlineOffset: "2px",
    cursor: "pointer",
    maxWidth: "100%",
    whiteSpace: "normal",
    wordBreak: "normal",
    overflowWrap: "normal",
    transition: "outline-color 120ms ease",
  },
  ".cm-notist-block-widget:hover": {
    outlineColor: "var(--border-subtle)",
  },
  ".cm-notist-block-interactive": {
    cursor: "default",
  },
  ".cm-notist-block-math > .cm-notist-block-body": {
    display: "flex",
    justifyContent: "center",
    padding: "4px 0",
  },
  ".cm-notist-block-body": {
    padding: "0",
    overflowX: "auto",
  },
  ".cm-notist-block-toolbar": {
    position: "absolute",
    top: "4px",
    right: "calc(100% - min(var(--widget-content-w, 100%), 100%) + 4px)",
    zIndex: "5",
    display: "flex",
    alignItems: "center",
    gap: "2px",
    padding: "2px",
    borderRadius: "5px",
    border: "1px solid var(--border)",
    backgroundColor: "color-mix(in srgb, var(--bg-canvas) 82%, transparent)",
    backdropFilter: "blur(6px)",
    opacity: "0",
    pointerEvents: "none",
    transition: "opacity 120ms ease",
  },
  ".cm-notist-block-widget:hover .cm-notist-block-toolbar, .cm-notist-block-toolbar:has(.cm-notist-block-action:focus-visible)":
    {
      opacity: "1",
      pointerEvents: "auto",
    },
  ".cm-notist-block-action": {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    padding: "3px 5px",
    borderRadius: "4px",
    border: "1px solid transparent",
    backgroundColor: "transparent",
    color: "var(--text-secondary)",
    cursor: "pointer",
  },
  ".cm-notist-block-action:hover, .cm-notist-block-action:focus-visible": {
    backgroundColor: "var(--bg-hover)",
    color: "var(--text-primary)",
    outline: "none",
  },
  ".cm-notist-inline-widget": {
    display: "inline",
    verticalAlign: "baseline",
    cursor: "pointer",
    maxWidth: "100%",
    whiteSpace: "normal",
    wordBreak: "normal",
    overflowWrap: "normal",
    textIndent: "0",
  },
  ".cm-notist-block-widget table, .cm-notist-preview-tray-body table": {
    width: "100%",
    borderCollapse: "collapse",
    fontSize: "14px",
  },
  ".cm-notist-block-widget th, .cm-notist-block-widget td, .cm-notist-preview-tray-body th, .cm-notist-preview-tray-body td":
    {
      border: "1px solid var(--border-subtle)",
      padding: "6px 10px",
    },
  ".cm-notist-block-widget img, .cm-notist-preview-tray-body img": {
    display: "block",
    maxWidth: "100%",
    height: "auto",
    borderRadius: "6px",
  },
  ".cm-notist-inline-widget img": {
    display: "block",
    maxWidth: "100%",
    height: "auto",
    borderRadius: "6px",
    margin: "6px 0",
  },
  ".cm-notist-inline-media": {
    position: "relative",
    display: "inline-block",
    maxWidth: "100%",
    boxSizing: "border-box",
    margin: "6px 0",
    cursor: "default",
    verticalAlign: "middle",
  },
  ".cm-notist-inline-audio": {
    display: "inline-flex",
    alignItems: "center",
    gap: "6px",
    width: "min(100%, 556px)",
    maxWidth: "100%",
  },
  ".cm-notist-media-toolbar": {
    position: "absolute",
    top: "6px",
    right: "6px",
    zIndex: "5",
    display: "flex",
    alignItems: "center",
    gap: "2px",
    padding: "2px",
    borderRadius: "5px",
    border: "1px solid var(--border)",
    backgroundColor: "color-mix(in srgb, var(--bg-canvas) 82%, transparent)",
    backdropFilter: "blur(6px)",
    opacity: "0",
    pointerEvents: "none",
    transition: "opacity 120ms ease",
  },
  ".cm-notist-inline-audio .cm-notist-media-toolbar": {
    position: "static",
    flexShrink: "0",
  },
  ".cm-notist-block-audio": {
    paddingRight: "36px",
    boxSizing: "border-box",
    cursor: "default",
  },
  ".cm-notist-block-audio > .cm-notist-block-toolbar": {
    top: "50%",
    right: "4px",
    transform: "translateY(-50%)",
  },
  ".cm-notist-inline-media:hover .cm-notist-media-toolbar, .cm-notist-media-toolbar:has(.cm-notist-block-action:focus-visible)":
    {
      opacity: "1",
      pointerEvents: "auto",
    },
  ".cm-notist-block-widget video, .cm-notist-preview-tray-body video": {
    display: "block",
    maxWidth: "100%",
    maxHeight: "min(70vh, 540px)",
    height: "auto",
    boxSizing: "border-box",
    borderRadius: "6px",
    backgroundColor: "var(--bg-chrome)",
    cursor: "default",
  },
  ".cm-notist-inline-widget video": {
    display: "block",
    maxWidth: "100%",
    maxHeight: "min(70vh, 540px)",
    height: "auto",
    boxSizing: "border-box",
    borderRadius: "6px",
    backgroundColor: "var(--bg-chrome)",
    cursor: "default",
  },
  ".cm-notist-block-widget audio, .cm-notist-preview-tray-body audio, .cm-notist-inline-widget audio":
    {
      display: "block",
      width: "min(100%, 520px)",
      maxWidth: "100%",
      boxSizing: "border-box",
      borderRadius: "6px",
      cursor: "default",
    },
  ".cm-notist-inline-audio audio": {
    flex: "1 1 auto",
    minWidth: "0",
    width: "auto",
  },
  ".cm-notist-media-fallback": {
    display: "inline-block",
    padding: "2px 7px",
    borderRadius: "4px",
    border: "1px dashed var(--border-strong)",
    backgroundColor: "var(--bg-chrome)",
    color: "var(--text-muted)",
    fontFamily: "var(--font-mono)",
    fontSize: "12px",
    cursor: "pointer",
  },
  ".cm-notist-block-widget aside.callout, .cm-notist-preview-tray-body aside.callout":
    {
      borderLeft: "3px solid var(--border-strong)",
      paddingLeft: "12px",
      margin: "0",
    },
  ".cm-notist-widget-error": {
    fontFamily: "var(--font-mono)",
    fontSize: "12px",
    color: "#e05252",
    backgroundColor: "rgba(224, 82, 82, 0.08)",
    border: "1px solid rgba(224, 82, 82, 0.3)",
    borderRadius: "6px",
  },
  ".cm-notist-widget-error-wrap": {
    margin: "0",
    padding: "4px 0 4px calc(var(--list-depth, 0) * var(--list-step, 1.5em))",
  },
  ".cm-notist-widget-error-block": {
    padding: "8px 12px",
    margin: "0",
    whiteSpace: "pre-wrap",
  },
  ".cm-notist-widget-error-inline": {
    padding: "1px 6px",
  },
  ".cm-notist-widget-source": {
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
  ".cm-notist-widget-source-start": {
    paddingTop: "10px !important",
    borderTop: "1px solid var(--border)",
    borderTopLeftRadius: "8px",
    borderTopRightRadius: "8px",
  },
  ".cm-notist-widget-source-end": {
    paddingBottom: "10px !important",
  },
  ".cm-notist-widget-source-standalone": {
    borderBottom: "1px solid var(--border)",
    borderBottomLeftRadius: "8px",
    borderBottomRightRadius: "8px",
  },
  ".cm-notist-widget-source-inline": {
    fontFamily: "var(--font-mono)",
    fontSize: "0.88em",
    backgroundColor: "var(--bg-hover)",
    border: "1px solid var(--border-subtle)",
    borderRadius: "4px",
    padding: "1px 4px",
  },
  ".cm-notist-preview-tray-wrap": {
    margin: "0",
    padding: "0 0 10px calc(var(--list-depth, 0) * var(--list-step, 1.5em))",
  },
  ".cm-notist-preview-tray": {
    margin: "0",
    borderRadius: "0 0 8px 8px",
    border: "1px solid var(--border)",
    borderTop: "1px solid var(--border-subtle)",
    backgroundColor: "var(--bg-canvas)",
    overflow: "hidden",
    maxWidth: "100%",
    whiteSpace: "normal",
    wordBreak: "normal",
    overflowWrap: "normal",
  },
  ".cm-notist-preview-tray-stale": {
    opacity: "0.78",
  },
  ".cm-notist-preview-tray-header": {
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
    padding: "4px 14px",
    borderBottom: "1px solid var(--border-subtle)",
  },
  ".cm-notist-preview-tray-done": {
    padding: "1px 7px",
    borderRadius: "4px",
    border: "1px solid var(--border)",
    backgroundColor: "var(--bg-canvas)",
    color: "var(--text-primary)",
    fontFamily: "var(--font-ui)",
    fontSize: "11px",
    lineHeight: "1.4",
    cursor: "pointer",
  },
  ".cm-notist-preview-tray-done:hover": {
    backgroundColor: "var(--bg-hover)",
  },
  ".cm-notist-preview-tray-body": {
    padding: "12px 14px",
    overflowX: "auto",
  },
  ".cm-notist-preview-tray-error": {
    fontFamily: "var(--font-mono)",
    fontSize: "12px",
    color: "#e05252",
    padding: "6px 12px",
    borderBottom: "1px solid var(--border-subtle)",
    whiteSpace: "pre-wrap",
  },
});

export function createNotistLivePreviewExtension(
  options: NotistPreviewOptions,
): Extension {
  const heightCache = new Map<number, number>();
  let pendingAnchor: ScrollAnchor | null = null;
  let lastKeyAnchor: (ScrollAnchor & { time: number }) | null = null;

  const setPendingAnchor = (pos: number, relTop: number) => {
    pendingAnchor = { pos, relTop };
  };

  const decorField = StateField.define<DecorFieldState>({
    create: () => ({ version: 0, decors: [] }),
    update(prev, tr) {
      let next = prev;
      if (tr.docChanged && prev.decors.length > 0) {
        next = {
          version: prev.version,
          decors: prev.decors.map((d) => mapDecor(tr.changes, d)),
        };
      }
      for (const effect of tr.effects) {
        if (
          effect.is(setDecorsEffect) &&
          effect.value.version >= next.version
        ) {
          next = effect.value;
        }
      }
      return next;
    },
  });

  // Note: `EditorView.decorations.compute` lets us read both `decorField`,
  // `focusField`, and `state.selection` cleanly in one place!
  const decorProvider = EditorView.decorations.compute(
    [decorField, focusField, "selection", "doc"],
    (state) =>
      buildNotistDecorSet(
        state,
        state.field(decorField).decors,
        state.field(focusField),
      ),
  );

  const widgetField = StateField.define<WidgetFieldState>({
    create: () => ({ version: 0, widgets: [] }),
    update(prev, tr) {
      let next = prev;
      if (tr.docChanged && prev.widgets.length > 0) {
        const remapped = prev.widgets.map((w) => {
          let touched = false;
          tr.changes.iterChangedRanges((fromA, toA) => {
            if (fromA <= w.to && toA >= w.from) {
              touched = true;
            }
          });
          const from = tr.changes.mapPos(w.from, 1);
          const to = Math.max(from, tr.changes.mapPos(w.to, -1));
          return { ...w, from, to, stale: w.stale || touched };
        });
        next = { version: prev.version, widgets: remapped };
      }

      for (const effect of tr.effects) {
        if (
          effect.is(setWidgetsEffect) &&
          effect.value.version >= next.version
        ) {
          const prevBySlot = new Map(
            next.widgets.map((w) => [w.slotId, w] as const),
          );
          const merged: TrackedWidget[] = effect.value.widgets.map((w) => {
            const old = prevBySlot.get(w.slotId);
            return {
              slotId: w.slotId,
              kind: w.kind,
              from: w.from,
              to: w.to,
              isBlock: w.isBlock,
              // Preserve last successful HTML while user edits mid-error so preview tray stays helpful
              html: w.html ?? old?.html ?? null,
              error: w.error,
              stale: false,
            };
          });
          next = { version: effect.value.version, widgets: merged };
        }
      }
      return next;
    },
  });

  const exitActiveBlockSource = (view: EditorView): boolean => {
    const widgets = view.state.field(widgetField).widgets;
    const activeSlots = getActiveBlockSlots(view.state, widgets);
    if (activeSlots.length === 0) return false;

    const firstActive = widgets.find(
      (w) => w.isBlock && activeSlots.includes(w.slotId),
    );
    if (!firstActive) return false;

    const doc = view.state.doc;
    const docLen = doc.length;
    const from = Math.max(0, Math.min(firstActive.from, docLen));
    const to = Math.max(from, Math.min(firstActive.to, docLen));
    setPendingAnchor(from, getRelTopForPos(view, from));

    const startLine = doc.lineAt(from).number;
    const endLine = doc.lineAt(to > from ? to - 1 : from).number;

    if (endLine < doc.lines) {
      view.dispatch({
        selection: { anchor: doc.line(endLine + 1).from },
        scrollIntoView: false,
      });
    } else if (startLine > 1) {
      view.dispatch({
        selection: { anchor: doc.line(startLine - 1).to },
        scrollIntoView: false,
      });
    } else {
      view.dispatch({ effects: setFocusEffect.of(false) });
    }
    return true;
  };

  const widgetProvider = EditorView.decorations.compute(
    [widgetField, decorField, focusField, "selection", "doc"],
    (state) =>
      buildNotistWidgetDecorSet(
        state,
        state.field(widgetField).widgets,
        state.field(decorField).decors,
        state.field(focusField),
        heightCache,
        setPendingAnchor,
        exitActiveBlockSource,
        options.onNavigate,
      ),
  );

  const blockExitKeymap = Prec.high(
    keymap.of([
      {
        key: "Escape",
        run: (view) => exitActiveBlockSource(view),
      },
    ]),
  );

  const isWindowBlurForView = (view: EditorView): boolean =>
    typeof document !== "undefined" &&
    !document.hasFocus() &&
    document.activeElement === view.contentDOM;

  const collapseActiveBlocksAndBlur = (view: EditorView) => {
    if (!view.state.field(focusField)) return;
    const widgets = view.state.field(widgetField).widgets;
    const activeSlots = getActiveBlockSlots(view.state, widgets);
    if (activeSlots.length > 0) {
      const firstActive = widgets.find(
        (w) => w.isBlock && activeSlots.includes(w.slotId),
      );
      if (firstActive) {
        const anchorPos = Math.max(
          0,
          Math.min(firstActive.from, view.state.doc.length),
        );
        setPendingAnchor(anchorPos, getRelTopForPos(view, anchorPos));
      }
    }
    view.dispatch({ effects: setFocusEffect.of(false) });
  };

  const coordinatorPlugin = ViewPlugin.fromClass(
    class {
      private docVersion = 0;
      private destroyed = false;
      private widgetTimer: number | null = null;
      private unsubscribeDep: (() => void) | null = null;
      private readonly onMouseDownCapture: (e: MouseEvent) => void;
      private readonly onClickCapture: (e: MouseEvent) => void;
      private readonly onKeyDownCapture: (e: KeyboardEvent) => void;
      private readonly onWindowFocus: () => void;

      constructor(private readonly view: EditorView) {
        this.unsubscribeDep = options.client.onDependencyChanged(() => {
          this.scheduleWidgets(this.docVersion, 100);
        });

        // Capture the clicked line's viewport Y BEFORE CodeMirror moves the
        // selection and collapses an expanded block widget above it.
        this.onMouseDownCapture = (e: MouseEvent) => {
          if (interceptLinkModifierMouseDown(e)) return;
          const target = e.target as HTMLElement | null;
          if (
            target?.closest(
              ".cm-notist-block-wrap, .cm-notist-block-widget, .cm-notist-widget-error-wrap, .cm-notist-widget-error-block, .cm-notist-preview-tray-wrap, .cm-notist-preview-tray, .cm-md-table-block, .cm-md-table-card, .cm-md-table-source-header-wrap, .cm-md-table-source-header, .cm-md-table-source-tray-wrap, .cm-md-table-source-tray",
            )
          ) {
            return;
          }
          const widgets = this.view.state.field(widgetField).widgets;
          const activeSlots = getActiveBlockSlots(this.view.state, widgets);
          if (activeSlots.length === 0) return;

          const clickPos = this.view.posAtCoords({
            x: e.clientX,
            y: e.clientY,
          });
          if (clickPos === null) return;

          // Only anchor when clicking outside the currently active block widget
          const insideActive = widgets.some((w) => {
            if (!w.isBlock || !activeSlots.includes(w.slotId)) return false;
            const span = resolveBlockWidgetSpan(
              this.view.state.doc,
              w.from,
              w.to,
              w.isBlock,
            );
            return clickPos >= span.from && clickPos <= span.to;
          });
          if (insideActive) return;

          const relTop = getRelTopForPos(this.view, clickPos);
          setPendingAnchor(clickPos, relTop);
        };

        this.onClickCapture = (e: MouseEvent) => {
          handleEditorLinkClick(e, options.onNavigate, this.view);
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
          lastKeyAnchor = {
            pos: head,
            relTop: getRelTopForPos(this.view, head),
            time: performance.now(),
          };
        };

        // If the user returns to the window by clicking outside this editor
        // (e.g. sidebar or another split pane), collapse the deferred focus state.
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
        view.dom.addEventListener("click", this.onClickCapture, true);
        view.dom.addEventListener("keydown", this.onKeyDownCapture, true);
        window.addEventListener("focus", this.onWindowFocus);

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

        this.triggerHotPath(view.state.doc.toString(), true);
      }

      update(update: ViewUpdate) {
        if (update.docChanged) {
          this.docVersion += 1;
          this.triggerHotPath(update.state.doc.toString(), false);
        }

        const prevActive = getActiveBlockSlots(
          update.startState,
          update.startState.field(widgetField).widgets,
        );
        const nextActive = getActiveBlockSlots(
          update.state,
          update.state.field(widgetField).widgets,
        );

        if (!sameSlotList(prevActive, nextActive)) {
          let anchor = pendingAnchor;
          pendingAnchor = null;

          if (
            !anchor &&
            lastKeyAnchor &&
            performance.now() - lastKeyAnchor.time < 120
          ) {
            const newHead = update.state.selection.main.head;
            const scrollerHeight = update.view.scrollDOM.clientHeight;
            const clampedRelTop = Math.max(
              24,
              Math.min(scrollerHeight - 48, lastKeyAnchor.relTop),
            );
            anchor = { pos: newHead, relTop: clampedRelTop };
            lastKeyAnchor = null;
          }

          if (anchor) {
            const targetAnchor = anchor;
            const applyScrollAnchor = () => {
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
            };
            applyScrollAnchor();
          }
        } else if (update.selectionSet) {
          pendingAnchor = null;
        }
      }

      private triggerHotPath(content: string, immediateWidgets: boolean) {
        const version = this.docVersion;
        void options.client
          .parseDecor(options.rootPath, options.path, content)
          .then((doc) => {
            if (this.destroyed || version !== this.docVersion || !doc) return;
            this.view.dispatch({
              effects: setDecorsEffect.of({ version, decors: doc.decors }),
            });
          })
          .catch(() => {
            // Keep existing mapped decorations if LSP call fails transiently
          });

        this.scheduleWidgets(version, immediateWidgets ? 0 : 180);
      }

      private scheduleWidgets(version: number, delayMs: number) {
        if (this.widgetTimer !== null) {
          window.clearTimeout(this.widgetTimer);
        }
        this.widgetTimer = window.setTimeout(() => {
          this.widgetTimer = null;
          if (this.destroyed || version !== this.docVersion) return;
          const text = this.view.state.doc.toString();
          void options.client
            .evalWidgets(options.rootPath, options.path, text)
            .then((res) => {
              if (this.destroyed || version !== this.docVersion || !res) return;
              this.view.dispatch({
                effects: setWidgetsEffect.of({
                  version,
                  widgets: res.widgets,
                }),
              });
            })
            .catch(() => {
              // Ignore stale or transient LSP errors
            });
        }, delayMs);
      }

      destroy() {
        this.destroyed = true;
        if (this.widgetTimer !== null) {
          window.clearTimeout(this.widgetTimer);
          this.widgetTimer = null;
        }
        this.view.dom.removeEventListener(
          "mousedown",
          this.onMouseDownCapture,
          true,
        );
        this.view.dom.removeEventListener("click", this.onClickCapture, true);
        this.view.dom.removeEventListener(
          "keydown",
          this.onKeyDownCapture,
          true,
        );
        window.removeEventListener("focus", this.onWindowFocus);
        this.unsubscribeDep?.();
        this.unsubscribeDep = null;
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
      // Preserve active syntax/block across OS window switches so Alt-Tab /
      // tiling WM focus changes never flash or jump the editor.
      if (isWindowBlurForView(view)) return;
      collapseActiveBlocksAndBlur(view);
    },
  });

  const tablePreviewExtension = createTablePreviewExtension({
    docPath: options.path,
    onNavigate: options.onNavigate,
    extraDeps: [widgetField, decorField],
    getListDepth: (state, from, to) =>
      computeNotistListDepthAtRange(
        state.doc,
        state.field(decorField).decors,
        from,
        to,
      ),
    getRenderedTableHtml: (state, from, to) => {
      const widgets = state.field(widgetField).widgets;
      const match = widgets.find(
        (w) =>
          w.kind === "table" &&
          !w.stale &&
          w.html !== null &&
          w.from <= to &&
          w.to >= from,
      );
      return match?.html ?? null;
    },
  });

  return [
    focusField,
    decorField,
    decorProvider,
    widgetField,
    widgetProvider,
    blockExitKeymap,
    tablePreviewExtension,
    focusHandlers,
    listLayoutMetricsPlugin,
    coordinatorPlugin,
    sharedListLayoutTheme,
    notistLivePreviewTheme,
    markdownCommentTheme,
    markdownCommentKeymap,
  ];
}
