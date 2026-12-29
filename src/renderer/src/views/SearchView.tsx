import type {
  VaultSearchMatch,
  VaultSearchOptions,
  VaultSearchResult,
} from "@shared/ipc";
import {
  createEffect,
  createMemo,
  createSignal,
  For,
  onSettled,
  Show,
} from "solid-js";
import {
  renderFileTypeIcon,
  renderFolderTypeIcon,
} from "../components/FileIcons";
import {
  ChevronDownIcon,
  ChevronRightIcon,
  ChevronsDownUpIcon,
  ChevronsUpDownIcon,
  CloseIcon,
  ListTreeIcon,
  ListViewIcon,
  ResetIcon,
} from "../components/Icons";
import { vaultSearchFocusRequest } from "../search/desktopSearchState";
import {
  applyDirtyBufferOverrides,
  buildSearchResultTree,
  collectSearchTreeCollapsibleKeys,
  groupSearchMatchesByFile,
  isSearchAbortError,
  parseGlobInput,
  readSearchViewMode,
  trimSnippetForNarrowSidebar,
  writeSearchViewMode,
  type DirtyBufferEntry,
  type SearchResultTreeNode,
  type SearchResultViewMode,
} from "../search/searchModel";
import {
  getDocPath,
  isDocDirty,
  type WorkspaceState,
} from "../store/workspace";
import { getTransport } from "../transport";
import { DockViewHeader } from "../workbench/DockViewHeader";
import type { TabManager } from "../workbench/tabs";

interface SearchViewProps {
  workspace: WorkspaceState;
  tabs: TabManager;
}

const DESKTOP_SEARCH_MAX_RESULTS = 500;
const DESKTOP_SEARCH_MAX_PER_FILE = 50;
const LARGE_RESULT_COLLAPSE_THRESHOLD = 500;
const DEFAULT_EXPANDED_GROUPS_ON_LARGE = 20;
const SEARCH_DEBOUNCE_MS = 180;
const DESKTOP_QUERY_ID = "desktop-search-view";
const DESKTOP_VIEW_MODE_KEY = "celestite.search.viewMode.v1";

interface SearchTreeBranchProps {
  nodes: readonly SearchResultTreeNode[];
  depth: number;
  collapsedMap: Readonly<Record<string, boolean>>;
  onToggleCollapse: (key: string) => void;
  onOpenMatch: (match: VaultSearchMatch) => void;
  renderSnippet: (m: VaultSearchMatch, depth: number) => unknown;
}

function SearchTreeBranch(props: SearchTreeBranchProps) {
  const effectiveDepth = () => Math.min(props.depth, 5);
  const rowIndentPx = () => 6 + effectiveDepth() * 12;
  const guideLeftPx = () => 11 + effectiveDepth() * 12;
  const hitIndentPx = () => 18 + effectiveDepth() * 12;

  return (
    <For each={props.nodes}>
      {(node) => {
        if (node.kind === "folder") {
          const collapsed = () => Boolean(props.collapsedMap[node.key]);
          return (
            <div class="search-tree-node">
              <button
                type="button"
                class="side-group-header search-tree-folder-row"
                style={{ "padding-left": `${rowIndentPx()}px` }}
                aria-expanded={collapsed() ? "false" : "true"}
                title={node.path}
                onClick={() => props.onToggleCollapse(node.key)}
              >
                <span class="side-group-chevron">
                  <Show
                    when={collapsed()}
                    fallback={<ChevronDownIcon size={11} />}
                  >
                    <ChevronRightIcon size={11} />
                  </Show>
                </span>
                <span class="side-group-icon">
                  {renderFolderTypeIcon(!collapsed())}
                </span>
                <span class="search-tree-folder-name">{node.name}</span>
                <span class="side-group-count">{node.matchCount}</span>
              </button>

              <Show when={!collapsed()}>
                <div class="search-tree-children">
                  <span
                    class="search-tree-guide"
                    style={{ left: `${guideLeftPx()}px` }}
                    aria-hidden="true"
                  />
                  <SearchTreeBranch
                    nodes={node.children}
                    depth={props.depth + 1}
                    collapsedMap={props.collapsedMap}
                    onToggleCollapse={props.onToggleCollapse}
                    onOpenMatch={props.onOpenMatch}
                    renderSnippet={props.renderSnippet}
                  />
                </div>
              </Show>
            </div>
          );
        }

        const collapsed = () => Boolean(props.collapsedMap[node.key]);
        return (
          <div class="search-tree-node">
            <button
              type="button"
              class="side-group-header search-tree-file-row"
              style={{ "padding-left": `${rowIndentPx()}px` }}
              aria-expanded={collapsed() ? "false" : "true"}
              title={node.path}
              onClick={() => props.onToggleCollapse(node.key)}
            >
              <span class="side-group-chevron">
                <Show
                  when={collapsed()}
                  fallback={<ChevronDownIcon size={11} />}
                >
                  <ChevronRightIcon size={11} />
                </Show>
              </span>
              <span class="side-group-icon">
                {renderFileTypeIcon(node.name)}
              </span>
              <span class="side-group-name search-tree-file-name">
                {node.name}
              </span>
              <span class="side-group-count">{node.group.matches.length}</span>
            </button>

            <Show when={!collapsed()}>
              <div class="search-tree-children">
                <span
                  class="search-tree-guide"
                  style={{ left: `${guideLeftPx()}px` }}
                  aria-hidden="true"
                />
                <For each={node.group.matches}>
                  {(match) => (
                    <button
                      type="button"
                      class="ref-item search-hit-item search-tree-hit-item"
                      style={{ "padding-left": `${hitIndentPx()}px` }}
                      title={match.lineText}
                      onClick={() => props.onOpenMatch(match)}
                    >
                      <span class="ref-item-line">:{match.line}</span>
                      <span class="ref-item-snippet">
                        {props.renderSnippet(match, props.depth) as never}
                      </span>
                    </button>
                  )}
                </For>
              </div>
            </Show>
          </div>
        );
      }}
    </For>
  );
}

