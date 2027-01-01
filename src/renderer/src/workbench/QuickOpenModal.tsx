import {
  createEffect,
  createMemo,
  createSignal,
  For,
  onSettled,
  Show,
} from "solid-js";
import { renderFileTypeIcon } from "../components/FileIcons";
import { CloseIcon, SearchIcon } from "../components/Icons";
import { desktopRecentOpenedPaths } from "../search/desktopSearchState";
import {
  buildFuzzyHighlightSegments,
  buildQuickOpenCandidates,
  isSearchAbortError,
  parseQuickOpenQuery,
  type QuickOpenCandidate,
} from "../search/searchModel";
import { getDocPath, type WorkspaceState } from "../store/workspace";
import { getTransport } from "../transport";
import { IS_MAC } from "./shortcuts";
import type { TabManager } from "./tabs";

interface QuickOpenModalProps {
  workspace: WorkspaceState;
  tabs: TabManager;
  onClose: () => void;
}

const MAX_QUICK_OPEN_ITEMS = 60;

export function QuickOpenModal(props: QuickOpenModalProps) {
  const [rawQuery, setRawQuery] = createSignal("");
  const [allFiles, setAllFiles] = createSignal<string[]>([]);
  const [loading, setLoading] = createSignal(true);
  const [activeIndex, setActiveIndex] = createSignal(0);
  const [useScope, setUseScope] = createSignal(
    Boolean(props.workspace.activeScopePath()),
  );

  let inputEl: HTMLInputElement | undefined;
  let listEl: HTMLDivElement | undefined;

  const activeScopePath = () => props.workspace.activeScopePath();
  const activeScopeName = () => props.workspace.activeScope().name;
  const effectiveScope = () =>
    useScope() && activeScopePath() ? activeScopePath() : "";

  const parsed = createMemo(() => parseQuickOpenQuery(rawQuery()));

  const openTabPaths = createMemo(() => {
    const out: string[] = [];
    const seen = new Set<string>();
    const activeDoc = props.tabs.activeDoc();
    if (activeDoc && !activeDoc.virtualUri) {
      const p = getDocPath(activeDoc);
      seen.add(p);
      out.push(p);
    }
    for (const tab of props.tabs.allTabs()) {
      const doc = props.workspace.getDocument(tab.target.docId);
      if (!doc || doc.virtualUri) continue;
      const p = getDocPath(doc);
      if (!seen.has(p)) {
        seen.add(p);
        out.push(p);
      }
    }
    return out;
  });

  const candidates = createMemo(() =>
    buildQuickOpenCandidates({
      files: allFiles(),
      openTabPaths: openTabPaths(),
      recentPaths: desktopRecentOpenedPaths(),
      fileQuery: parsed().fileQuery,
      scope: effectiveScope(),
      limit: MAX_QUICK_OPEN_ITEMS,
    }),
  );

  // Keep activeIndex in bounds whenever candidate list changes
  createEffect(
    () => candidates().length,
    () => {
      setActiveIndex(0);
    },
  );

  // Fetch file index when modal opens
  onSettled(() => {
    inputEl?.focus();
    const ac = new AbortController();
    const includeHidden = props.workspace.settings().showHiddenFiles;
    setLoading(true);
    void getTransport()
      .listAllFiles({ includeHidden, respectGitignore: true }, ac.signal)
      .then((files) => {
        if (ac.signal.aborted) return;
        setAllFiles(files);
        setLoading(false);
      })
      .catch((err) => {
        if (isSearchAbortError(err) || ac.signal.aborted) return;
        setLoading(false);
      });

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        props.onClose();
      } else if (e.altKey && !e.ctrlKey && !e.metaKey && e.code === "KeyS") {
        if (activeScopePath()) {
          e.preventDefault();
          setUseScope((v) => !v);
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      ac.abort();
      window.removeEventListener("keydown", onKeyDown);
    };
  });

  const openCandidate = (
    item: QuickOpenCandidate | undefined,
    splitRight: boolean,
  ) => {
    const p = parsed();
    // Allow `:42` to jump to line 42 in the currently active document
    if (!item && !p.fileQuery && p.line !== null) {
      const curDoc = props.tabs.activeDoc();
      if (curDoc && !curDoc.virtualUri) {
        props.onClose();
        props.tabs.openLocation(
          getDocPath(curDoc),
          p.line - 1,
          Math.max(0, (p.column ?? 1) - 1),
          { highlightFlash: true, preferTextEditorPane: true },
        );
      }
      return;
    }

    if (!item) return;
    props.onClose();

    if (splitRight) {
      void props.workspace.ensureDocumentByPath(item.path).then((doc) => {
        if (!doc) return;
        const editorId =
          props.tabs.resolvePreferredProvider(doc, {
            preferTextEditor: p.line !== null,
            touchLru: true,
          })?.id ??
          props.tabs.getAvailableEditors(doc)[0]?.id ??
          "plain-text";
        props.tabs.openSplitEditor(doc.id, editorId, "right");
        if (p.line !== null) {
          props.tabs.openLocation(
            item.path,
            p.line - 1,
            Math.max(0, (p.column ?? 1) - 1),
            { highlightFlash: true },
          );
        }
      });
      return;
    }

    if (p.line !== null) {
      props.tabs.openLocation(
        item.path,
        p.line - 1,
        Math.max(0, (p.column ?? 1) - 1),
        { highlightFlash: true, preferTextEditorPane: true },
      );
      return;
    }

    void props.workspace.ensureDocumentByPath(item.path).then((doc) => {
      if (!doc) return;
      props.tabs.openFile(doc.id, { preview: false });
    });
  };

  const scrollActiveIntoView = (idx: number) => {
    const el = listEl?.querySelector<HTMLElement>(
      `[data-quick-open-idx="${idx}"]`,
    );
    el?.scrollIntoView({ block: "nearest" });
  };

  const handleInputKeyDown = (e: KeyboardEvent) => {
    const list = candidates();
    if (e.key === "ArrowDown") {
      e.preventDefault();
      if (list.length === 0) return;
      const next = (activeIndex() + 1) % list.length;
      setActiveIndex(next);
      scrollActiveIntoView(next);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      if (list.length === 0) return;
      const next = (activeIndex() - 1 + list.length) % list.length;
      setActiveIndex(next);
      scrollActiveIntoView(next);
    } else if (e.key === "Enter") {
      e.preventDefault();
      openCandidate(list[activeIndex()], e.metaKey || e.ctrlKey);
    }
  };

  const renderHighlighted = (text: string) => {
    const segments = buildFuzzyHighlightSegments(text, parsed().fileQuery);
    return (
      <For each={segments}>
        {(seg) => (
          <Show when={seg.matched} fallback={<span>{seg.text}</span>}>
            <mark class="quick-open-mark">{seg.text}</mark>
          </Show>
        )}
      </For>
    );
  };

  return (
    <div
      class="modal-backdrop symbol-picker-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Quick Open File"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) props.onClose();
      }}
    >
      <div class="symbol-picker-window quick-open-window">
        <div class="symbol-picker-header">
          <span class="quick-open-search-icon" aria-hidden="true">
            <SearchIcon size={14} />
          </span>
          <input
            ref={(el) => {
              inputEl = el;
            }}
            type="text"
            class="symbol-picker-input"
            placeholder="Open file by name (add :line to jump)…"
            aria-label="Quick open file query"
            value={rawQuery()}
            onInput={(e) => setRawQuery(e.currentTarget.value)}
            onKeyDown={handleInputKeyDown}
          />
          <Show when={parsed().line !== null}>
            <span class="quick-open-line-pill" title="Target line number">
              :{parsed().line}
              <Show when={parsed().column !== null}>:{parsed().column}</Show>
            </span>
          </Show>
          <Show when={activeScopePath()}>
            <button
              type="button"
              class={{
                "quick-open-scope-btn": true,
                "is-active": useScope(),
              }}
              title="Toggle current scope vs all vault (Alt+S)"
              onClick={() => setUseScope((v) => !v)}
            >
              {useScope() ? `Scope: ${activeScopeName()}` : "All Vault"}
            </button>
          </Show>
          <button
            type="button"
            class="icon-btn"
            aria-label="Close quick open"
            onClick={() => props.onClose()}
          >
            <CloseIcon size={12} />
          </button>
        </div>

        <div
          ref={(el) => {
            listEl = el;
          }}
          class="symbol-picker-list"
          role="listbox"
        >
          <Show
            when={candidates().length > 0}
            fallback={
              <div class="symbol-picker-empty">
                {loading()
                  ? "Indexing vault files…"
                  : parsed().fileQuery
                    ? `No files matching “${parsed().fileQuery}”`
                    : "No files in this vault"}
              </div>
            }
          >
            <For each={candidates()}>
              {(item, index) => (
                <button
                  type="button"
                  role="option"
                  aria-selected={activeIndex() === index() ? "true" : "false"}
                  data-quick-open-idx={index()}
                  class={{
                    "symbol-picker-item": true,
                    "quick-open-item": true,
                    "is-active": activeIndex() === index(),
                  }}
                  onMouseEnter={() => setActiveIndex(index())}
                  onClick={(e) => openCandidate(item, e.metaKey || e.ctrlKey)}
                >
                  <span class="quick-open-file-icon" aria-hidden="true">
                    {renderFileTypeIcon(item.name)}
                  </span>
                  <span class="symbol-picker-main">
                    <span class="symbol-picker-name">
                      {renderHighlighted(item.name)}
                    </span>
                    <Show when={item.dir}>
                      <span class="symbol-picker-container" title={item.dir}>
                        {renderHighlighted(item.dir)}
                      </span>
                    </Show>
                  </span>
                  <Show when={item.badge}>
                    {(badge) => (
                      <span class="quick-open-badge">
                        {badge() === "open" ? "open" : "recent"}
                      </span>
                    )}
                  </Show>
                </button>
              )}
            </For>
          </Show>
        </div>

        <div class="quick-open-footer">
          <span>
            <kbd class="ref-kbd">↵</kbd> Open
          </span>
          <span>
            <kbd class="ref-kbd">{IS_MAC ? "⌘↵" : "Ctrl+↵"}</kbd> Split right
          </span>
          <Show when={activeScopePath()}>
            <span>
              <kbd class="ref-kbd">Alt+S</kbd> Scope
            </span>
          </Show>
          <span>
            <kbd class="ref-kbd">:42</kbd> Go to line
          </span>
        </div>
      </div>
    </div>
  );
}
