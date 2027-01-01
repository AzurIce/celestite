import { createEffect, createSignal, onSettled, Show } from "solid-js";
import { getNotistClient } from "../notist/client";
import {
  sanitizeNotistHtml,
  scrollNotistHostToHeading,
} from "../notist/documentHost";
import { NotistDocumentHost } from "../notist/NotistDocumentHost";
import type { RenderedHeading } from "../notist/types";
import { findNotistElementForLine } from "../search/searchModel";
import { getTransport, isAuthStatusError } from "../transport";
import { renderMarkdownFallbackDocument } from "./markdownFallback";
import {
  classifyNotistFallbackReason,
  formatFallbackReasonText,
  isEmptyOrFrontmatterOnlyDocument,
  isOfflineOrNetworkError,
  shouldOverwriteOfflineCacheEntry,
  shouldPreferOfflineNotistSnapshot,
  type NotistFallbackDiagnostic,
} from "./notistFallback";
import {
  getCachedRenderedDoc,
  putCachedRenderedDoc,
  type CachedRenderedDoc,
} from "./offlineCache";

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
  fallbackDiagnostic?: NotistFallbackDiagnostic;
  emptyDocument?: boolean;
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
  const [fallbackExpanded, setFallbackExpanded] = createSignal(false);
  const [retryTick, setRetryTick] = createSignal(0);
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
      retry: retryTick(),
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
        setFallbackExpanded(false);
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
        let prefetchedSource = props.sourceText ?? undefined;
        let prefetchedFromSwOfflineCache = false;
        let step1Err: unknown;
        let fallbackDiag: NotistFallbackDiagnostic | null = null;

        const readFileWithOfflineFlag = async (): Promise<{
          text: string;
          fromSwOfflineCache: boolean;
        }> => {
          let fromSwOfflineCache = false;
          const unsub = transport.onOfflineCacheChange?.((fromCache) => {
            if (fromCache) fromSwOfflineCache = true;
          });
          try {
            const text = await transport.readFile(relPath);
            return { text, fromSwOfflineCache };
          } finally {
            unsub?.();
          }
        };

        // 1. Primary path: Notist evaluateDocument + @notist/html-wasm
        try {
          if (
            prefetchedSource === undefined &&
            notistClient.supportsEvaluateDocument()
          ) {
            const read = await readFileWithOfflineFlag().catch(() => null);
            if (seq !== reqSeq) return;
            if (read) {
              prefetchedSource = read.text;
              prefetchedFromSwOfflineCache = read.fromSwOfflineCache;
            }
          }
          const res = await notistClient.renderEvaluatedDocument(
            vaultRoot,
            relPath,
            {
              source: prefetchedSource,
              mathMode: "raw",
              sourceMap: true,
            },
          );

          if (seq !== reqSeq) return;

          if (res && !res.error && typeof res.html === "string") {
            const cleanHtml = sanitizeNotistHtml(res.html);
            if (cleanHtml.trim().length > 0) {
              const headings = Array.isArray(res.headings) ? res.headings : [];
              setRendered({
                path: relPath,
                html: cleanHtml,
                title: res.title ?? null,
                fallback: false,
                emptyDocument: false,
                fromOfflineCache: false,
              });
              setFallbackExpanded(false);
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

            let sourceForEmptyCheck = prefetchedSource;
            if (sourceForEmptyCheck === undefined) {
              const read = await readFileWithOfflineFlag().catch(() => null);
              if (seq !== reqSeq) return;
              if (read) {
                sourceForEmptyCheck = read.text;
                prefetchedSource = read.text;
                prefetchedFromSwOfflineCache = read.fromSwOfflineCache;
              }
            }

            if (
              sourceForEmptyCheck !== undefined &&
              isEmptyOrFrontmatterOnlyDocument(sourceForEmptyCheck)
            ) {
              setRendered({
                path: relPath,
                html: "",
                title: res.title ?? null,
                fallback: false,
                emptyDocument: true,
                fromOfflineCache: false,
              });
              setFallbackExpanded(false);
              setLoading(false);
              setError(null);
              props.onHeadingsChange([]);
              props.onOfflineCacheState?.(false);
              restoreScrollIfNeeded();
              queueMicrotask(() => props.onContentRendered?.());
              void putCachedRenderedDoc({
                path: relPath,
                html: "",
                title: res.title ?? null,
                headings: [],
                fallback: false,
              });
              return;
            }

            fallbackDiag = classifyNotistFallbackReason({
              emptyHtmlForNonEmptySource: true,
            });
          } else if (res?.error) {
            fallbackDiag = classifyNotistFallbackReason({
              evalError: res.error,
            });
          } else {
            fallbackDiag = classifyNotistFallbackReason({
              responseWasNull: res === null,
            });
          }
        } catch (err) {
          if (seq !== reqSeq) return;
          if (isAuthStatusError(err)) {
            props.onAuthRequired();
            return;
          }
          step1Err = err;
          fallbackDiag = classifyNotistFallbackReason({ err });
        }

        const online =
          typeof navigator !== "undefined" ? navigator.onLine : true;
        const isOfflineOrNetwork = isOfflineOrNetworkError(step1Err, online);
        const existingCached = await getCachedRenderedDoc(relPath);
        if (seq !== reqSeq) return;

        const restoreCachedSnapshot = (cached: CachedRenderedDoc) => {
          const isEmpty = !cached.fallback && cached.html.trim().length === 0;
          if (cached.fallback) {
            const diag =
              fallbackDiag ??
              classifyNotistFallbackReason({ err: step1Err, online });
            const reason = formatFallbackReasonText(diag);
            console.warn("[NotistReaderView] Falling back to Markdown:", {
              relPath,
              reason,
              err: step1Err,
            });
            setRendered({
              path: relPath,
              html: cached.html,
              title: cached.title,
              fallback: true,
              fallbackReason: reason,
              fallbackDiagnostic: diag,
              emptyDocument: false,
              fromOfflineCache: true,
            });
          } else {
            setRendered({
              path: relPath,
              html: cached.html,
              title: cached.title,
              fallback: false,
              emptyDocument: isEmpty,
              fromOfflineCache: true,
            });
            setFallbackExpanded(false);
          }
          setLoading(false);
          setError(null);
          props.onHeadingsChange(cached.headings);
          props.onOfflineCacheState?.(true);
          restoreScrollIfNeeded();
          queueMicrotask(() => props.onContentRendered?.());
        };

        // 1b. Offline/network failure with a high-fidelity IndexedDB Notist snapshot:
        // restore it directly instead of letting sw.js `/api/fs/read` force Markdown fallback.
        if (
          shouldPreferOfflineNotistSnapshot({
            isOfflineOrNetworkFailure: isOfflineOrNetwork,
            readFromSwOfflineCache: prefetchedFromSwOfflineCache,
            cachedSnapshot: existingCached,
          }) &&
          existingCached
        ) {
          restoreCachedSnapshot(existingCached);
          return;
        }

        // 2. Graceful fallback: read raw text and render via GFM + KaTeX (`orca/markdown.ts`)
        try {
          let rawText: string;
          let fromSwOfflineCache = prefetchedFromSwOfflineCache;
          if (prefetchedSource !== undefined) {
            rawText = prefetchedSource;
          } else {
            const read = await readFileWithOfflineFlag();
            if (seq !== reqSeq) return;
            rawText = read.text;
            fromSwOfflineCache = read.fromSwOfflineCache;
          }

          if (
            shouldPreferOfflineNotistSnapshot({
              isOfflineOrNetworkFailure: isOfflineOrNetwork,
              readFromSwOfflineCache: fromSwOfflineCache,
              cachedSnapshot: existingCached,
            }) &&
            existingCached
          ) {
            restoreCachedSnapshot(existingCached);
            return;
          }

          const diag =
            fallbackDiag ??
            classifyNotistFallbackReason({ err: step1Err, online });
          const reason = formatFallbackReasonText(diag);
          console.warn("[NotistReaderView] Falling back to Markdown:", {
            relPath,
            reason,
            err: step1Err,
          });

          const fb = renderMarkdownFallbackDocument(rawText, relPath);
          const cleanHtml = sanitizeNotistHtml(fb.html);
          setRendered({
            path: relPath,
            html: cleanHtml,
            title: null,
            fallback: true,
            fallbackReason: reason,
            fallbackDiagnostic: diag,
            emptyDocument: false,
            fromOfflineCache: fromSwOfflineCache,
          });
          setLoading(false);
          setError(null);
          props.onHeadingsChange(fb.headings);
          props.onOfflineCacheState?.(fromSwOfflineCache);
          restoreScrollIfNeeded();
          queueMicrotask(() => props.onContentRendered?.());
          if (shouldOverwriteOfflineCacheEntry(existingCached, true)) {
            void putCachedRenderedDoc({
              path: relPath,
              html: cleanHtml,
              title: null,
              headings: fb.headings,
              fallback: true,
            });
          }
          return;
        } catch (err) {
          if (seq !== reqSeq) return;
          if (isAuthStatusError(err)) {
            props.onAuthRequired();
            return;
          }
        }

        // 3. Offline fallback: restore last rendered snapshot from IndexedDB
        if (existingCached) {
          restoreCachedSnapshot(existingCached);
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
              <div class="mobile-fallback-region">
                <button
                  type="button"
                  class={{
                    "mobile-fallback-badge": true,
                    "is-expanded": fallbackExpanded(),
                  }}
                  aria-expanded={fallbackExpanded() ? "true" : "false"}
                  aria-controls="mobile-fallback-card"
                  title={doc().fallbackReason || "Markdown fallback"}
                  onClick={() => setFallbackExpanded((prev) => !prev)}
                >
                  <span class="mobile-fallback-dot" aria-hidden="true" />
                  <span>Markdown 回退渲染</span>
                  <svg
                    class="mobile-fallback-chevron"
                    width="11"
                    height="11"
                    viewBox="0 0 12 12"
                    fill="none"
                    stroke="currentColor"
                    stroke-width="1.5"
                    stroke-linecap="round"
                    stroke-linejoin="round"
                    aria-hidden="true"
                  >
                    <path d="M3 4.5 6 7.5 9 4.5" />
                  </svg>
                </button>

                <Show when={fallbackExpanded()}>
                  <div
                    id="mobile-fallback-card"
                    class="mobile-fallback-card"
                    role="region"
                    aria-label="回退渲染原因"
                  >
                    <div class="mobile-fallback-card-body">
                      <p class="mobile-fallback-card-summary">
                        {doc().fallbackDiagnostic?.summary ||
                          doc().fallbackReason ||
                          "Notist 渲染暂不可用"}
                      </p>
                      <Show
                        when={
                          doc().fallbackDiagnostic?.detail &&
                          doc().fallbackDiagnostic?.detail !==
                            doc().fallbackDiagnostic?.summary
                        }
                      >
                        <p class="mobile-fallback-card-detail">
                          {doc().fallbackDiagnostic?.detail}
                        </p>
                      </Show>
                    </div>
                    <div class="mobile-fallback-card-actions">
                      <Show
                        when={doc().fallbackDiagnostic?.action === "reload"}
                        fallback={
                          <button
                            type="button"
                            class="mobile-fallback-action-btn"
                            onClick={() => {
                              setFallbackExpanded(false);
                              setRetryTick((t) => t + 1);
                            }}
                          >
                            重试
                          </button>
                        }
                      >
                        <button
                          type="button"
                          class="mobile-fallback-action-btn is-primary"
                          onClick={() => window.location.reload()}
                        >
                          刷新页面
                        </button>
                      </Show>
                    </div>
                  </div>
                </Show>
              </div>
            </Show>
            <Show
              when={!doc().emptyDocument}
              fallback={
                <div
                  class="mobile-empty-document"
                  ref={(el) => {
                    hostEl = el;
                    props.onHostRef?.(el);
                  }}
                >
                  空文档
                </div>
              }
            >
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
            </Show>
          </>
        )}
      </Show>
    </article>
  );
}
