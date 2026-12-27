import {
  getCachedMermaidSvg,
  getCurrentMermaidTheme,
  isMermaidInfoString,
  renderMermaidDiagram,
  subscribeMermaidTheme,
  type MermaidRenderResult,
  type MermaidThemeMode,
} from "../editors/cm/mermaidRenderer";
import { isAudioPath } from "../editors/extensions";
import {
  codeHighlightCache,
  highlightCodeBlocks,
  makeCodeHighlightKey,
  resolveCodeBlockLanguage,
} from "../highlighting/client";
import { parseInlineCodePathReference } from "../orca/contextBuilder";
import {
  bindAssetContainer,
  markAssetElementErrored,
  stripAssetVersionParam,
} from "../store/assetHotReload";

const NOTIST_ERROR_MARKUP_RE =
  /(?:class\s*=\s*["'][^"']*\bnotist-(?:widget-)?error\b|\bdata-notist-error\b|<notist-error\b)/i;

export function hasNotistErrorMarkup(html: string): boolean {
  return NOTIST_ERROR_MARKUP_RE.test(html);
}

const FORBIDDEN_TAG_NAMES = new Set([
  "script",
  "iframe",
  "object",
  "embed",
  "base",
  "meta",
]);

const UNSAFE_URL_ATTRS = new Set([
  "href",
  "src",
  "xlink:href",
  "data-notist-href",
]);
const UNSAFE_SCHEME_RE = /^\s*(?:javascript|vbscript):/i;

/**
 * Strips potentially active/unsafe HTML elements and inline event handlers
 * while preserving Notist custom elements, attributes, code spans, and links.
 */
export function sanitizeNotistHtml(html: string): string {
  if (!html) return "";

  if (
    typeof document !== "undefined" &&
    typeof document.createElement === "function"
  ) {
    const tpl = document.createElement("template");
    tpl.innerHTML = html;

    const cleanTree = (root: DocumentFragment | Element): void => {
      for (const child of Array.from(root.childNodes)) {
        if (child.nodeType !== 1) continue;
        const el = child as Element;
        const tag = el.tagName.toLowerCase();
        if (FORBIDDEN_TAG_NAMES.has(tag)) {
          el.remove();
          continue;
        }
        for (const attr of Array.from(el.attributes)) {
          const name = attr.name.toLowerCase();
          if (name.startsWith("on")) {
            el.removeAttribute(attr.name);
            continue;
          }
          if (UNSAFE_URL_ATTRS.has(name) && UNSAFE_SCHEME_RE.test(attr.value)) {
            el.removeAttribute(attr.name);
          }
        }
        cleanTree(el);
        if (tag === "template" && "content" in el) {
          cleanTree((el as HTMLTemplateElement).content);
        }
      }
    };

    cleanTree(tpl.content);
    return tpl.innerHTML;
  }

  return html
    .replace(/<(script|iframe|object|embed)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, "")
    .replace(/<(base|meta|embed)\b[^>]*\/?>/gi, "")
    .replace(/\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "")
    .replace(
      /\s+(href|src|xlink:href|data-notist-href)\s*=\s*(?:"\s*(?:javascript|vbscript):[^"]*"|'\s*(?:javascript|vbscript):[^']*')/gi,
      "",
    );
}

export type ActivatedNotistClickTarget =
  { kind: "link"; target: string } | { kind: "code-ref"; codeText: string };

function isElementLike(node: unknown): node is Element {
  return (
    Boolean(node) &&
    typeof node === "object" &&
    (node as { nodeType?: number }).nodeType === 1
  );
}

/**
 * Inspects a click/keydown event (supporting Shadow DOM via `composedPath()`)
 * inside a Notist document host to locate either an anchor link or an enhanced
 * inline code path reference.
 */
export function findActivatedNotistTarget(
  event: Event,
  container: Element,
): ActivatedNotistClickTarget | null {
  const path =
    typeof event.composedPath === "function" ? event.composedPath() : [];

  for (const node of path) {
    if (node === container) break;
    if (!isElementLike(node)) continue;
    const tag = node.tagName.toLowerCase();
    if (tag === "a" || node.hasAttribute("data-notist-href")) {
      const target =
        node.getAttribute("data-notist-href") ?? node.getAttribute("href");
      if (target && target.trim()) {
        return { kind: "link", target: target.trim() };
      }
      return null;
    }
    if (node.hasAttribute("data-orca-code-ref")) {
      const codeText = node.getAttribute("data-orca-code-ref");
      if (codeText && codeText.trim()) {
        return { kind: "code-ref", codeText: codeText.trim() };
      }
      return null;
    }
  }

  const rawTarget = event.target;
  const startEl = isElementLike(rawTarget)
    ? rawTarget
    : rawTarget &&
        typeof rawTarget === "object" &&
        "parentElement" in rawTarget &&
        isElementLike((rawTarget as { parentElement?: unknown }).parentElement)
      ? (rawTarget as { parentElement: Element }).parentElement
      : null;
  if (!startEl || typeof startEl.closest !== "function") return null;

  const anchor = startEl.closest(
    "a[href], a[data-notist-href], [data-notist-href]",
  );
  if (anchor && container.contains(anchor)) {
    const target =
      anchor.getAttribute("data-notist-href") ?? anchor.getAttribute("href");
    if (target && target.trim()) {
      return { kind: "link", target: target.trim() };
    }
  }

  const codeRef = startEl.closest("[data-orca-code-ref]");
  if (codeRef && container.contains(codeRef)) {
    const codeText = codeRef.getAttribute("data-orca-code-ref");
    if (codeText && codeText.trim()) {
      return { kind: "code-ref", codeText: codeText.trim() };
    }
  }

  return null;
}

const COPY_ICON_SVG =
  '<svg viewBox="0 0 16 16" width="11" height="11" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="5.5" y="5.5" width="8" height="8" rx="1.5"/><path d="M3.5 10.5H3a1.5 1.5 0 0 1-1.5-1.5V3A1.5 1.5 0 0 1 3 1.5h6A1.5 1.5 0 0 1 10.5 3v.5"/></svg>';

const CHECK_ICON_SVG =
  '<svg viewBox="0 0 16 16" width="11" height="11" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="3 8.5 6.5 12 13 4.5"/></svg>';

export function extractCodeBlockLanguage(preEl: Element): string {
  const codeEl = preEl.querySelector("code");
  const candidates = [
    codeEl?.getAttribute("data-lang") ?? "",
    codeEl?.getAttribute("class") ?? "",
    preEl.getAttribute("data-lang") ?? "",
    preEl.getAttribute("class") ?? "",
  ];
  for (const raw of candidates) {
    if (!raw) continue;
    const match = /\b(?:language|lang)-([^\s"']+)/i.exec(raw);
    if (match?.[1]) return match[1];
  }
  const explicitDataLang =
    codeEl?.getAttribute("data-lang") ?? preEl.getAttribute("data-lang");
  if (explicitDataLang?.trim()) return explicitDataLang.trim();
  return "";
}

export function slugifyHeadingId(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, "")
    .replace(/\s+/g, "-");
}

function escapeAttrValue(value: string): string {
  if (typeof CSS !== "undefined" && typeof CSS.escape === "function") {
    return CSS.escape(value);
  }
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

/**
 * Resolves a heading or anchor target inside a Notist document host and
 * smoothly scrolls it into view (respecting CSS `scroll-margin-top`).
 */
export function scrollNotistHostToHeading(
  container: Element,
  rawIdOrText: string,
  options: {
    behavior?: ScrollBehavior;
    block?: ScrollLogicalPosition;
    fallbackText?: string;
  } = {},
): Element | null {
  const trimmed = rawIdOrText.trim().replace(/^#/, "");
  if (!trimmed && !options.fallbackText) return null;

  let decoded = trimmed;
  try {
    decoded = decodeURIComponent(trimmed);
  } catch {
    decoded = trimmed;
  }

  const candidates = Array.from(
    new Set([trimmed, decoded].filter((s) => s.length > 0)),
  );

  let targetEl: Element | null = null;

  for (const id of candidates) {
    const escaped = escapeAttrValue(id);
    targetEl = container.querySelector(`[id="${escaped}"]`);
    if (targetEl) break;
  }

  if (!targetEl) {
    const wantedSlugs = new Set(
      [...candidates, options.fallbackText ?? ""]
        .map((s) => slugifyHeadingId(s))
        .filter(Boolean),
    );
    const wantedTexts = new Set(
      [...candidates, options.fallbackText ?? ""]
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean),
    );

    const headings = Array.from(
      container.querySelectorAll("h1, h2, h3, h4, h5, h6, [id]"),
    );
    for (const el of headings) {
      const elId = (el.getAttribute("id") ?? "").trim();
      if (
        elId &&
        (wantedTexts.has(elId.toLowerCase()) ||
          wantedSlugs.has(slugifyHeadingId(elId)))
      ) {
        targetEl = el;
        break;
      }
      const text = (el.textContent ?? "").trim();
      if (
        text &&
        (wantedTexts.has(text.toLowerCase()) ||
          wantedSlugs.has(slugifyHeadingId(text)))
      ) {
        targetEl = el;
        break;
      }
    }
  }

  if (!targetEl && typeof document !== "undefined") {
    for (const id of candidates) {
      targetEl = document.getElementById(id);
      if (targetEl) break;
    }
  }

  if (targetEl && typeof targetEl.scrollIntoView === "function") {
    targetEl.scrollIntoView({
      behavior: options.behavior ?? "smooth",
      block: options.block ?? "start",
    });
  }
  return targetEl;
}

const BLOCK_MATH_TAG_RE = /(?:^|-)math(?:-block)?$/;

/**
 * Identifies whether a `[notist-content="block"]` element represents a display
 * math block (e.g. `notist-typst-<hash>-math`, `*-math`, `.math-block`, or
 * `.katex-display`) rather than a general custom block component like `#TimeRange`.
 */
export function isNotistMathBlockElement(el: Element): boolean {
  const tag = el.tagName.toLowerCase();
  if (BLOCK_MATH_TAG_RE.test(tag)) {
    return true;
  }
  if (
    el.classList.contains("math-block") ||
    el.classList.contains("katex-display")
  ) {
    return true;
  }
  if (
    typeof el.querySelector === "function" &&
    Boolean(el.querySelector('.katex-display, math[display="block"]'))
  ) {
    return true;
  }
  return false;
}

export interface EnhanceNotistDomOptions {
  vaultRoot: string | null;
  /** Whether to enhance inline `<code>` spans that look like vault paths into clickable refs (default: true). */
  enableCodePathRefs?: boolean;
  /** Assign deterministic slug IDs to headings lacking an explicit `id` attribute (default: true). */
  ensureHeadingIds?: boolean;
  /** Enable async `web-tree-sitter` code-block highlighting backfill (default: true). */
  enableCodeHighlight?: boolean;
  /** On mobile/long articles, defer offscreen code block highlighting via `IntersectionObserver` (default: false). */
  viewportLazyHighlight?: boolean;
  /** Optional override for batch code highlighting (used by tests). */
  highlightBlocks?: (
    blocks: ReadonlyArray<{ lang: string; text: string }>,
  ) => Promise<Record<string, string>>;
  copyText?: (text: string) => Promise<void> | void;
  copyResetMs?: number;
  getMermaidTheme?: () => MermaidThemeMode;
  subscribeMermaidThemeChange?: (
    cb: (theme: MermaidThemeMode) => void,
  ) => () => void;
  getCachedMermaid?: (
    source: string,
    theme: MermaidThemeMode,
  ) => string | undefined;
  renderMermaid?: (
    source: string,
    theme: MermaidThemeMode,
  ) => Promise<MermaidRenderResult>;
}

/**
 * Post-processes mounted Notist HTML inside a document host:
 * - Ensures headings have stable IDs for outline/anchor smooth scrolling
 * - Wraps bare tables for horizontal scrolling
 * - Enhances `<pre><code class="language-mermaid">` into live Mermaid SVG cards
 * - Wraps `<pre><code>` blocks with a compact language + Copy button header
 * - Optionally marks vault path references inside inline `<code>` spans as clickable
 */
export function enhanceNotistDom(
  container: HTMLElement,
  options: EnhanceNotistDomOptions,
): () => void {
  const doc = container.ownerDocument;
  if (!doc) return () => {};

  const timers = new Set<ReturnType<typeof setTimeout>>();
  let disposed = false;
  const copyResetMs = options.copyResetMs ?? 1_600;

  const doCopy =
    options.copyText ??
    ((text: string) => {
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        return navigator.clipboard.writeText(text);
      }
      return undefined;
    });

  const createCopyBtn = (getSource: () => string, title: string) => {
    const btn = doc.createElement("button");
    btn.type = "button";
    btn.className = "orca-md-copy-btn notist-doc-copy-btn";
    btn.title = title;
    btn.setAttribute("data-orca-copy-btn", "true");

    const setCopiedState = (copied: boolean) => {
      btn.classList.toggle("is-copied", copied);
      btn.innerHTML = `${copied ? CHECK_ICON_SVG : COPY_ICON_SVG}<span>${copied ? "Copied" : "Copy"}</span>`;
    };
    setCopiedState(false);

    let resetTimer: ReturnType<typeof setTimeout> | null = null;
    btn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      const source = getSource();
      Promise.resolve(doCopy(source))
        .then(() => {
          if (disposed) return;
          setCopiedState(true);
          if (resetTimer !== null) {
            clearTimeout(resetTimer);
            timers.delete(resetTimer);
          }
          resetTimer = setTimeout(() => {
            if (resetTimer !== null) {
              timers.delete(resetTimer);
              resetTimer = null;
            }
            if (!disposed) {
              setCopiedState(false);
            }
          }, copyResetMs);
          timers.add(resetTimer);
        })
        .catch(() => {
          // Ignore clipboard write errors cleanly
        });
    });

    return btn;
  };

  // 0. Ensure headings have stable IDs when missing (for outline & anchor navigation)
  if (options.ensureHeadingIds !== false) {
    const usedIds = new Map<string, number>();
    for (const heading of Array.from(
      container.querySelectorAll("h1, h2, h3, h4, h5, h6"),
    )) {
      const existing = heading.getAttribute("id")?.trim();
      if (existing) {
        usedIds.set(existing, (usedIds.get(existing) ?? 0) + 1);
        continue;
      }
      const base = slugifyHeadingId(heading.textContent ?? "");
      if (!base) continue;
      const count = usedIds.get(base) ?? 0;
      usedIds.set(base, count + 1);
      heading.setAttribute("id", count === 0 ? base : `${base}-${count}`);
    }
  }

  // 1. Wrap bare tables so wide GFM tables scroll horizontally without overflowing container
  const copySourceMapAttrs = (from: Element, to: Element) => {
    for (const attr of [
      "data-notist-line",
      "data-notist-line-end",
      "data-notist-start",
      "data-notist-end",
    ]) {
      const val = from.getAttribute(attr);
      if (val !== null) {
        to.setAttribute(attr, val);
      }
    }
  };

  for (const table of Array.from(container.querySelectorAll("table"))) {
    if (
      table.parentElement?.classList.contains("orca-notist-table-wrap") ||
      table.parentElement?.classList.contains("notist-doc-table-wrap")
    ) {
      continue;
    }
    const wrap = doc.createElement("div");
    wrap.className = "orca-notist-table-wrap notist-doc-table-wrap";
    copySourceMapAttrs(table, wrap);
    table.parentNode?.insertBefore(wrap, table);
    wrap.appendChild(table);
  }

  // 1b. Mark block math elements so CSS centers only display math and keeps
  // general custom block components (e.g. #TimeRange) left-aligned.
  for (const block of Array.from(
    container.querySelectorAll('[notist-content="block"]'),
  )) {
    if (isNotistMathBlockElement(block)) {
      block.classList.add("notist-doc-math-block");
    } else {
      block.classList.remove("notist-doc-math-block");
    }
  }

  // 1c. Upgrade audio <img> elements (when Notist emits <img> for audio paths)
  // and attach self-healing error fallbacks on <video> and <audio> elements so
  // missing/unplayable media shows a clear dashed notice instead of a blank box.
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
    copySourceMapAttrs(img, audio);
    img.parentNode.replaceChild(audio, img);
  }

  const mediaCleanups: Array<() => void> = [];
  for (const media of Array.from(container.querySelectorAll("video, audio"))) {
    if (media.getAttribute("data-celestite-media-bound") === "true") {
      continue;
    }
    media.setAttribute("data-celestite-media-bound", "true");
    const mediaKind =
      media.tagName.toLowerCase() === "audio" ? "audio" : "video";
    const onError = () => {
      if (disposed || !media.parentNode) return;
      const fallback = doc.createElement("span");
      fallback.className = "notist-doc-media-fallback";
      const rawSrc =
        media.getAttribute("data-celestite-asset-src") ??
        media.getAttribute("data-src") ??
        media.getAttribute("src") ??
        media.querySelector("source")?.getAttribute("src") ??
        "";
      const alt =
        media.getAttribute("aria-label") ?? media.getAttribute("title") ?? "";
      const cleanSrc = rawSrc.trim()
        ? stripAssetVersionParam(rawSrc.trim())
        : "";
      const label = cleanSrc || "unknown";
      fallback.textContent = alt.trim()
        ? `Missing ${mediaKind}: ${alt.trim()} (${label})`
        : `Missing ${mediaKind}: ${label}`;
      copySourceMapAttrs(media, fallback);
      media.parentNode.replaceChild(fallback, media);

      markAssetElementErrored(media, fallback, (nextUrl) => {
        if (disposed || !fallback.parentNode) return;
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
      });
    };
    media.addEventListener("error", onError);
    mediaCleanups.push(() => {
      media.removeEventListener?.("error", onError);
    });
    for (const source of Array.from(media.querySelectorAll("source"))) {
      source.addEventListener("error", onError);
      mediaCleanups.push(() => {
        source.removeEventListener?.("error", onError);
      });
    }
  }
  mediaCleanups.push(bindAssetContainer(container));

  // 2. Enhance code blocks (Mermaid diagrams + Copy button on regular <pre> + async tree-sitter highlight)
  const mermaidJobs: Array<{
    source: string;
    card: HTMLElement;
    canvas: HTMLElement;
    fallbackCodeBlock: HTMLElement;
  }> = [];

  interface CodeHighlightJob {
    pre: HTMLElement;
    codeEl: HTMLElement;
    lang: string;
    text: string;
    key: string;
    started: boolean;
  }
  const codeHighlightJobs: CodeHighlightJob[] = [];

  const wrapStandardCodeBlock = (
    pre: HTMLElement,
    lang: string,
  ): HTMLElement => {
    const wrapper = doc.createElement("div");
    wrapper.className =
      "orca-md-code-block orca-notist-code-block notist-doc-code-block";
    copySourceMapAttrs(pre, wrapper);

    const header = doc.createElement("div");
    header.className = "orca-md-code-header notist-doc-code-header";

    const langSpan = doc.createElement("span");
    langSpan.className = "orca-md-pre-lang notist-doc-pre-lang";
    langSpan.textContent = lang || "code";
    header.appendChild(langSpan);

    const codeEl = pre.querySelector("code");
    const getCodeText = () =>
      (codeEl?.textContent ?? pre.textContent ?? "").replace(/\n$/, "");
    header.appendChild(createCopyBtn(getCodeText, "Copy code"));

    pre.classList.add("orca-md-pre");
    wrapper.appendChild(header);
    wrapper.appendChild(pre);
    return wrapper;
  };

  for (const pre of Array.from(container.querySelectorAll("pre"))) {
    if (
      pre.closest(
        ".orca-notist-code-block, .orca-notist-mermaid, .notist-doc-code-block, .notist-doc-mermaid",
      )
    ) {
      continue;
    }
    const lang = extractCodeBlockLanguage(pre);
    const codeEl = pre.querySelector("code");
    const rawSource = (codeEl?.textContent ?? pre.textContent ?? "").trim();

    if (lang && isMermaidInfoString(lang) && rawSource) {
      const parent = pre.parentNode;
      if (!parent) continue;

      const card = doc.createElement("div");
      card.className = "orca-notist-mermaid notist-doc-mermaid";
      card.setAttribute("data-orca-mermaid", "true");
      copySourceMapAttrs(pre, card);

      const header = doc.createElement("div");
      header.className = "orca-md-code-header notist-doc-code-header";

      const label = doc.createElement("span");
      label.className = "orca-md-pre-lang notist-doc-pre-lang";
      label.textContent = "mermaid";
      header.appendChild(label);
      header.appendChild(createCopyBtn(() => rawSource, "Copy Mermaid source"));
      card.appendChild(header);

      const canvas = doc.createElement("div");
      canvas.className = "orca-notist-mermaid-body notist-doc-mermaid-body";
      card.appendChild(canvas);

      parent.insertBefore(card, pre);
      // Detach pre and prepare a clean fallback code block in case Mermaid fails
      pre.remove();
      const fallbackCodeBlock = wrapStandardCodeBlock(pre, "mermaid");
      mermaidJobs.push({
        source: rawSource,
        card,
        canvas,
        fallbackCodeBlock,
      });
      continue;
    }

    const parent = pre.parentNode;
    if (!parent) continue;
    const placeholder = doc.createComment("notist-code-anchor");
    parent.insertBefore(placeholder, pre);
    const wrapped = wrapStandardCodeBlock(pre, lang);
    parent.replaceChild(wrapped, placeholder);

    if (
      options.enableCodeHighlight !== false &&
      lang &&
      codeEl &&
      codeEl.childElementCount === 0 &&
      resolveCodeBlockLanguage(lang)
    ) {
      const exactText = codeEl.textContent ?? "";
      if (exactText) {
        const key = makeCodeHighlightKey(lang, exactText);
        const cachedHtml = codeHighlightCache.get(key);
        if (cachedHtml !== undefined) {
          codeEl.innerHTML = cachedHtml;
        } else {
          codeHighlightJobs.push({
            pre,
            codeEl,
            lang,
            text: exactText,
            key,
            started: false,
          });
        }
      }
    }
  }

  let highlightObserver: IntersectionObserver | null = null;
  if (codeHighlightJobs.length > 0) {
    const runHighlight = options.highlightBlocks ?? highlightCodeBlocks;
    let highlightSeq = 0;

    const flushJobs = (batch: CodeHighlightJob[]) => {
      const pending = batch.filter((j) => !j.started);
      if (pending.length === 0) return;
      for (const job of pending) {
        job.started = true;
      }
      const seq = ++highlightSeq;
      void runHighlight(
        pending.map((j) => ({ lang: j.lang, text: j.text })),
      ).then((htmlByKey) => {
        if (disposed || seq > highlightSeq) return;
        for (const job of pending) {
          if (!job.codeEl.isConnected) continue;
          const html = htmlByKey[job.key];
          if (html && job.codeEl.childElementCount === 0) {
            job.codeEl.innerHTML = html;
          }
        }
      });
    };

    if (
      options.viewportLazyHighlight &&
      typeof IntersectionObserver !== "undefined"
    ) {
      const jobByPre = new Map<Element, CodeHighlightJob>();
      for (const job of codeHighlightJobs) {
        jobByPre.set(job.pre, job);
      }
      highlightObserver = new IntersectionObserver(
        (entries) => {
          if (disposed) return;
          const visible: CodeHighlightJob[] = [];
          for (const entry of entries) {
            if (!entry.isIntersecting) continue;
            const job = jobByPre.get(entry.target);
            if (job && !job.started) {
              visible.push(job);
            }
            highlightObserver?.unobserve(entry.target);
          }
          if (visible.length > 0) {
            flushJobs(visible);
          }
        },
        { rootMargin: "240px 0px" },
      );
      for (const job of codeHighlightJobs) {
        highlightObserver.observe(job.pre);
      }
    } else {
      flushJobs(codeHighlightJobs);
    }
  }

  let unsubMermaidTheme: (() => void) | null = null;
  if (mermaidJobs.length > 0) {
    const getTheme = options.getMermaidTheme ?? getCurrentMermaidTheme;
    const getCached = options.getCachedMermaid ?? getCachedMermaidSvg;
    const renderDiagram = options.renderMermaid ?? renderMermaidDiagram;
    const subscribeTheme =
      options.subscribeMermaidThemeChange ?? subscribeMermaidTheme;

    let renderEpoch = 0;

    const renderAllMermaid = (theme: MermaidThemeMode) => {
      const myEpoch = ++renderEpoch;
      for (const job of mermaidJobs) {
        const cachedSvg = getCached(job.source, theme);
        if (cachedSvg) {
          if (job.fallbackCodeBlock.parentNode) {
            job.fallbackCodeBlock.parentNode.replaceChild(
              job.card,
              job.fallbackCodeBlock,
            );
          }
          job.canvas.innerHTML = cachedSvg;
          continue;
        }

        if (!job.canvas.innerHTML) {
          job.canvas.innerHTML =
            '<div class="orca-notist-mermaid-loading">Rendering diagram…</div>';
        }

        void renderDiagram(job.source, theme).then((res) => {
          if (disposed || myEpoch !== renderEpoch) return;
          if (res.svg) {
            if (job.fallbackCodeBlock.parentNode) {
              job.fallbackCodeBlock.parentNode.replaceChild(
                job.card,
                job.fallbackCodeBlock,
              );
            }
            job.canvas.innerHTML = res.svg;
          } else if (job.card.parentNode) {
            // Silently fall back to syntax-highlighted/raw Mermaid code block
            job.card.parentNode.replaceChild(job.fallbackCodeBlock, job.card);
          }
        });
      }
    };

    renderAllMermaid(getTheme());
    unsubMermaidTheme = subscribeTheme((nextTheme) => {
      if (!disposed) {
        renderAllMermaid(nextTheme);
      }
    });
  }

  // 3. Optionally make inline `<code>` vault path references clickable
  if (options.enableCodePathRefs !== false) {
    for (const code of Array.from(container.querySelectorAll("code"))) {
      if (code.closest("pre, a")) continue;
      const text = (code.textContent ?? "").trim();
      if (!text) continue;
      const ref = parseInlineCodePathReference(text, options.vaultRoot);
      if (!ref) continue;
      code.classList.add("orca-notist-code-link");
      code.setAttribute("data-orca-code-ref", text);
      code.setAttribute("role", "button");
      code.setAttribute("tabindex", "0");
      code.setAttribute("title", ref.virtualUri ?? ref.relPath ?? text);
    }
  }

  return () => {
    disposed = true;
    for (const timer of timers) {
      clearTimeout(timer);
    }
    timers.clear();
    for (const cleanup of mediaCleanups) {
      cleanup();
    }
    mediaCleanups.length = 0;
    unsubMermaidTheme?.();
    unsubMermaidTheme = null;
    highlightObserver?.disconnect();
    highlightObserver = null;
  };
}
