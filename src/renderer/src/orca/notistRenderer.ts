import type { OrcaChatMessage } from "@shared/orca";
import { isMermaidInfoString } from "../editors/cm/mermaidBlocks";
import {
  getCachedMermaidSvg,
  getCurrentMermaidTheme,
  renderMermaidDiagram,
  subscribeMermaidTheme,
  type MermaidRenderResult,
  type MermaidThemeMode,
} from "../editors/cm/mermaidRenderer";
import type { NotistClient } from "../notist/client";
import type { RenderDocumentResponse } from "../notist/types";
import {
  parseInlineCodePathReference,
  resolveVaultRelativeFromHref,
  type ParsedSourceReference,
} from "./contextBuilder";

/**
 * Virtual document path at the Vault root used for transient
 * `notist/renderDocument` calls. Never written to disk, never `didOpen`ed,
 * and never pollutes Problems or the open-documents table while inheriting
 * `<vaultRoot>/Notist.toml` and Vault link conventions.
 */
export const ORCA_CHAT_VIRTUAL_REL_PATH = ".celestite-chat-preview.md";
export const ORCA_CHAT_CARD_VIRTUAL_REL_PATH = ".celestite-chat-card.md";

export const DEFAULT_NOTIST_CHAT_CACHE_MAX_ENTRIES = 200;
export const DEFAULT_NOTIST_CHAT_RENDER_TIMEOUT_MS = 4_000;

export type OrcaNotistFallbackReason =
  | "empty-source"
  | "unavailable"
  | "timeout"
  | "request-error"
  | "empty-response"
  | "render-error"
  | "missing-imports"
  | "missing-data"
  | "error-diagnostics"
  | "empty-html"
  | "error-markup";

export type OrcaNotistRenderEntry =
  | { status: "ok"; html: string }
  | { status: "fallback"; reason: OrcaNotistFallbackReason };

export type OrcaNotistRenderResult =
  | { status: "ok"; html: string; cacheable: boolean; fromCache: boolean }
  | {
      status: "fallback";
      reason: OrcaNotistFallbackReason;
      cacheable: boolean;
      fromCache: boolean;
    };

export type NotistRenderClientLike = Pick<
  NotistClient,
  "supportsRenderDocument" | "renderDocument" | "getHotReloadVersion"
>;

/**
 * Regular chat messages (user, assistant, system) use the Layer-1 common
 * intersection Markdown + LaTeX (KaTeX) renderer so Vault-specific Notist
 * dialect overrides (e.g. Typst math) never corrupt standard LLM LaTeX prose.
 * Vault-native Notist rendering is opt-in via Layer-2 `celestite_render_card`.
 */
export function shouldRenderMessageWithNotist(
  _role: OrcaChatMessage["role"],
): boolean {
  return false;
}

function normalizeVirtualRelPath(relPath?: string): string {
  const cleaned = (relPath ?? "")
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\/+/, "");
  return cleaned || ORCA_CHAT_VIRTUAL_REL_PATH;
}

function normalizeVaultRootKey(vaultRoot: string): string {
  return vaultRoot.trim().replace(/\\/g, "/").replace(/\/+$/, "");
}

/**
 * Fast, deterministic dual-32-bit FNV-1a content fingerprint (64-bit hex + length).
 */
