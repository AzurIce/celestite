import type { Mermaid, MermaidConfig } from "mermaid";

export type MermaidThemeMode = "light" | "dark";

export function isMermaidInfoString(info: string): boolean {
  const trimmed = info.trim();
  if (!trimmed) return false;
  const lang = trimmed.split(/[\s{]/, 1)[0]?.toLowerCase() ?? "";
  return lang === "mermaid";
}

export interface MermaidRenderResult {
  svg: string | null;
  error: string | null;
}

const MAX_CACHE_ENTRIES = 128;

const UI_FONT_STACK =
  '"Inter", -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Noto Sans CJK SC", sans-serif';

const svgCache = new Map<string, string>();
const inflightRenders = new Map<string, Promise<MermaidRenderResult>>();

let mermaidPromise: Promise<Mermaid> | null = null;
let initializedTheme: MermaidThemeMode | null = null;
let renderQueue: Promise<void> = Promise.resolve();
let renderSeq = 0;

const themeListeners = new Set<(theme: MermaidThemeMode) => void>();
let themeObserver: MutationObserver | null = null;
let lastObservedTheme: MermaidThemeMode | null = null;

export function getCurrentMermaidTheme(): MermaidThemeMode {
  if (typeof document === "undefined") return "light";
  return document.documentElement.dataset.theme === "dark" ? "dark" : "light";
}

export function subscribeMermaidTheme(
  listener: (theme: MermaidThemeMode) => void,
): () => void {
  themeListeners.add(listener);

  if (
    !themeObserver &&
    typeof document !== "undefined" &&
    typeof MutationObserver !== "undefined"
  ) {
    lastObservedTheme = getCurrentMermaidTheme();
    themeObserver = new MutationObserver(() => {
      const next = getCurrentMermaidTheme();
      if (next === lastObservedTheme) return;
      lastObservedTheme = next;
      for (const cb of themeListeners) {
        cb(next);
      }
    });
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme"],
    });
  }

  return () => {
    themeListeners.delete(listener);
    if (themeListeners.size === 0 && themeObserver) {
      themeObserver.disconnect();
      themeObserver = null;
      lastObservedTheme = null;
    }
  };
}

function cacheKey(theme: MermaidThemeMode, trimmedSource: string): string {
  return `${theme}\0${trimmedSource}`;
}

function getFromCache(key: string): string | undefined {
  const hit = svgCache.get(key);
  if (hit !== undefined) {
    // Refresh LRU order
    svgCache.delete(key);
    svgCache.set(key, hit);
  }
  return hit;
}

function putInCache(key: string, svg: string): void {
  if (svgCache.has(key)) {
    svgCache.delete(key);
  }
  svgCache.set(key, svg);
  if (svgCache.size > MAX_CACHE_ENTRIES) {
    const oldest = svgCache.keys().next().value;
    if (oldest !== undefined) {
      svgCache.delete(oldest);
    }
  }
}

export function getCachedMermaidSvg(
  source: string,
  theme: MermaidThemeMode,
): string | undefined {
  const trimmed = source.trim();
  if (!trimmed) return undefined;
  return getFromCache(cacheKey(theme, trimmed));
}

