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
import { CloseIcon } from "../components/Icons";
import { getTransport, isAuthStatusError } from "../transport";
import { fuzzyFilterFilePaths } from "./mode";

export interface MobileSearchSheetProps {
  open: boolean;
  activeScopePath: string;
  activeScopeName: string;
  allFiles: readonly string[];
  onEnsureFileIndex: () => void;
  onOpenFile: (relPath: string, line?: number) => void;
  onAuthRequired: () => void;
  onClose: () => void;
}

type SearchTab = "files" | "content";

export function MobileSearchSheet(props: MobileSearchSheetProps) {
  let inputEl: HTMLInputElement | undefined;
  const [tab, setTab] = createSignal<SearchTab>("files");
  const [query, setQuery] = createSignal("");
  const [useScope, setUseScope] = createSignal(true);
  const [matches, setMatches] = createSignal<VaultSearchMatch[]>([]);
  const [truncated, setTruncated] = createSignal(false);
  const [searching, setSearching] = createSignal(false);
  const [searchError, setSearchError] = createSignal<string | null>(null);

  let searchSeq = 0;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;

  const effectiveScope = createMemo(() =>
    useScope() && props.activeScopePath ? props.activeScopePath : "",
  );

  const scopedFiles = createMemo(() => {
    const scope = effectiveScope();
    if (!scope) return props.allFiles;
    const prefix = `${scope}/`;
    return props.allFiles.filter((p) => p === scope || p.startsWith(prefix));
  });

  const fileMatches = createMemo(() =>
    fuzzyFilterFilePaths(scopedFiles(), query(), 60),
  );

  // Focus input & load file index when opening search sheet
  createEffect(
    () => props.open,
    (isOpen) => {
      if (!isOpen) return;
      props.onEnsureFileIndex();
      requestAnimationFrame(() => {
        inputEl?.focus();
      });
    },
  );

  // Debounced full-text vault search
  createEffect(
    () => ({
      open: props.open,
      tab: tab(),
      q: query().trim(),
      scope: effectiveScope(),
    }),
    ({ open, tab: activeTab, q, scope }) => {
      if (debounceTimer !== null) {
        clearTimeout(debounceTimer);
        debounceTimer = null;
      }
      if (!open || activeTab !== "content" || q.length === 0) {
        setMatches([]);
        setTruncated(false);
        setSearching(false);
        setSearchError(null);
        return;
      }

      const seq = ++searchSeq;
      setSearching(true);
      setSearchError(null);

      debounceTimer = setTimeout(() => {
        debounceTimer = null;
        void getTransport()
          .searchVault(q, {
            ...(scope ? { scope } : {}),
            maxResults: 120,
            maxMatchesPerFile: 8,
          })
          .then((res) => {
            if (seq !== searchSeq) return;
            setMatches(res.matches ?? []);
            setTruncated(Boolean(res.truncated));
            setSearching(false);
          })
          .catch((err) => {
            if (seq !== searchSeq) return;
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
      };
    },
  );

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
    };
  });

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

          <Show when={props.activeScopePath}>
            <button
              type="button"
              class={{
                "mobile-scope-toggle": true,
                "is-active": useScope(),
              }}
              onClick={() => setUseScope((prev) => !prev)}
            >
              {useScope() ? `范围: ${props.activeScopeName}` : "范围: 全库"}
            </button>
          </Show>
        </div>

        <div class="mobile-search-results">
          <Show when={tab() === "files"}>
            <Show
              when={fileMatches().length > 0}
              fallback={
                <div class="mobile-sheet-empty">
                  {props.allFiles.length === 0
                    ? "正在加载文件索引…"
                    : "没有匹配的文件"}
                </div>
              }
            >
              <For each={fileMatches()}>
                {(item) => (
                  <button
                    type="button"
                    class="mobile-search-file-row"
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
          </Show>

          <Show when={tab() === "content"}>
            <Show when={query().trim().length === 0}>
              <div class="mobile-sheet-empty">输入关键词以检索 Vault 全文</div>
            </Show>

            <Show when={query().trim().length > 0 && searching()}>
              <div class="mobile-sheet-empty">正在检索…</div>
            </Show>

            <Show when={!searching() && searchError()}>
              {(err) => <div class="mobile-sheet-empty">{err()}</div>}
            </Show>

            <Show
              when={
                query().trim().length > 0 &&
                !searching() &&
                !searchError() &&
                matches().length === 0
              }
            >
              <div class="mobile-sheet-empty">未找到匹配内容</div>
            </Show>

            <Show when={!searching() && matches().length > 0}>
              <For each={matches()}>
                {(match) => (
                  <button
                    type="button"
                    class="mobile-search-hit-row"
                    onClick={() => {
                      props.onOpenFile(match.path, match.line);
                      props.onClose();
                    }}
                  >
                    <div class="mobile-search-hit-meta">
                      <span class="mobile-search-hit-path">{match.path}</span>
                      <span class="mobile-search-hit-line">:{match.line}</span>
                    </div>
                    <div class="mobile-search-hit-snippet">
                      {renderSnippet(match)}
                    </div>
                  </button>
                )}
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
