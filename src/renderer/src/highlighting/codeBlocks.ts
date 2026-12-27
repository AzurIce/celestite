import {
  languageForInjection,
  type LanguageId,
} from "../../../shared/languages";
import type { Highlight, TokenKind } from "./tokens";

export const DEFAULT_CODE_HIGHLIGHT_CACHE_MAX_ENTRIES = 500;

export function makeCodeHighlightKey(lang: string, text: string): string {
  return `${lang}\0${text}`;
}

export function resolveCodeBlockLanguage(
  rawLang: string | null | undefined,
): LanguageId | undefined {
  if (!rawLang) return undefined;
  const trimmed = rawLang.trim();
  if (!trimmed) return undefined;
  return languageForInjection(trimmed);
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * Renders Tree-sitter `Highlight[]` spans (which may nest or overlap, ordered
 * outer-before-inner as returned by `highlightsFor`) into flat, valid HTML
 * using Celestite's closed `.cm-hl-*` vocabulary.
 */
export function highlightsToHtml(
  text: string,
  tokens: readonly Highlight[],
): string {
  if (!text) return "";
  if (tokens.length === 0) return escapeHtml(text);

  const len = text.length;
  interface BoundaryEvent {
    pos: number;
    delta: 1 | -1;
    index: number;
  }

  const events: BoundaryEvent[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    const from = Math.max(0, Math.min(tok.from, len));
    const to = Math.max(from, Math.min(tok.to, len));
    if (to <= from) continue;
    events.push({ pos: from, delta: 1, index: i });
    events.push({ pos: to, delta: -1, index: i });
  }

  if (events.length === 0) return escapeHtml(text);

  events.sort((a, b) => a.pos - b.pos || a.delta - b.delta);

  const active = new Set<number>();
  let out = "";
  let cursor = 0;
  let pendingKind: TokenKind | null = null;
  let pendingText = "";

  const flushPending = () => {
    if (!pendingText) return;
    const escaped = escapeHtml(pendingText);
    if (pendingKind && pendingKind !== "plain") {
      out += `<span class="cm-hl-${pendingKind}">${escaped}</span>`;
    } else {
      out += escaped;
    }
    pendingText = "";
    pendingKind = null;
  };

  const emitSlice = (from: number, to: number, kind: TokenKind | null) => {
    if (to <= from) return;
    const normalizedKind: TokenKind | null = kind === "plain" ? null : kind;
    const chunk = text.slice(from, to);
    if (pendingText && pendingKind === normalizedKind) {
      pendingText += chunk;
    } else {
      flushPending();
      pendingKind = normalizedKind;
      pendingText = chunk;
    }
  };

  const pickActiveKind = (): TokenKind | null => {
    if (active.size === 0) return null;
    let bestIdx = -1;
    for (const idx of active) {
      if (idx > bestIdx) bestIdx = idx;
    }
    return bestIdx >= 0 ? tokens[bestIdx]!.kind : null;
  };

  let i = 0;
  while (i < events.length) {
    const pos = events[i]!.pos;
    if (pos > cursor) {
      emitSlice(cursor, pos, pickActiveKind());
      cursor = pos;
    }
    while (i < events.length && events[i]!.pos === pos) {
      const ev = events[i]!;
      if (ev.delta === 1) {
        active.add(ev.index);
      } else {
        active.delete(ev.index);
      }
      i += 1;
    }
  }

  if (cursor < len) {
    emitSlice(cursor, len, null);
  }
  flushPending();
  return out;
}

export class CodeHighlightLruCache {
  private readonly maxEntries: number;
  private readonly entries = new Map<string, string>();

  constructor(maxEntries = DEFAULT_CODE_HIGHLIGHT_CACHE_MAX_ENTRIES) {
    this.maxEntries = Math.max(1, maxEntries);
  }

  get size(): number {
    return this.entries.size;
  }

  get(key: string): string | undefined {
    const hit = this.entries.get(key);
    if (hit !== undefined) {
      this.entries.delete(key);
      this.entries.set(key, hit);
    }
    return hit;
  }

  getByLangText(lang: string, text: string): string | undefined {
    return this.get(makeCodeHighlightKey(lang, text));
  }

  set(key: string, html: string): void {
    if (this.entries.has(key)) {
      this.entries.delete(key);
    }
    this.entries.set(key, html);
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  setByLangText(lang: string, text: string, html: string): void {
    this.set(makeCodeHighlightKey(lang, text), html);
  }

  clear(): void {
    this.entries.clear();
  }
}

export const codeHighlightCache = new CodeHighlightLruCache(
  DEFAULT_CODE_HIGHLIGHT_CACHE_MAX_ENTRIES,
);
