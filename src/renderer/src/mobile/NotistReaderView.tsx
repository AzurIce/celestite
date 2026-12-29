import { createEffect, createSignal, onSettled, Show } from "solid-js";
import { getNotistClient } from "../notist/client";
import {
  hasNotistErrorMarkup,
  sanitizeNotistHtml,
  scrollNotistHostToHeading,
} from "../notist/documentHost";
import { NotistDocumentHost } from "../notist/NotistDocumentHost";
import type { RenderedHeading } from "../notist/types";
import { findNotistElementForLine } from "../search/searchModel";
import { getTransport, isAuthStatusError } from "../transport";
import { renderMarkdownFallbackDocument } from "./markdownFallback";
import { getCachedRenderedDoc, putCachedRenderedDoc } from "./offlineCache";

export interface NotistReaderViewProps {
  relPath: string;
  vaultRoot: string;
  refreshTick: number;
  /** Optional preloaded raw text used for client-side `sourceMap` span computation. */
  sourceText?: string | null;
  pendingAnchor: string | null;
  targetLine?: number | null;
  onConsumeAnchor: () => void;
  onConsumeTargetLine?: () => void;
  onHeadingsChange: (headings: RenderedHeading[]) => void;
  onNavigateLink: (rawTarget: string) => void;
  onAuthRequired: () => void;
  onOfflineCacheState?: (fromCache: boolean) => void;
  getScrollContainer: () => HTMLElement | undefined;
  onHostRef?: (el: HTMLDivElement) => void;
  onContentRendered?: () => void;
}

interface RenderedState {
  path: string;
  html: string;
  title: string | null;
  fallback: boolean;
  fallbackReason?: string;
  fromOfflineCache?: boolean;
}