export function hashChatMarkdown(text: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193 ^ 0x9e3779b9;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= code ^ (i & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, "0")}${(h2 >>> 0).toString(16).padStart(8, "0")}-${text.length}`;
}

export class OrcaNotistRenderCache {
  private readonly maxEntries: number;
  private readonly entries = new Map<string, OrcaNotistRenderEntry>();
  private readonly inflight = new Map<
    string,
    Promise<OrcaNotistRenderResult>
  >();

  constructor(maxEntries = DEFAULT_NOTIST_CHAT_CACHE_MAX_ENTRIES) {
    this.maxEntries = Math.max(1, maxEntries);
  }

  get size(): number {
    return this.entries.size;
  }

  makeKey(
    vaultRoot: string,
    text: string,
    hotReloadVersion: number,
    relPath?: string,
  ): string {
    return `${normalizeVaultRootKey(vaultRoot)}\0${normalizeVirtualRelPath(relPath)}\0${hashChatMarkdown(text)}\0${hotReloadVersion}`;
  }

  getByKey(key: string): OrcaNotistRenderEntry | undefined {
    const hit = this.entries.get(key);
    if (hit !== undefined) {
      // Refresh LRU recency
      this.entries.delete(key);
      this.entries.set(key, hit);
    }
    return hit;
  }

  get(
    vaultRoot: string,
    text: string,
    hotReloadVersion: number,
    relPath?: string,
  ): OrcaNotistRenderEntry | undefined {
    return this.getByKey(
      this.makeKey(vaultRoot, text, hotReloadVersion, relPath),
    );
  }

  setByKey(key: string, entry: OrcaNotistRenderEntry): void {
    if (this.entries.has(key)) {
      this.entries.delete(key);
    }
    this.entries.set(key, entry);
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  set(
    vaultRoot: string,
    text: string,
    hotReloadVersion: number,
    entry: OrcaNotistRenderEntry,
    relPath?: string,
  ): void {
    this.setByKey(
      this.makeKey(vaultRoot, text, hotReloadVersion, relPath),
      entry,
    );
  }

  getInflight(key: string): Promise<OrcaNotistRenderResult> | undefined {
    return this.inflight.get(key);
  }

  setInflight(key: string, promise: Promise<OrcaNotistRenderResult>): void {
    this.inflight.set(key, promise);
  }

  deleteInflight(key: string, promise: Promise<OrcaNotistRenderResult>): void {
    if (this.inflight.get(key) === promise) {
      this.inflight.delete(key);
    }
  }

  clear(): void {
    this.entries.clear();
    this.inflight.clear();
  }
}

let sharedRenderCache: OrcaNotistRenderCache | null = null;

export function getSharedOrcaNotistRenderCache(): OrcaNotistRenderCache {
  if (!sharedRenderCache) {
    sharedRenderCache = new OrcaNotistRenderCache();
  }
  return sharedRenderCache;
}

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
export function sanitizeNotistChatHtml(html: string): string {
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

/**
 * Strictly evaluates a `notist/renderDocument` response so any compilation
 * error, missing import/data, error-level diagnostic, error placeholder HTML,
 * or blank output silently triggers fallback to the lightweight Markdown view.
 */
export function evaluateRenderDocumentResult(
  res: RenderDocumentResponse | null,
  sourceText: string,
):
  | {
      status: "ok";
      html: string;
      cacheable: true;
    }
  | {
      status: "fallback";
      reason: OrcaNotistFallbackReason;
      cacheable: boolean;
    } {
  if (!sourceText.trim()) {
    return { status: "fallback", reason: "empty-source", cacheable: false };
  }
  if (!res) {
    return { status: "fallback", reason: "empty-response", cacheable: false };
  }
  if (typeof res.error === "string" && res.error.trim().length > 0) {
    return { status: "fallback", reason: "render-error", cacheable: true };
  }
  if (Array.isArray(res.missingImports) && res.missingImports.length > 0) {
    return { status: "fallback", reason: "missing-imports", cacheable: true };
  }
  if (Array.isArray(res.missingData) && res.missingData.length > 0) {
    return { status: "fallback", reason: "missing-data", cacheable: true };
  }
  if (
    Array.isArray(res.diagnostics) &&
    res.diagnostics.some(
      (diag) => diag && (diag.severity === undefined || diag.severity === 1),
    )
  ) {
    return { status: "fallback", reason: "error-diagnostics", cacheable: true };
  }
  if (typeof res.html !== "string" || !res.html.trim()) {
    return { status: "fallback", reason: "empty-html", cacheable: true };
  }
  if (hasNotistErrorMarkup(res.html)) {
    return { status: "fallback", reason: "error-markup", cacheable: true };
  }
  const sanitized = sanitizeNotistChatHtml(res.html);
  if (!sanitized.trim()) {
    return { status: "fallback", reason: "empty-html", cacheable: true };
  }
  return { status: "ok", html: sanitized, cacheable: true };
}

export interface RenderChatMarkdownOptions {
  client: NotistRenderClientLike;
  cache: OrcaNotistRenderCache;
  vaultRoot: string | null;
  text: string;
  relPath?: string;
  hotReloadVersion?: number;
  timeoutMs?: number;
}

export async function renderChatMarkdownWithNotist(
  options: RenderChatMarkdownOptions,
): Promise<OrcaNotistRenderResult> {
  const { client, cache, vaultRoot, text } = options;
  if (!text.trim()) {
    return {
      status: "fallback",
      reason: "empty-source",
      cacheable: false,
      fromCache: false,
    };
  }
  if (!vaultRoot || !client.supportsRenderDocument()) {
    return {
      status: "fallback",
      reason: "unavailable",
      cacheable: false,
      fromCache: false,
    };
  }

  const version = options.hotReloadVersion ?? client.getHotReloadVersion();
  const relPath = normalizeVirtualRelPath(options.relPath);
  const key = cache.makeKey(vaultRoot, text, version, relPath);
  const cached = cache.getByKey(key);
  if (cached) {
    if (cached.status === "ok") {
      return {
        status: "ok",
        html: cached.html,
        cacheable: true,
        fromCache: true,
      };
    }
    return {
      status: "fallback",
      reason: cached.reason,
      cacheable: true,
      fromCache: true,
    };
  }

  const existing = cache.getInflight(key);
  if (existing) {
    return existing;
  }

  const timeoutMs = options.timeoutMs ?? DEFAULT_NOTIST_CHAT_RENDER_TIMEOUT_MS;
  const run: Promise<OrcaNotistRenderResult> =
    (async (): Promise<OrcaNotistRenderResult> => {
      let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
      try {
        const renderPromise = client.renderDocument(vaultRoot, relPath, {
          text,
          mathMode: "raw",
        });

        let timedOut = false;
        const response =
          timeoutMs > 0
            ? await Promise.race([
                renderPromise,
                new Promise<null>((resolve) => {
                  timeoutHandle = setTimeout(() => {
                    timedOut = true;
                    resolve(null);
                  }, timeoutMs);
                }),
              ])
            : await renderPromise;

        if (timedOut) {
          return {
            status: "fallback",
            reason: "timeout",
            cacheable: false,
            fromCache: false,
          };
        }

        const evaluated = evaluateRenderDocumentResult(response, text);
        if (evaluated.status === "ok") {
          const entry: OrcaNotistRenderEntry = {
            status: "ok",
            html: evaluated.html,
          };
          cache.setByKey(key, entry);
          // If `ensureComponentsRegistered` bumped hotReloadVersion during this render,
          // the returned HTML already uses the refreshed active tags — mirror into the
          // new version key so the current message hits cache immediately without looping.
          const postVersion = client.getHotReloadVersion();
          if (postVersion !== version) {
            cache.set(vaultRoot, text, postVersion, entry, relPath);
          }
          return {
            status: "ok",
            html: evaluated.html,
            cacheable: true,
            fromCache: false,
          };
        }

        if (evaluated.cacheable) {
          cache.setByKey(key, { status: "fallback", reason: evaluated.reason });
        }
        return {
          status: "fallback",
          reason: evaluated.reason,
          cacheable: evaluated.cacheable,
          fromCache: false,
        };
      } catch {
        return {
          status: "fallback",
          reason: "request-error",
          cacheable: false,
          fromCache: false,
        };
      } finally {
        if (timeoutHandle !== null) {
          clearTimeout(timeoutHandle);
        }
      }
    })().finally(() => {
      cache.deleteInflight(key, run);
    });

  cache.setInflight(key, run);
  return run;
}

export type ClassifiedOrcaNotistLink =
  | { kind: "external"; href: string }
  | { kind: "reference"; ref: ParsedSourceReference }
  | {
      kind: "local";
      target: string;
      fallbackRef: ParsedSourceReference | null;
    }
  | { kind: "hash"; id: string }
  | { kind: "ignore" };

const EXPLICIT_LINE_SUFFIX_RE = /(?:#L\d+(?:-L?\d+)?|:\d+(?::\d+)?)$/i;

export function classifyOrcaNotistLink(
  rawTarget: string,
  vaultRoot: string | null,
): ClassifiedOrcaNotistLink {
  const target = rawTarget.trim();
  if (!target || /[\0-\x1f\x7f]/.test(target)) {
    return { kind: "ignore" };
  }

  if (target.startsWith("#")) {
    const id = target.slice(1).trim();
    return id ? { kind: "hash", id } : { kind: "ignore" };
  }

  if (target.startsWith("//")) {
    try {
      const url = new URL(`https:${target}`);
      return { kind: "external", href: url.href };
    } catch {
      return { kind: "ignore" };
    }
  }

  if (/^(?:https?:\/\/|mailto:|tel:)/i.test(target)) {
    try {
      const url = new URL(target);
      return { kind: "external", href: url.href };
    } catch {
      return { kind: "ignore" };
    }
  }

  if (
    target.startsWith("notist-builtin:///") ||
    target.startsWith("notist-git:///")
  ) {
    const ref = resolveVaultRelativeFromHref(target, vaultRoot);
    return ref ? { kind: "reference", ref } : { kind: "ignore" };
  }

  if (/^file:\/\//i.test(target)) {
    const ref = resolveVaultRelativeFromHref(target, vaultRoot);
    return ref ? { kind: "reference", ref } : { kind: "ignore" };
  }

  // Reject any other explicit URL scheme (javascript:, vbscript:, data:, etc.)
  if (/^[a-z][a-z0-9+.-]*:/i.test(target)) {
    return { kind: "ignore" };
  }

  const resolvedRef = resolveVaultRelativeFromHref(target, vaultRoot);
  if (resolvedRef && EXPLICIT_LINE_SUFFIX_RE.test(target)) {
    return { kind: "reference", ref: resolvedRef };
  }

  return {
    kind: "local",
    target,
    fallbackRef: resolvedRef,
  };
}

export interface ActivateOrcaNotistLinkOptions {
  vaultRoot: string | null;
  onOpenReference: (ref: ParsedSourceReference) => void;
  onOpenEditorLink?: (target: string) => Promise<boolean> | boolean;
  onOpenExternalUrl?: (href: string) => void;
  onScrollToHash?: (id: string) => void;
}

export type OrcaNotistLinkActivationOutcome =
  "external" | "reference" | "editor-link" | "hash" | "ignored";

export async function activateOrcaNotistLink(
  rawTarget: string,
  options: ActivateOrcaNotistLinkOptions,
): Promise<OrcaNotistLinkActivationOutcome> {
  const classified = classifyOrcaNotistLink(rawTarget, options.vaultRoot);

  if (classified.kind === "ignore") {
    return "ignored";
  }

  if (classified.kind === "hash") {
    options.onScrollToHash?.(classified.id);
    return "hash";
  }

  if (classified.kind === "external") {
    if (options.onOpenExternalUrl) {
      options.onOpenExternalUrl(classified.href);
    } else if (
      typeof window !== "undefined" &&
      typeof window.open === "function"
    ) {
      window.open(classified.href, "_blank", "noopener,noreferrer");
    }
    return "external";
  }

  if (classified.kind === "reference") {
    options.onOpenReference(classified.ref);
    return "reference";
  }

  if (options.onOpenEditorLink) {
    try {
      const opened = await options.onOpenEditorLink(classified.target);
      if (opened) {
        return "editor-link";
      }
    } catch {
      // Fall through to path-reference fallback when available
    }
  }

  if (classified.fallbackRef) {
    options.onOpenReference(classified.fallbackRef);
    return "reference";
  }

  return "ignored";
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
 * inside `.orca-notist-prose` to locate either an anchor link or an enhanced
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

export interface EnhanceNotistChatDomOptions {
  vaultRoot: string | null;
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
 * Post-processes mounted Notist chat HTML inside `.orca-notist-prose`:
 * - Wraps bare tables for horizontal scrolling
 * - Enhances `<pre><code class="language-mermaid">` into live Mermaid SVG cards
 * - Wraps `<pre><code>` blocks with a compact language + Copy button header
 * - Marks vault path references inside inline `<code>` spans as clickable
 */
export function enhanceNotistChatDom(
  container: HTMLElement,
  options: EnhanceNotistChatDomOptions,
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
    btn.className = "orca-md-copy-btn";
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

  // 1. Wrap bare tables so wide GFM tables scroll horizontally inside the sidebar
  for (const table of Array.from(container.querySelectorAll("table"))) {
    if (table.parentElement?.classList.contains("orca-notist-table-wrap")) {
      continue;
    }
    const wrap = doc.createElement("div");
    wrap.className = "orca-notist-table-wrap";
    table.parentNode?.insertBefore(wrap, table);
    wrap.appendChild(table);
  }

  // 2. Enhance code blocks (Mermaid diagrams + Copy button on regular <pre>)
  const mermaidJobs: Array<{
    source: string;
    card: HTMLElement;
    canvas: HTMLElement;
    fallbackCodeBlock: HTMLElement;
  }> = [];

  const wrapStandardCodeBlock = (
    pre: HTMLElement,
    lang: string,
  ): HTMLElement => {
    const wrapper = doc.createElement("div");
    wrapper.className = "orca-md-code-block orca-notist-code-block";

    const header = doc.createElement("div");
    header.className = "orca-md-code-header";

    const langSpan = doc.createElement("span");
    langSpan.className = "orca-md-pre-lang";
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
    if (pre.closest(".orca-notist-code-block, .orca-notist-mermaid")) {
      continue;
    }
    const lang = extractCodeBlockLanguage(pre);
    const codeEl = pre.querySelector("code");
    const rawSource = (codeEl?.textContent ?? pre.textContent ?? "").trim();

    if (lang && isMermaidInfoString(lang) && rawSource) {
      const parent = pre.parentNode;
      if (!parent) continue;

      const card = doc.createElement("div");
      card.className = "orca-notist-mermaid";
      card.setAttribute("data-orca-mermaid", "true");

      const header = doc.createElement("div");
      header.className = "orca-md-code-header";

      const label = doc.createElement("span");
      label.className = "orca-md-pre-lang";
      label.textContent = "mermaid";
      header.appendChild(label);
      header.appendChild(createCopyBtn(() => rawSource, "Copy Mermaid source"));
      card.appendChild(header);

      const canvas = doc.createElement("div");
      canvas.className = "orca-notist-mermaid-body";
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
    const placeholder = doc.createComment("orca-code-anchor");
    parent.insertBefore(placeholder, pre);
    const wrapped = wrapStandardCodeBlock(pre, lang);
    parent.replaceChild(wrapped, placeholder);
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

  // 3. Make inline `<code>` vault path references clickable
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

  return () => {
    disposed = true;
    for (const timer of timers) {
      clearTimeout(timer);
    }
    timers.clear();
    unsubMermaidTheme?.();
    unsubMermaidTheme = null;
  };
}
