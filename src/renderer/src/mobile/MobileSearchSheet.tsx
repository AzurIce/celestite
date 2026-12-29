import type { VaultSearchMatch } from "@shared/ipc";
import {
  createEffect,
  createMemo,
  createSignal,
  For,
  onSettled,
  Show,
} from "solid-js";
import { renderFileTypeIcon } from "../components/FileIcons";
import {
  ChevronDownIcon,
  ChevronRightIcon,
  CloseIcon,
} from "../components/Icons";
import {
  buildMobileFileJumpSections,
  groupSearchMatchesByFile,
  isSearchAbortError,
} from "../search/searchModel";
import { getTransport, isAuthStatusError } from "../transport";
import type { RecentReadEntry } from "./mode";

export interface MobileSearchSheetProps {
  open: boolean;
  activeScopePath: string;
  activeScopeName: string;
  allFiles: readonly string[];
  recentReads?: readonly RecentReadEntry[];
  showHiddenFiles?: boolean;
  onEnsureFileIndex: () => void;
  onOpenFile: (relPath: string, line?: number) => void;
  onAuthRequired: () => void;
  onClose: () => void;
}

type SearchTab = "files" | "content";

export function MobileSearchSheet(props: MobileSearchSheetProps) {
  let inputEl: HTMLInputElement | undefined;
  let resultsEl: HTMLDivElement | undefined;
  const [tab, setTab] = createSignal<SearchTab>("files");
  const [query, setQuery] = createSignal("");
  const [useScope, setUseScope] = createSignal(true);
  const [caseSensitive, setCaseSensitive] = createSignal(false);
  const [regex, setRegex] = createSignal(false);
  const [matches, setMatches] = createSignal<VaultSearchMatch[]>([]);
  const [truncated, setTruncated] = createSignal(false);
  const [invalidRegex, setInvalidRegex] = createSignal<string | null>(null);
  const [searching, setSearching] = createSignal(false);
  const [searchError, setSearchError] = createSignal<string | null>(null);
  const [collapsedFiles, setCollapsedFiles] = createSignal<
    Record<string, boolean>
  >({});
  const [activeIndex, setActiveIndex] = createSignal(0);

  let searchSeq = 0;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let activeAbort: AbortController | null = null;

  const effectiveScope = createMemo(() =>
    useScope() && props.activeScopePath ? props.activeScopePath : "",
  );

  const fileSections = createMemo(() =>
    buildMobileFileJumpSections({
      files: props.allFiles,
      recentReads: props.recentReads ?? [],
      query: query(),
      scope: effectiveScope(),
      limit: 60,
    }),
  );

  const contentGroups = createMemo(() => groupSearchMatchesByFile(matches()));

  const visibleContentHits = createMemo(() => {
    const collapsed = collapsedFiles();
    const flat: VaultSearchMatch[] = [];
    for (const group of contentGroups()) {
      if (collapsed[group.path]) continue;
      for (const m of group.matches) {
        flat.push(m);
      }
    }
    return flat;
  });

  const visibleActionCount = createMemo(() =>
    tab() === "files"
      ? fileSections().flat.length
      : visibleContentHits().length,
  );

  createEffect(
    () => [tab(), query(), visibleActionCount()] as const,
    () => {
      setActiveIndex(0);
    },
  );

  // Focus input & load file index when opening search sheet
  createEffect(
    () => props.open,
    (isOpen) => {
      if (!isOpen) {
        if (activeAbort) {
          activeAbort.abort();
          activeAbort = null;
        }
        return;
      }
      props.onEnsureFileIndex();
      requestAnimationFrame(() => {
        inputEl?.focus();
      });
    },
  );

  // Debounced full-text vault search with AbortController cancellation
  createEffect(
    () => ({
      open: props.open,
      tab: tab(),
      q: query().trim(),
      scope: effectiveScope(),
      cs: caseSensitive(),
      rx: regex(),
      includeHidden: Boolean(props.showHiddenFiles),
    }),
    ({ open, tab: activeTab, q, scope, cs, rx, includeHidden }) => {
      if (debounceTimer !== null) {
        clearTimeout(debounceTimer);
        debounceTimer = null;
      }
      if (activeAbort) {
        activeAbort.abort();
        activeAbort = null;
      }
      if (!open || activeTab !== "content" || q.length === 0) {
        setMatches([]);
        setTruncated(false);
        setInvalidRegex(null);
        setSearching(false);
        setSearchError(null);
        setCollapsedFiles({});
        return;
      }

      const seq = ++searchSeq;
      setSearching(true);
      setSearchError(null);
      setInvalidRegex(null);

      debounceTimer = setTimeout(() => {
        debounceTimer = null;
        const ac = new AbortController();
        activeAbort = ac;
        void getTransport()
          .searchVault(
            q,
            {
              ...(scope ? { scope } : {}),
              caseSensitive: cs,
              regex: rx,
              includeHidden,
              maxResults: 120,
              maxMatchesPerFile: 10,
              queryId: "mobile-search",
            },
            ac.signal,
          )
          .then((res) => {
            if (seq !== searchSeq || ac.signal.aborted) return;
            setInvalidRegex(res.invalidRegex ?? null);
            setMatches(res.matches ?? []);
            setTruncated(Boolean(res.truncated));
            setCollapsedFiles({});
            setSearching(false);
          })
          .catch((err) => {
            if (
              seq !== searchSeq ||
              isSearchAbortError(err) ||
              ac.signal.aborted
            ) {
              return;
            }
            if (isAuthStatusError(err)) {
              props.onAuthRequired();
              return;
            }
            setSearchError(err instanceof Error ? err.message : "搜索失败");
            setSearching(false);
          });
      }, 200);

      return () => {
        if (debounceTimer !== null) {
          clearTimeout(debounceTimer);
          debounceTimer = null;
        }
        if (activeAbort) {
          activeAbort.abort();
          activeAbort = null;
        }
      };
    },
  );

  const scrollActiveIntoView = (idx: number) => {
    const el = resultsEl?.querySelector<HTMLElement>(
      `[data-mobile-search-idx="${idx}"]`,
    );
    el?.scrollIntoView({ block: "nearest" });
  };

  const activateCurrentIndex = () => {
    const idx = activeIndex();
    if (tab() === "files") {
      const item = fileSections().flat[idx];
      if (!item) return;
      props.onOpenFile(item.path);
      props.onClose();
      return;
    }
    const hit = visibleContentHits()[idx];
    if (!hit) return;
    props.onOpenFile(hit.path, hit.line);
    props.onClose();
  };

  const handleInputKeyDown = (e: KeyboardEvent) => {
    const count = visibleActionCount();
    if (e.key === "ArrowDown") {
      e.preventDefault();
      if (count === 0) return;
      const next = (activeIndex() + 1) % count;
      setActiveIndex(next);
      scrollActiveIntoView(next);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      if (count === 0) return;
      const next = (activeIndex() - 1 + count) % count;
      setActiveIndex(next);
      scrollActiveIntoView(next);
    } else if (e.key === "Enter") {
      if (count > 0) {
        e.preventDefault();
        activateCurrentIndex();
      }
    }
  };

  onSettled(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && props.open) {
        props.onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      if (debounceTimer !== null) clearTimeout(debounceTimer);
      if (activeAbort) {
        activeAbort.abort();
        activeAbort = null;
      }
    };
  });

  const toggleGroupCollapsed = (path: string) => {
    setCollapsedFiles((prev) => ({
      ...prev,
      [path]: !prev[path],
    }));
  };

  const renderSnippet = (m: VaultSearchMatch) => {
    const text = m.lineText;
    const start = Math.max(0, Math.min(text.length, m.matchStart));
    const end = Math.max(start, Math.min(text.length, m.matchEnd));
    if (start >= end) return <span>{text}</span>;
    return (
      <>
        <span>{text.slice(0, start)}</span>
        <mark class="mobile-search-mark">{text.slice(start, end)}</mark>
        <span>{text.slice(end)}</span>
      </>
    );
  };

  // Compute flat keyboard index offset for each content group
  const groupHitOffsets = createMemo(() => {
    const collapsed = collapsedFiles();
    const map = new Map<string, number>();
    let offset = 0;
    for (const g of contentGroups()) {
      map.set(g.path, offset);
      if (!collapsed[g.path]) {
        offset += g.matches.length;
      }
    }
    return map;
  });

  return (
    <Show when={props.open}>
      <div
        class="mobile-search-fullscreen"
        role="dialog"
        aria-modal="true"
        aria-label="搜索 Vault"
      >
        <header class="mobile-search-header">
          <div class="mobile-search-input-wrap">
            <input
              ref={(el) => {
                inputEl = el;
              }}
              type="search"
              class="mobile-search-input"
              placeholder={
                tab() === "files"
                  ? "输入文件名快速跳转…"
                  : "全文检索 Vault 内容…"
              }
              value={query()}
              onInput={(e) => setQuery(e.currentTarget.value)}
              onKeyDown={handleInputKeyDown}
              enterkeyhint="search"
              aria-label="搜索关键词"
            />
            <Show when={query().length > 0}>
              <button
                type="button"
                class="mobile-search-clear"
                aria-label="清除搜索"
                onClick={() => {
                  setQuery("");
                  inputEl?.focus();
                }}
              >
                <CloseIcon size={12} />
              </button>
            </Show>
          </div>
          <button
            type="button"
            class="mobile-search-cancel"
            onClick={props.onClose}
          >
            取消
          </button>
        </header>

        <div class="mobile-search-controls">
          <div class="mobile-search-tabs" role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={tab() === "files" ? "true" : "false"}
              class={{
                "mobile-search-tab": true,
                "is-active": tab() === "files",
              }}
              onClick={() => setTab("files")}
            >
              文件跳转
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab() === "content" ? "true" : "false"}
              class={{
                "mobile-search-tab": true,
                "is-active": tab() === "content",
              }}
              onClick={() => setTab("content")}
            >
              全文检索
            </button>
          </div>

          <div class="mobile-search-controls-right">
            <Show when={tab() === "content"}>
              <button
                type="button"
                class={{
                  "mobile-search-opt-btn": true,
                  "is-active": caseSensitive(),
                }}
                aria-pressed={caseSensitive() ? "true" : "false"}
                aria-label="区分大小写"
                title="区分大小写"
                onClick={() => setCaseSensitive((v) => !v)}
              >
                Aa
              </button>
              <button
                type="button"
                class={{
                  "mobile-search-opt-btn": true,
                  "is-active": regex(),
                }}
                aria-pressed={regex() ? "true" : "false"}
                aria-label="正则表达式"
                title="正则表达式"
                onClick={() => setRegex((v) => !v)}
              >
                .*
              </button>
            </Show>

            <Show when={props.activeScopePath}>
              <button
                type="button"
                class={{
                  "mobile-scope-toggle": true,
                  "is-active": useScope(),
                }}
                onClick={() => setUseScope((prev) => !prev)}
              >
                {useScope() ? `范围: ${props.activeScopeName}` : "全库"}
              </button>
            </Show>
          </div>
        </div>

        <div
          ref={(el) => {
            resultsEl = el;
          }}
          class="mobile-search-results"
        >
          <Show when={tab() === "files"}>
            <Show
              when={fileSections().flat.length > 0}
              fallback={
                <div class="mobile-sheet-empty">
                  {props.allFiles.length === 0
                    ? "正在加载文件索引…"
                    : "没有匹配的文件"}
                </div>
              }
            >
              <Show when={fileSections().recent.length > 0}>
                <div class="mobile-search-section-label">最近阅读</div>
                <For each={fileSections().recent}>
                  {(item, idx) => (
                    <button
                      type="button"
                      data-mobile-search-idx={idx()}
                      class={{
                        "mobile-search-file-row": true,
                        "is-active": activeIndex() === idx(),
                      }}
                      onClick={() => {
                        props.onOpenFile(item.path);
                        props.onClose();
                      }}
                    >
                      <span class="mobile-tree-icon" aria-hidden="true">
                        {renderFileTypeIcon(item.name)}
                      </span>
                      <span class="mobile-search-file-info">
                        <span class="mobile-search-file-name">{item.name}</span>
                        <Show when={item.dir}>
                          <span class="mobile-search-file-dir">{item.dir}</span>
                        </Show>
                      </span>
                    </button>
                  )}
                </For>
              </Show>

              <Show when={fileSections().files.length > 0}>
                <Show when={fileSections().recent.length > 0}>
                  <div class="mobile-search-section-label">全部文件</div>
                </Show>
                <For each={fileSections().files}>
                  {(item, idx) => {
                    const flatIdx = () => fileSections().recent.length + idx();
                    return (
                      <button
                        type="button"
                        data-mobile-search-idx={flatIdx()}
                        class={{
                          "mobile-search-file-row": true,
                          "is-active": activeIndex() === flatIdx(),
                        }}
                        onClick={() => {
                          props.onOpenFile(item.path);
                          props.onClose();
                        }}
                      >
                        <span class="mobile-tree-icon" aria-hidden="true">
                          {renderFileTypeIcon(item.name)}
                        </span>
                        <span class="mobile-search-file-info">
                          <span class="mobile-search-file-name">
                            {item.name}
                          </span>
                          <Show when={item.dir}>
                            <span class="mobile-search-file-dir">
                              {item.dir}
                            </span>
                          </Show>
                        </span>
                      </button>
                    );
                  }}
                </For>
              </Show>
            </Show>
          </Show>

          <Show when={tab() === "content"}>
            <Show when={query().trim().length === 0}>
              <div class="mobile-sheet-empty">输入关键词以检索 Vault 全文</div>
            </Show>

            <Show when={query().trim().length > 0 && searching()}>
              <div class="mobile-sheet-empty">正在检索…</div>
            </Show>

            <Show when={!searching() && invalidRegex()}>
              {(err) => (
                <div class="mobile-search-regex-error" role="alert">
                  正则表达式无效：{err()}
                </div>
              )}
            </Show>

            <Show when={!searching() && !invalidRegex() && searchError()}>
              {(err) => <div class="mobile-sheet-empty">{err()}</div>}
            </Show>

            <Show
              when={
                query().trim().length > 0 &&
                !searching() &&
                !invalidRegex() &&
                !searchError() &&
                contentGroups().length === 0
              }
            >
              <div class="mobile-sheet-empty">未找到匹配内容</div>
            </Show>

            <Show when={!searching() && contentGroups().length > 0}>
              <div class="mobile-search-summary">
                {matches().length}
                {truncated() ? "+" : ""} 条匹配 · {contentGroups().length}{" "}
                个文件
              </div>
              <For each={contentGroups()}>
                {(group) => {
                  const collapsed = () => Boolean(collapsedFiles()[group.path]);
                  const baseIdx = () => groupHitOffsets().get(group.path) ?? 0;
                  return (
                    <section class="mobile-search-group">
                      <button
                        type="button"
                        class="mobile-search-group-header"
                        aria-expanded={collapsed() ? "false" : "true"}
                        onClick={() => toggleGroupCollapsed(group.path)}
                      >
                        <span
                          class="mobile-search-group-chevron"
                          aria-hidden="true"
                        >
                          <Show
                            when={collapsed()}
                            fallback={<ChevronDownIcon size={12} />}
                          >
                            <ChevronRightIcon size={12} />
                          </Show>
                        </span>
                        <span class="mobile-tree-icon" aria-hidden="true">
                          {renderFileTypeIcon(group.fileName)}
                        </span>
                        <span class="mobile-search-group-info">
                          <span class="mobile-search-group-name">
                            {group.fileName}
                          </span>
                          <Show when={group.dir}>
                            <span class="mobile-search-group-dir">
                              {group.dir}
                            </span>
                          </Show>
                        </span>
                        <span class="mobile-search-group-count">
                          {group.matches.length}
                        </span>
                      </button>

                      <Show when={!collapsed()}>
                        <div class="mobile-search-group-items">
                          <For each={group.matches}>
                            {(match, localIdx) => {
                              const flatIdx = () => baseIdx() + localIdx();
                              return (
                                <button
                                  type="button"
                                  data-mobile-search-idx={flatIdx()}
                                  class={{
                                    "mobile-search-hit-row": true,
                                    "is-active": activeIndex() === flatIdx(),
                                  }}
                                  onClick={() => {
                                    props.onOpenFile(match.path, match.line);
                                    props.onClose();
                                  }}
                                >
                                  <span class="mobile-search-hit-line">
                                    :{match.line}
                                  </span>
                                  <span class="mobile-search-hit-snippet">
                                    {renderSnippet(match)}
                                  </span>
                                </button>
                              );
                            }}
                          </For>
                        </div>
                      </Show>
                    </section>
                  );
                }}
              </For>
              <Show when={truncated()}>
                <div class="mobile-search-truncated">
                  结果较多，仅展示前 {matches().length} 条匹配。
                </div>
              </Show>
            </Show>
          </Show>
        </div>
      </div>
    </Show>
  );
}
