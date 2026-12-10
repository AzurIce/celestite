import {
  createEffect,
  createMemo,
  createSignal,
  For,
  onSettled,
  Show,
} from "solid-js";
import { CloseIcon } from "../components/Icons";
import { fileUriToRelPath, getLspClient } from "../lsp/client";
import type { WorkspaceState } from "../store/workspace";
import type { TabManager } from "./tabs";

interface SymbolPickerModalProps {
  workspace: WorkspaceState;
  tabs: TabManager;
  onClose: () => void;
}

interface ResolvedWorkspaceSymbol {
  key: string;
  name: string;
  kindLabel: string;
  containerName?: string;
  relPath: string;
  line: number;
  character: number;
  serverName: string;
}

const SYMBOL_KIND_LABELS: Record<number, string> = {
  1: "file",
  2: "mod",
  3: "ns",
  4: "pkg",
  5: "class",
  6: "method",
  7: "prop",
  8: "field",
  9: "ctor",
  10: "enum",
  11: "iface",
  12: "fn",
  13: "var",
  14: "const",
  15: "H",
  16: "num",
  17: "bool",
  18: "arr",
  19: "obj",
  20: "key",
  21: "null",
  22: "enum",
  23: "struct",
  24: "event",
  25: "op",
  26: "type",
};

export function formatSymbolKindLabel(kind: number): string {
  return SYMBOL_KIND_LABELS[kind] ?? "sym";
}

export function SymbolPickerModal(props: SymbolPickerModalProps) {
  const lspClient = getLspClient();
  const [query, setQuery] = createSignal("");
  const [results, setResults] = createSignal<ResolvedWorkspaceSymbol[]>([]);
  const [loading, setLoading] = createSignal(false);
  const [activeIndex, setActiveIndex] = createSignal(0);

  let inputEl: HTMLInputElement | undefined;
  let listEl: HTMLDivElement | undefined;
  let querySeq = 0;

  const readySymbolServers = createMemo(() => {
    const statuses = lspClient.statuses();
    return Object.values(statuses).filter(
      (s) =>
        s.state === "ready" && Boolean(s.capabilities?.workspaceSymbolProvider),
    );
  });

  onSettled(() => {
    inputEl?.focus();
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        props.onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  });

  createEffect(
    () => ({
      q: query(),
      servers: readySymbolServers(),
      root: props.workspace.rootPath(),
    }),
    ({ q, servers, root }) => {
      if (!root || servers.length === 0) {
        setResults([]);
        setLoading(false);
        return;
      }

      const mySeq = ++querySeq;
      setLoading(true);
      const timer = window.setTimeout(() => {
        void Promise.all(
          servers.map(async (srv) => {
            const list = await lspClient.workspaceSymbols(srv.serverId, q);
            return { srv, list };
          }),
        ).then((batches) => {
          if (mySeq !== querySeq) return;
          const items: ResolvedWorkspaceSymbol[] = [];
          const seen = new Set<string>();
          for (const { srv, list } of batches) {
            for (const sym of list) {
              const relPath = fileUriToRelPath(root, sym.location.uri);
              if (!relPath) continue;
              const line = sym.location.range.start.line;
              const character = sym.location.range.start.character;
              const key = `${relPath}:${line}:${character}:${sym.name}`;
              if (seen.has(key)) continue;
              seen.add(key);
              items.push({
                key,
                name: sym.name,
                kindLabel: formatSymbolKindLabel(sym.kind),
                containerName: sym.containerName,
                relPath,
                line,
                character,
                serverName: srv.name,
              });
            }
          }
          setResults(items);
          setActiveIndex(0);
          setLoading(false);
        });
      }, 80);

      return () => {
        window.clearTimeout(timer);
      };
    },
  );

  const selectItem = (item: ResolvedWorkspaceSymbol | undefined) => {
    if (!item) return;
    props.onClose();
    props.tabs.openLocation(item.relPath, item.line, item.character);
  };

  const scrollActiveIntoView = (idx: number) => {
    const el = listEl?.querySelector<HTMLElement>(`[data-sym-idx="${idx}"]`);
    el?.scrollIntoView({ block: "nearest" });
  };

  const handleInputKeyDown = (e: KeyboardEvent) => {
    const list = results();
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
      selectItem(list[activeIndex()]);
    }
  };

  return (
    <div
      class="modal-backdrop symbol-picker-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Go to Symbol in Workspace"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) props.onClose();
      }}
    >
      <div class="symbol-picker-window">
        <div class="symbol-picker-header">
          <input
            ref={(el) => {
              inputEl = el;
            }}
            type="text"
            class="symbol-picker-input"
            placeholder="Search symbols, headings, and functions across vault…"
            aria-label="Workspace symbol query"
            value={query()}
            onInput={(e) => setQuery(e.currentTarget.value)}
            onKeyDown={handleInputKeyDown}
          />
          <button
            type="button"
            class="icon-btn"
            aria-label="Close symbol picker"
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
            when={readySymbolServers().length > 0}
            fallback={
              <div class="symbol-picker-empty">
                No active language server with workspace symbol support. Open a
                vault with a supported LSP (e.g. Notist, rust-analyzer,
                TypeScript).
              </div>
            }
          >
            <Show
              when={results().length > 0}
              fallback={
                <div class="symbol-picker-empty">
                  {loading()
                    ? "Searching symbols…"
                    : query().trim()
                      ? `No symbols matching “${query().trim()}”`
                      : "No workspace symbols reported yet"}
                </div>
              }
            >
              <For each={results()}>
                {(item, index) => (
                  <button
                    type="button"
                    role="option"
                    aria-selected={activeIndex() === index() ? "true" : "false"}
                    data-sym-idx={index()}
                    class={{
                      "symbol-picker-item": true,
                      "is-active": activeIndex() === index(),
                    }}
                    onMouseEnter={() => setActiveIndex(index())}
                    onClick={() => selectItem(item)}
                  >
                    <span class="symbol-kind-tag">{item.kindLabel}</span>
                    <span class="symbol-picker-main">
                      <span class="symbol-picker-name">{item.name}</span>
                      <Show when={item.containerName}>
                        <span class="symbol-picker-container">
                          {item.containerName}
                        </span>
                      </Show>
                    </span>
                    <span class="symbol-picker-path" title={item.relPath}>
                      {item.relPath}:{item.line + 1}
                    </span>
                  </button>
                )}
              </For>
            </Show>
          </Show>
        </div>
      </div>
    </div>
  );
}