export function NotistReaderView(props: NotistReaderViewProps) {
  const notistClient = getNotistClient();
  const [hotReloadVersion, setHotReloadVersion] = createSignal(
    notistClient.getHotReloadVersion(),
  );
  const [rendered, setRendered] = createSignal<RenderedState | null>(null);
  const [loading, setLoading] = createSignal(true);
  const [error, setError] = createSignal<string | null>(null);
  let hostEl: HTMLDivElement | undefined;
  let reqSeq = 0;
  let flashTimer: ReturnType<typeof setTimeout> | null = null;
  let flashedEl: HTMLElement | null = null;

  const clearFlash = () => {
    if (flashTimer !== null) {
      clearTimeout(flashTimer);
      flashTimer = null;
    }
    if (flashedEl) {
      flashedEl.classList.remove("mobile-line-flash");
      flashedEl = null;
    }
  };

  onSettled(() => {
    setHotReloadVersion(notistClient.getHotReloadVersion());
    const unsub = notistClient.onHotReload(() => {
      setHotReloadVersion(notistClient.getHotReloadVersion());
    });
    return () => {
      unsub();
      clearFlash();
    };
  });

  const scrollToTargetLine = (
    line: number | null | undefined,
    preferInstant = false,
  ) => {
    if (!line || line < 1 || !hostEl) return;
    requestAnimationFrame(() => {
      if (!hostEl) return;
      const targetEl = findNotistElementForLine(hostEl, line);
      if (targetEl) {
        const rect = targetEl.getBoundingClientRect();
        const farAway = Math.abs(rect.top) > window.innerHeight * 1.25;
        targetEl.scrollIntoView({
          behavior: preferInstant || farAway ? "auto" : "smooth",
          block: "center",
        });
        clearFlash();
        // Force reflow so re-jumping to the same block restarts the animation
        targetEl.classList.remove("mobile-line-flash");
        void targetEl.offsetWidth;
        targetEl.classList.add("mobile-line-flash");
        flashedEl = targetEl;
        flashTimer = setTimeout(() => {
          flashTimer = null;
          if (flashedEl === targetEl) {
            targetEl.classList.remove("mobile-line-flash");
            flashedEl = null;
          }
        }, 1500);
      }
      props.onConsumeTargetLine?.();
    });
  };

  const scrollToPendingAnchor = () => {
    const anchor = props.pendingAnchor;
    if (!anchor || !hostEl) return;
    requestAnimationFrame(() => {
      if (!hostEl) return;
      scrollNotistHostToHeading(hostEl, anchor, {
        behavior: "smooth",
        block: "start",
      });
      props.onConsumeAnchor();
    });
  };

  createEffect(
    () => ({
      relPath: props.relPath,
      vaultRoot: props.vaultRoot,
      refreshTick: props.refreshTick,
      hotReload: hotReloadVersion(),
    }),
    ({ relPath, vaultRoot }) => {
      const seq = ++reqSeq;
      const prevRendered = rendered();
      const isSameFileRefresh = prevRendered?.path === relPath;
      const savedScrollTop = isSameFileRefresh
        ? (props.getScrollContainer()?.scrollTop ?? 0)
        : 0;

      if (!isSameFileRefresh) {
        setLoading(true);
        setError(null);
      }

      const restoreScrollIfNeeded = () => {
        if (isSameFileRefresh) {
          requestAnimationFrame(() => {
            const scroller = props.getScrollContainer();
            if (scroller) scroller.scrollTop = savedScrollTop;
          });
        } else if (props.targetLine && props.targetLine >= 1) {
          scrollToTargetLine(props.targetLine, true);
        } else {
          scrollToPendingAnchor();
        }
      };

      const renderAsync = async () => {
        const transport = getTransport();
        let fallbackReason: string | undefined;

        // 1. Primary path: Notist evaluateDocument + @notist/html-wasm
        try {
          let sourceForMap = props.sourceText ?? undefined;
          if (
            sourceForMap === undefined &&
            notistClient.supportsEvaluateDocument()
          ) {
            sourceForMap = await transport
              .readFile(relPath)
              .catch(() => undefined);
          }
          const res = await notistClient.renderEvaluatedDocument(
            vaultRoot,
            relPath,
            {
              source: sourceForMap,
              mathMode: "raw",
              sourceMap: true,
            },
          );

          if (seq !== reqSeq) return;

          if (
            res &&
            !res.error &&
            typeof res.html === "string" &&
            res.html.trim().length > 0 &&
            !hasNotistErrorMarkup(res.html)
          ) {
            const cleanHtml = sanitizeNotistHtml(res.html);
            if (cleanHtml.trim()) {
              const headings = Array.isArray(res.headings) ? res.headings : [];
              setRendered({
                path: relPath,
                html: cleanHtml,
                title: res.title ?? null,
                fallback: false,
                fromOfflineCache: false,
              });
              setLoading(false);
              setError(null);
              props.onHeadingsChange(headings);
              props.onOfflineCacheState?.(false);
              restoreScrollIfNeeded();
              queueMicrotask(() => props.onContentRendered?.());
              void putCachedRenderedDoc({
                path: relPath,
                html: cleanHtml,
                title: res.title ?? null,
                headings,
                fallback: false,
              });
              return;
            }
          }
          if (res?.error) {
            fallbackReason = res.error;
          } else {
            fallbackReason = "Notist 渲染暂不可用";
          }
        } catch (err) {
          if (seq !== reqSeq) return;
          if (isAuthStatusError(err)) {
            props.onAuthRequired();
            return;
          }
          fallbackReason = "Notist 渲染暂不可用";
        }

        // 2. Graceful fallback: read raw text and render via GFM + KaTeX (`orca/markdown.ts`)
        try {
          const rawText = await transport.readFile(relPath);
          if (seq !== reqSeq) return;
          const fb = renderMarkdownFallbackDocument(rawText, relPath);
          const cleanHtml = sanitizeNotistHtml(fb.html);
          setRendered({
            path: relPath,
            html: cleanHtml,
            title: null,
            fallback: true,
            fallbackReason,
            fromOfflineCache: false,
          });
          setLoading(false);
          setError(null);
          props.onHeadingsChange(fb.headings);
          restoreScrollIfNeeded();
          queueMicrotask(() => props.onContentRendered?.());
          void putCachedRenderedDoc({
            path: relPath,
            html: cleanHtml,
            title: null,
            headings: fb.headings,
            fallback: true,
          });
          return;
        } catch (err) {
          if (seq !== reqSeq) return;
          if (isAuthStatusError(err)) {
            props.onAuthRequired();
            return;
          }
        }

        // 3. Offline fallback: restore last rendered snapshot from IndexedDB
        const cached = await getCachedRenderedDoc(relPath);
        if (seq !== reqSeq) return;
        if (cached) {
          setRendered({
            path: relPath,
            html: cached.html,
            title: cached.title,
            fallback: cached.fallback,
            fromOfflineCache: true,
          });
          setLoading(false);
          setError(null);
          props.onHeadingsChange(cached.headings);
          props.onOfflineCacheState?.(true);
          restoreScrollIfNeeded();
          queueMicrotask(() => props.onContentRendered?.());
          return;
        }

        setLoading(false);
        setError("当前无法加载该文档，请检查网络或服务连接。");
        props.onHeadingsChange([]);
      };

      void renderAsync();
    },
  );

  // Also respond when pendingAnchor changes while same file is already loaded
  createEffect(
    () => ({ anchor: props.pendingAnchor, hasDoc: Boolean(rendered()) }),
    ({ anchor, hasDoc }) => {
      if (anchor && hasDoc) {
        scrollToPendingAnchor();
      }
    },
  );

  // Respond when targetLine changes while same file is already loaded (or right after load)
  createEffect(
    () => ({
      line: props.targetLine,
      renderedPath: rendered()?.path ?? null,
      relPath: props.relPath,
    }),
    ({ line, renderedPath, relPath }) => {
      if (line && line >= 1 && renderedPath === relPath) {
        scrollToTargetLine(line);
      }
    },
  );

  return (
    <article class="mobile-article-wrap">
      <Show when={loading() && !rendered()}>
        <div class="mobile-reader-status">正在渲染文档…</div>
      </Show>

      <Show when={!loading() && error() && !rendered()}>
        {(msg) => (
          <div class="mobile-reader-error">
            <p class="mobile-reader-error-title">文档加载失败</p>
            <p class="mobile-reader-error-detail">{msg()}</p>
          </div>
        )}
      </Show>

      <Show when={rendered()}>
        {(doc) => (
          <>
            <Show when={doc().fallback}>
              <div
                class="mobile-fallback-badge"
                title={doc().fallbackReason || "Markdown fallback"}
              >
                <span class="mobile-fallback-dot" aria-hidden="true" />
                <span>Markdown 回退渲染</span>
              </div>
            </Show>
            <NotistDocumentHost
              variant="article"
              enableCodePathRefs={false}
              html={doc().html}
              vaultRoot={props.vaultRoot}
              onHostRef={(el) => {
                hostEl = el;
                props.onHostRef?.(el);
              }}
              onOpenEditorLink={(target) => {
                props.onNavigateLink(target);
                return true;
              }}
              onOpenReference={(ref) => {
                if (ref.relPath) {
                  props.onNavigateLink(ref.relPath);
                }
              }}
              onOpenExternalUrl={(href) => {
                window.open(href, "_blank", "noopener,noreferrer");
              }}
            />
          </>
        )}
      </Show>
    </article>
  );
}