function buildMermaidConfig(theme: MermaidThemeMode): MermaidConfig {
  const isDark = theme === "dark";

  return {
    startOnLoad: false,
    securityLevel: "strict",
    suppressErrorRendering: true,
    theme: "base",
    fontFamily: UI_FONT_STACK,
    flowchart: {
      useMaxWidth: true,
      htmlLabels: true,
      curve: "basis",
    },
    sequence: {
      useMaxWidth: true,
    },
    gantt: {
      useMaxWidth: true,
    },
    themeVariables: isDark
      ? {
          darkMode: true,
          background: "#121213",
          fontFamily: UI_FONT_STACK,
          fontSize: "13px",
          primaryColor: "#1e1e21",
          primaryTextColor: "#ececee",
          primaryBorderColor: "#3f3f46",
          secondaryColor: "#252529",
          secondaryTextColor: "#ececee",
          secondaryBorderColor: "#3f3f46",
          tertiaryColor: "#18181b",
          tertiaryTextColor: "#a0a0a8",
          tertiaryBorderColor: "#323238",
          lineColor: "#8a8a93",
          textColor: "#ececee",
          mainBkg: "#1e1e21",
          nodeBorder: "#46464f",
          clusterBkg: "#1a1a1d",
          clusterBorder: "#36363d",
          edgeLabelBackground: "#161617",
          noteBkgColor: "#222226",
          noteTextColor: "#ececee",
          noteBorderColor: "#3f3f46",
          actorBkg: "#1e1e21",
          actorBorder: "#46464f",
          actorTextColor: "#ececee",
          actorLineColor: "#686870",
          signalColor: "#a0a0a8",
          signalTextColor: "#ececee",
          labelBoxBkgColor: "#1a1a1d",
          labelBoxBorderColor: "#36363d",
          labelTextColor: "#ececee",
          loopTextColor: "#a0a0a8",
          activationBorderColor: "#52525b",
          activationBkgColor: "#27272a",
        }
      : {
          darkMode: false,
          background: "#f7f7f6",
          fontFamily: UI_FONT_STACK,
          fontSize: "13px",
          primaryColor: "#ffffff",
          primaryTextColor: "#18181b",
          primaryBorderColor: "#d4d4d8",
          secondaryColor: "#f0f0ef",
          secondaryTextColor: "#18181b",
          secondaryBorderColor: "#d4d4d8",
          tertiaryColor: "#f7f7f6",
          tertiaryTextColor: "#52525b",
          tertiaryBorderColor: "#e4e4e7",
          lineColor: "#71717a",
          textColor: "#18181b",
          mainBkg: "#ffffff",
          nodeBorder: "#c4c4cc",
          clusterBkg: "#f4f4f5",
          clusterBorder: "#d4d4d8",
          edgeLabelBackground: "#f7f7f6",
          noteBkgColor: "#f4f4f5",
          noteTextColor: "#18181b",
          noteBorderColor: "#d4d4d8",
          actorBkg: "#ffffff",
          actorBorder: "#c4c4cc",
          actorTextColor: "#18181b",
          actorLineColor: "#a1a1aa",
          signalColor: "#52525b",
          signalTextColor: "#18181b",
          labelBoxBkgColor: "#f7f7f6",
          labelBoxBorderColor: "#d4d4d8",
          labelTextColor: "#18181b",
          loopTextColor: "#52525b",
          activationBorderColor: "#a1a1aa",
          activationBkgColor: "#f4f4f5",
        },
  };
}

async function loadMermaid(): Promise<Mermaid> {
  if (!mermaidPromise) {
    mermaidPromise = import("mermaid").then((mod) => mod.default);
  }
  return mermaidPromise;
}

function cleanupTempElements(id: string): void {
  if (typeof document === "undefined") return;
  document.getElementById(id)?.remove();
  document.getElementById(`d${id}`)?.remove();
}

function formatMermaidError(err: unknown): string {
  if (err instanceof Error && err.message) {
    return err.message.trim();
  }
  if (typeof err === "string" && err.trim()) {
    return err.trim();
  }
  if (err && typeof err === "object" && "str" in err) {
    const str = (err as { str?: unknown }).str;
    if (typeof str === "string" && str.trim()) return str.trim();
  }
  return "Invalid Mermaid diagram syntax";
}

/**
 * Renders a Mermaid diagram to an SVG string using the active theme.
 * Calls are deduplicated, serialized through a single queue (so global Mermaid
 * theme initialization never races), and cached in an LRU map.
 */
export function renderMermaidDiagram(
  source: string,
  theme: MermaidThemeMode,
): Promise<MermaidRenderResult> {
  const trimmed = source.trim();
  if (!trimmed) {
    return Promise.resolve({ svg: null, error: null });
  }

  const key = cacheKey(theme, trimmed);
  const cached = getFromCache(key);
  if (cached !== undefined) {
    return Promise.resolve({ svg: cached, error: null });
  }

  const inflight = inflightRenders.get(key);
  if (inflight) return inflight;

  const task = new Promise<MermaidRenderResult>((resolve) => {
    renderQueue = renderQueue
      .catch(() => {})
      .then(async () => {
        const rechecked = getFromCache(key);
        if (rechecked !== undefined) {
          resolve({ svg: rechecked, error: null });
          return;
        }

        const id = `celestite-mermaid-${++renderSeq}`;
        try {
          const mermaid = await loadMermaid();
          if (initializedTheme !== theme) {
            mermaid.initialize(buildMermaidConfig(theme));
            initializedTheme = theme;
          }
          const { svg } = await mermaid.render(id, trimmed);
          putInCache(key, svg);
          resolve({ svg, error: null });
        } catch (err) {
          resolve({ svg: null, error: formatMermaidError(err) });
        } finally {
          cleanupTempElements(id);
        }
      });
  }).finally(() => {
    inflightRenders.delete(key);
  });

  inflightRenders.set(key, task);
  return task;
}