export function SearchView(props: SearchViewProps) {
  let inputEl: HTMLInputElement | undefined;

  const [query, setQuery] = createSignal("");
  const [caseSensitive, setCaseSensitive] = createSignal(false);
  const [wholeWord, setWholeWord] = createSignal(false);
  const [regex, setRegex] = createSignal(false);
  const [filtersOpen, setFiltersOpen] = createSignal(false);
  const [includeInput, setIncludeInput] = createSignal("");
  const [excludeInput, setExcludeInput] = createSignal("");
  const [respectGitignore, setRespectGitignore] = createSignal(true);
  const [includeHiddenOverride, setIncludeHiddenOverride] = createSignal<
    boolean | null
  >(null);
  const [scopeOverride, setScopeOverride] = createSignal<string | null>(null);
  const [refreshTick, setRefreshTick] = createSignal(0);

  const [rawResult, setRawResult] = createSignal<VaultSearchResult | null>(
    null,
  );
  const [searching, setSearching] = createSignal(false);
  const [searchError, setSearchError] = createSignal<string | null>(null);
  const [viewMode, setViewMode] = createSignal<SearchResultViewMode>(
    readSearchViewMode(DESKTOP_VIEW_MODE_KEY),
  );
  const [collapsedItems, setCollapsedItems] = createSignal<
    Record<string, boolean>
  >({});

  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let activeAbort: AbortController | null = null;
  let searchSeq = 0;

  const effectiveScope = createMemo(() => {
    const ov = scopeOverride();
    if (ov !== null) return ov;
    return props.workspace.activeScopePath();
  });

  const effectiveIncludeHidden = createMemo(() => {
    const ov = includeHiddenOverride();
    if (ov !== null) return ov;
    return props.workspace.settings().showHiddenFiles;
  });

  const includeGlobs = createMemo(() => parseGlobInput(includeInput()));
  const excludeGlobs = createMemo(() => parseGlobInput(excludeInput()));

  const currentSearchOptions = createMemo<VaultSearchOptions>(() => {
    const scope = effectiveScope();
    const inc = includeGlobs();
    const exc = excludeGlobs();
    return {
      ...(scope ? { scope } : {}),
      caseSensitive: caseSensitive(),
      wholeWord: wholeWord(),
      regex: regex(),
      ...(inc.length > 0 ? { includeGlobs: inc } : {}),
      ...(exc.length > 0 ? { excludeGlobs: exc } : {}),
      includeHidden: effectiveIncludeHidden(),
      respectGitignore: respectGitignore(),
      maxResults: DESKTOP_SEARCH_MAX_RESULTS,
      maxMatchesPerFile: DESKTOP_SEARCH_MAX_PER_FILE,
      queryId: DESKTOP_QUERY_ID,
    };
  });

  // Collect currently open unsaved text buffers reactively so SearchView stays live
  const dirtyBuffers = createMemo<DirtyBufferEntry[]>(() => {
    const dirty: DirtyBufferEntry[] = [];
    for (const doc of props.workspace.documents) {
      if (!doc.loaded || doc.virtualUri || !isDocDirty(doc)) continue;
      dirty.push({
        path: getDocPath(doc),
        content: doc.content,
      });
    }
    return dirty;
  });

  const effectiveResult = createMemo<VaultSearchResult | null>(() => {
    const base = rawResult();
    if (!base) return null;
    return applyDirtyBufferOverrides(
      base,
      dirtyBuffers(),
      currentSearchOptions(),
    );
  });

  const groups = createMemo(() => {
    const res = effectiveResult();
    if (!res || res.matches.length === 0) return [];
    return groupSearchMatchesByFile(res.matches);
  });

  const treeNodes = createMemo(() => buildSearchResultTree(groups()));

  const collapsibleKeys = createMemo(() =>
    viewMode() === "tree"
      ? collectSearchTreeCollapsibleKeys(treeNodes())
      : groups().map((g) => `file:${g.path}`),
  );

  const allCollapsed = createMemo(() => {
    const keys = collapsibleKeys();
    if (keys.length === 0) return false;
    const map = collapsedItems();
    return keys.every((k) => Boolean(map[k]));
  });

  const toggleViewMode = () => {
    const next: SearchResultViewMode = viewMode() === "tree" ? "list" : "tree";
    setViewMode(next);
    writeSearchViewMode(DESKTOP_VIEW_MODE_KEY, next);
  };

  const executeSearch = (rawQ: string, opts: VaultSearchOptions) => {
    if (activeAbort) {
      activeAbort.abort();
      activeAbort = null;
    }
    const trimmed = rawQ.trim();
    if (!trimmed || !props.workspace.rootPath()) {
      setRawResult(null);
      setSearching(false);
      setSearchError(null);
      return;
    }

    const seq = ++searchSeq;
    const ac = new AbortController();
    activeAbort = ac;
    setSearching(true);
    setSearchError(null);

    void getTransport()
      .searchVault(trimmed, opts, ac.signal)
      .then((res) => {
        if (seq !== searchSeq || ac.signal.aborted) return;
        setRawResult(res);
        setSearching(false);

        // Guard DOM size when result sets are large
        if (res.matches.length >= LARGE_RESULT_COLLAPSE_THRESHOLD) {
          const nextGroups = groupSearchMatchesByFile(res.matches);
          const nextCollapsed: Record<string, boolean> = {};
          for (
            let i = DEFAULT_EXPANDED_GROUPS_ON_LARGE;
            i < nextGroups.length;
            i++
          ) {
            nextCollapsed[`file:${nextGroups[i]!.path}`] = true;
          }
          setCollapsedItems(nextCollapsed);
        } else {
          setCollapsedItems({});
        }
      })
      .catch((err) => {
        if (seq !== searchSeq || isSearchAbortError(err) || ac.signal.aborted) {
          return;
        }
        setSearchError(err instanceof Error ? err.message : "Search failed");
        setSearching(false);
      });
  };

  // Reset transient state when switching vaults
  createEffect(
    () => props.workspace.rootPath(),
    () => {
      setScopeOverride(null);
      setIncludeHiddenOverride(null);
      setRawResult(null);
      setSearchError(null);
      setCollapsedItems({});
    },
    { defer: true },
  );

  // Focus & optional prefill when triggered via Mod+Shift+F
  createEffect(
    () => vaultSearchFocusRequest(),
    (req) => {
      if (!req) return;
      if (req.prefill !== undefined && req.prefill.length > 0) {
        setQuery(req.prefill);
      }
      requestAnimationFrame(() => {
        inputEl?.focus();
        inputEl?.select();
      });
    },
  );

  // Debounced reactive vault search
  createEffect(
    () => ({
      root: props.workspace.rootPath(),
      q: query(),
      opts: currentSearchOptions(),
      tick: refreshTick(),
    }),
    ({ root, q, opts }) => {
      if (debounceTimer !== null) {
        clearTimeout(debounceTimer);
        debounceTimer = null;
      }
      if (!root || !q.trim()) {
        if (activeAbort) {
          activeAbort.abort();
          activeAbort = null;
        }
        setRawResult(null);
        setSearching(false);
        setSearchError(null);
        return;
      }

      setSearching(true);
      debounceTimer = setTimeout(() => {
        debounceTimer = null;
        executeSearch(q, opts);
      }, SEARCH_DEBOUNCE_MS);

      return () => {
        if (debounceTimer !== null) {
          clearTimeout(debounceTimer);
          debounceTimer = null;
        }
      };
    },
  );

  onSettled(() => {
    inputEl?.focus();
    return () => {
      if (debounceTimer !== null) clearTimeout(debounceTimer);
      if (activeAbort) {
        activeAbort.abort();
        activeAbort = null;
      }
    };
  });

  const triggerImmediateSearch = () => {
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    executeSearch(query(), currentSearchOptions());
  };

  const toggleItemCollapsed = (key: string) => {
    setCollapsedItems((prev) => ({
      ...prev,
      [key]: !prev[key],
    }));
  };

  const toggleCollapseAll = () => {
    const keys = collapsibleKeys();
    if (keys.length === 0) return;
    if (allCollapsed()) {
      setCollapsedItems({});
    } else {
      const next: Record<string, boolean> = {};
      for (const k of keys) next[k] = true;
      setCollapsedItems(next);
    }
  };

  const openMatch = (match: VaultSearchMatch) => {
    const matchLen = Math.max(0, match.matchEnd - match.matchStart);
    props.tabs.openLocation(match.path, match.line - 1, match.column - 1, {
      endLine: match.line - 1,
      endCharacter: match.column - 1 + matchLen,
      highlightFlash: true,
      preferTextEditorPane: true,
    });
  };

  const renderSnippet = (m: VaultSearchMatch, depth = 0) => {
    const clampedDepth = Math.min(Math.max(0, depth), 4);
    const leadLimit = Math.max(5, 12 - clampedDepth * 2);
    const targetLead = Math.max(4, 9 - clampedDepth * 2);
    const trimmed = trimSnippetForNarrowSidebar(
      m.lineText,
      m.matchStart,
      m.matchEnd,
      leadLimit,
      targetLead,
    );
    const text = trimmed.lineText;
    const start = Math.max(0, Math.min(text.length, trimmed.matchStart));
    const end = Math.max(start, Math.min(text.length, trimmed.matchEnd));
    if (start >= end) return <span>{text}</span>;
    return (
      <>
        <span>{text.slice(0, start)}</span>
        <mark class="search-match-mark">{text.slice(start, end)}</mark>
        <span>{text.slice(end)}</span>
      </>
    );
  };

  const hasActiveFilters = () =>
    Boolean(
      includeInput().trim() ||
      excludeInput().trim() ||
      !respectGitignore() ||
      scopeOverride() !== null ||
      includeHiddenOverride() !== null,
    );

  return (
    <div class="side-list-view search-view">
      <DockViewHeader title="Search">
        <button
          type="button"
          class={{
            "icon-btn": true,
            "is-active": viewMode() === "tree",
          }}
          title={viewMode() === "tree" ? "View as List" : "View as Tree"}
          aria-label={viewMode() === "tree" ? "View as List" : "View as Tree"}
          aria-pressed={viewMode() === "tree" ? "true" : "false"}
          onClick={toggleViewMode}
        >
          <Show
            when={viewMode() === "tree"}
            fallback={<ListTreeIcon size={14} />}
          >
            <ListViewIcon size={14} />
          </Show>
        </button>
        <Show when={groups().length > 0}>
          <button
            type="button"
            class="icon-btn"
            title={allCollapsed() ? "Expand all" : "Collapse all"}
            aria-label={allCollapsed() ? "Expand all" : "Collapse all"}
            onClick={toggleCollapseAll}
          >
            <Show
              when={allCollapsed()}
              fallback={<ChevronsDownUpIcon size={14} />}
            >
              <ChevronsUpDownIcon size={14} />
            </Show>
          </button>
        </Show>
        <button
          type="button"
          class="icon-btn"
          title="Refresh search"
          aria-label="Refresh search"
          disabled={!query().trim()}
          onClick={() => setRefreshTick((n) => n + 1)}
        >
          <ResetIcon size={13} />
        </button>
      </DockViewHeader>

      <div class="side-list-toolbar search-view-toolbar">
        <div class="search-input-box">
          <input
            ref={(el) => {
              inputEl = el;
            }}
            type="text"
            class="search-input-field"
            placeholder="Search in vault…"
            aria-label="Search in vault"
            value={query()}
            onInput={(e) => setQuery(e.currentTarget.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                triggerImmediateSearch();
              } else if (e.key === "Escape" && query()) {
                e.preventDefault();
                setQuery("");
              }
            }}
          />
          <Show when={query().length > 0}>
            <button
              type="button"
              class="search-clear-btn"
              title="Clear search"
              aria-label="Clear search"
              onClick={() => {
                setQuery("");
                inputEl?.focus();
              }}
            >
              <CloseIcon size={10} />
            </button>
          </Show>
          <div
            class="search-inline-toggles"
            role="group"
            aria-label="Search options"
          >
            <button
              type="button"
              class={{
                "search-opt-btn": true,
                "is-active": caseSensitive(),
              }}
              aria-pressed={caseSensitive() ? "true" : "false"}
              title="Match Case"
              onClick={() => setCaseSensitive((v) => !v)}
            >
              Aa
            </button>
            <button
              type="button"
              class={{
                "search-opt-btn": true,
                "is-active": wholeWord(),
              }}
              aria-pressed={wholeWord() ? "true" : "false"}
              title="Match Whole Word"
              onClick={() => setWholeWord((v) => !v)}
            >
              ab
            </button>
            <button
              type="button"
              class={{
                "search-opt-btn": true,
                "is-active": regex(),
              }}
              aria-pressed={regex() ? "true" : "false"}
              title="Use Regular Expression"
              onClick={() => setRegex((v) => !v)}
            >
              .*
            </button>
          </div>
          <button
            type="button"
            class={{
              "search-more-btn": true,
              "is-active": filtersOpen() || hasActiveFilters(),
            }}
            aria-expanded={filtersOpen() ? "true" : "false"}
            title="Toggle search filters"
            aria-label="Toggle search filters"
            onClick={() => setFiltersOpen((v) => !v)}
          >
            ···
          </button>
        </div>

        <Show when={filtersOpen()}>
          <div class="search-filters-panel">
            <Show when={props.workspace.scopes().length > 1}>
              <label class="search-filter-field">
                <span class="search-filter-label">Scope</span>
                <select
                  class="search-filter-select"
                  aria-label="Search scope"
                  value={effectiveScope()}
                  onChange={(e) => setScopeOverride(e.currentTarget.value)}
                >
                  <For each={props.workspace.scopes()}>
                    {(scope) => (
                      <option value={scope.path}>
                        {scope.isRoot
                          ? "All Vault"
                          : `${scope.name} (${scope.path})`}
                      </option>
                    )}
                  </For>
                </select>
              </label>
            </Show>

            <label class="search-filter-field">
              <span class="search-filter-label">Files to include</span>
              <input
                type="text"
                class="side-list-filter"
                placeholder="e.g. *.md, notes/**"
                aria-label="Files to include"
                value={includeInput()}
                onInput={(e) => setIncludeInput(e.currentTarget.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    triggerImmediateSearch();
                  }
                }}
              />
            </label>

            <label class="search-filter-field">
              <span class="search-filter-label">Files to exclude</span>
              <input
                type="text"
                class="side-list-filter"
                placeholder="e.g. *.lock, archive/**"
                aria-label="Files to exclude"
                value={excludeInput()}
                onInput={(e) => setExcludeInput(e.currentTarget.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    triggerImmediateSearch();
                  }
                }}
              />
            </label>

            <div class="side-list-pills search-filter-pills">
              <button
                type="button"
                class={{
                  "side-list-pill": true,
                  "is-active": respectGitignore(),
                }}
                aria-pressed={respectGitignore() ? "true" : "false"}
                title="Respect .gitignore files"
                onClick={() => setRespectGitignore((v) => !v)}
              >
                .gitignore
              </button>
              <button
                type="button"
                class={{
                  "side-list-pill": true,
                  "is-active": effectiveIncludeHidden(),
                }}
                aria-pressed={effectiveIncludeHidden() ? "true" : "false"}
                title="Include hidden dotfiles (excluding .git and .env)"
                onClick={() =>
                  setIncludeHiddenOverride(!effectiveIncludeHidden())
                }
              >
                Hidden
              </button>
            </div>
          </div>
        </Show>

        <Show when={effectiveResult()?.invalidRegex}>
          {(errMsg) => (
            <div class="search-regex-error" role="alert">
              Invalid regex: {errMsg()}
            </div>
          )}
        </Show>
      </div>

      <Show
        when={
          query().trim().length > 0 &&
          !effectiveResult()?.invalidRegex &&
          (searching() || effectiveResult() !== null)
        }
      >
        <div class="search-summary-bar">
          <Show
            when={!searching()}
            fallback={<span class="search-summary-text">Searching…</span>}
          >
            <Show when={effectiveResult()}>
              {(res) => (
                <span class="search-summary-text">
                  {res().matches.length}
                  {res().truncated ? "+" : ""}{" "}
                  {res().matches.length === 1 ? "result" : "results"} in{" "}
                  {res().fileCount} {res().fileCount === 1 ? "file" : "files"}
                  {res().truncated ? " (truncated)" : ""}
                </span>
              )}
            </Show>
          </Show>
          <Show when={effectiveScope()}>
            <span class="search-summary-scope" title={effectiveScope()}>
              {effectiveScope()}
            </span>
          </Show>
        </div>
      </Show>

      <div class="side-list-scroll">
        <Show
          when={props.workspace.rootPath()}
          fallback={
            <div class="side-list-empty">Open a vault to search files.</div>
          }
        >
          <Show
            when={query().trim().length > 0}
            fallback={
              <div class="side-list-empty">
                Type to search across your vault.
              </div>
            }
          >
            <Show when={searchError()}>
              {(err) => <div class="side-list-empty">{err()}</div>}
            </Show>

            <Show
              when={
                !searching() &&
                !searchError() &&
                !effectiveResult()?.invalidRegex &&
                groups().length === 0 &&
                effectiveResult() !== null
              }
            >
              <div class="side-list-empty">
                No results found for “{query().trim()}”
              </div>
            </Show>

            <Show when={groups().length > 0}>
              <Show
                when={viewMode() === "tree"}
                fallback={
                  <For each={groups()}>
                    {(group) => {
                      const fileKey = `file:${group.path}`;
                      const collapsed = () =>
                        Boolean(collapsedItems()[fileKey]);
                      return (
                        <div class="side-group">
                          <button
                            type="button"
                            class="side-group-header"
                            aria-expanded={collapsed() ? "false" : "true"}
                            title={group.path}
                            onClick={() => toggleItemCollapsed(fileKey)}
                          >
                            <span class="side-group-chevron">
                              <Show
                                when={collapsed()}
                                fallback={<ChevronDownIcon size={11} />}
                              >
                                <ChevronRightIcon size={11} />
                              </Show>
                            </span>
                            <span class="side-group-icon">
                              {renderFileTypeIcon(group.fileName)}
                            </span>
                            <span class="side-group-name">
                              {group.fileName}
                            </span>
                            <Show when={group.dir}>
                              <span class="side-group-dir">{group.dir}</span>
                            </Show>
                            <span class="side-group-count">
                              {group.matches.length}
                            </span>
                          </button>

                          <Show when={!collapsed()}>
                            <div class="side-group-items">
                              <For each={group.matches}>
                                {(match) => (
                                  <button
                                    type="button"
                                    class="ref-item search-hit-item"
                                    title={match.lineText}
                                    onClick={() => openMatch(match)}
                                  >
                                    <span class="ref-item-line">
                                      :{match.line}
                                    </span>
                                    <span class="ref-item-snippet">
                                      {renderSnippet(match, 0)}
                                    </span>
                                  </button>
                                )}
                              </For>
                            </div>
                          </Show>
                        </div>
                      );
                    }}
                  </For>
                }
              >
                <div class="search-tree-root" role="tree">
                  <SearchTreeBranch
                    nodes={treeNodes()}
                    depth={0}
                    collapsedMap={collapsedItems()}
                    onToggleCollapse={toggleItemCollapsed}
                    onOpenMatch={openMatch}
                    renderSnippet={renderSnippet}
                  />
                </div>
              </Show>
            </Show>
          </Show>
        </Show>
      </div>
    </div>
  );
}
