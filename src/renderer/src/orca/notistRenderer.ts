import type { OrcaChatMessage } from "@shared/orca";
import type { NotistClient } from "../notist/client";
import {
  enhanceNotistDom,
  extractCodeBlockLanguage,
  findActivatedNotistTarget,
  hasNotistErrorMarkup,
  sanitizeNotistHtml,
  type ActivatedNotistClickTarget,
  type EnhanceNotistDomOptions,
} from "../notist/documentHost";
import type { RenderDocumentResponse } from "../notist/types";
import {
  resolveVaultRelativeFromHref,
  type ParsedSourceReference,
} from "./contextBuilder";

export {
  extractCodeBlockLanguage,
  findActivatedNotistTarget,
  hasNotistErrorMarkup,
  type ActivatedNotistClickTarget,
};

/**
 * Virtual document path at the Vault root used for transient
 * `notist/evaluateDocument` + `@notist/html-wasm` calls. Never written to disk, never `didOpen`ed,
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

export const sanitizeNotistChatHtml = sanitizeNotistHtml;

/**
 * Strictly evaluates a `RenderDocumentResponse` so any compilation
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

export type EnhanceNotistChatDomOptions = EnhanceNotistDomOptions;

export function enhanceNotistChatDom(
  container: HTMLElement,
  options: EnhanceNotistChatDomOptions,
): () => void {
  return enhanceNotistDom(container, {
    ...options,
    enableCodePathRefs: options.enableCodePathRefs ?? true,
  });
}
