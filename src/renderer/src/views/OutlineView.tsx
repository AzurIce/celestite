import {
  createEffect,
  createMemo,
  createSignal,
  For,
  onSettled,
  Show,
} from "solid-js";
import type { LspDocumentSymbol, LspSymbolInformation } from "@shared/lsp";
import { ChevronDownIcon, ChevronRightIcon } from "../components/Icons";
import { getLspClient, relPathToFileUri } from "../lsp/client";
import { getDocPath, type WorkspaceState } from "../store/workspace";
import { DockViewHeader } from "../workbench/DockViewHeader";
import { formatSymbolKindLabel } from "../workbench/SymbolPickerModal";
import type { TabManager } from "../workbench/tabs";

interface OutlineViewProps {
  workspace: WorkspaceState;
  tabs: TabManager;
}

interface OutlineNode {
  id: string;
  name: string;
  detail?: string;
  kindLabel: string;
  line: number;
  character: number;
  children: OutlineNode[];
}

function isDocumentSymbolArray(
  items: LspDocumentSymbol[] | LspSymbolInformation[],
): items is LspDocumentSymbol[] {
  return items.length > 0 && "selectionRange" in items[0];
}

function normalizeDocumentSymbols(
  items: LspDocumentSymbol[],
  prefix = "",
): OutlineNode[] {
  return items.map((sym, idx) => {
    const id = `${prefix}${idx}:${sym.name}:${sym.selectionRange.start.line}`;
    return {
      id,
      name: sym.name,
      detail: sym.detail,
      kindLabel: formatSymbolKindLabel(sym.kind),
      line: sym.selectionRange.start.line,
      character: sym.selectionRange.start.character,
      children: sym.children
        ? normalizeDocumentSymbols(sym.children, `${id}/`)
        : [],
    };
  });
}

function normalizeSymbolInformation(
  items: LspSymbolInformation[],
): OutlineNode[] {
  return items.map((sym, idx) => ({
    id: `${idx}:${sym.name}:${sym.location.range.start.line}`,
    name: sym.name,
    detail: sym.containerName,
    kindLabel: formatSymbolKindLabel(sym.kind),
    line: sym.location.range.start.line,
    character: sym.location.range.start.character,
    children: [],
  }));
}

function filterOutlineTree(nodes: OutlineNode[], q: string): OutlineNode[] {
  if (!q) return nodes;
  const out: OutlineNode[] = [];
  for (const node of nodes) {
    const children = filterOutlineTree(node.children, q);
    const selfMatch =
      node.name.toLowerCase().includes(q) ||
      (node.detail?.toLowerCase().includes(q) ?? false);
    if (selfMatch || children.length > 0) {
      out.push({ ...node, children });
    }
  }
  return out;
}

export function OutlineView(props: OutlineViewProps) {
  const lspClient = getLspClient();
  const [nodes, setNodes] = createSignal<OutlineNode[]>([]);
  const [loading, setLoading] = createSignal(false);
  const [query, setQuery] = createSignal("");
  const [collapsedIds, setCollapsedIds] = createSignal<Record<string, boolean>>(
    {},
  );
  const [refreshTick, setRefreshTick] = createSignal(0);

  let reqSeq = 0;

  const activeContext = createMemo(() => {
    const rootPath = props.workspace.rootPath();
    const doc = props.tabs.activeDoc();
    const provider = props.tabs.activeProvider();
    if (!rootPath || !doc || !provider || provider.loadsText === false) {
      return null;
    }
    const relPath = getDocPath(doc);
    const server = lspClient.getServerForPath(
      relPath,
      props.workspace.settings(),
    );
    if (!server) return null;
    const status = lspClient.statuses()[server.id];
    return {
      rootPath,
      docId: doc.id,
      relPath,
      virtualUri: doc.virtualUri,
      serverId: server.id,
      ready:
        status?.state === "ready" &&
        Boolean(status.capabilities?.documentSymbolProvider),
    };
  });

  // Refresh outline gently after active document edits
  onSettled(() => {
    let editTimer: number | null = null;
    const unsub = props.workspace.onDocContentChanged((ev) => {
      const ctx = activeContext();
      if (!ctx || ev.docId !== ctx.docId) return;
      if (editTimer !== null) window.clearTimeout(editTimer);
      editTimer = window.setTimeout(() => {
        editTimer = null;
        setRefreshTick((t) => t + 1);
      }, 280);
    });
    return () => {
      if (editTimer !== null) window.clearTimeout(editTimer);
      unsub();
    };
  });

  createEffect(
    () => ({
      ctx: activeContext(),
      tick: refreshTick(),
    }),
    ({ ctx }) => {
      if (!ctx || !ctx.ready) {
        setNodes([]);
        setLoading(false);
        return;
      }

      const mySeq = ++reqSeq;
      const uri = ctx.virtualUri ?? relPathToFileUri(ctx.rootPath, ctx.relPath);
      setLoading(true);

      const syncStep = ctx.virtualUri
        ? Promise.resolve()
        : lspClient.awaitDocumentSynced(ctx.serverId, uri);

      void syncStep
        .then(() => lspClient.documentSymbols(ctx.serverId, uri))
        .then((res) => {
          if (mySeq !== reqSeq) return;
          setLoading(false);
          if (!res || res.length === 0) {
            setNodes([]);
            return;
          }
          setNodes(
            isDocumentSymbolArray(res)
              ? normalizeDocumentSymbols(res)
              : normalizeSymbolInformation(res),
          );
        });
    },
  );

  const visibleNodes = createMemo(() =>
    filterOutlineTree(nodes(), query().trim().toLowerCase()),
  );

  const toggleNode = (id: string) => {
    setCollapsedIds((prev) => ({
      ...prev,
      [id]: !prev[id],
    }));
  };

  const renderNodes = (list: OutlineNode[], depth: number) => (
    <For each={list}>
      {(node) => {
        const hasChildren = () => node.children.length > 0;
        const collapsed = () => Boolean(collapsedIds()[node.id]);
        return (
          <div class="outline-node">
            <div
              class="outline-row"
              style={{ "padding-left": `${6 + depth * 12}px` }}
            >
              <Show
                when={hasChildren()}
                fallback={<span class="outline-chevron-spacer" />}
              >
                <button
                  type="button"
                  class="outline-chevron-btn"
                  aria-label={
                    collapsed() ? "Expand section" : "Collapse section"
                  }
                  onClick={(e) => {
                    e.stopPropagation();
                    toggleNode(node.id);
                  }}
                >
                  <Show
                    when={collapsed()}
                    fallback={<ChevronDownIcon size={11} />}
                  >
                    <ChevronRightIcon size={11} />
                  </Show>
                </button>
              </Show>

              <button
                type="button"
                class="outline-item-btn"
                title={`${node.name}${node.detail ? ` — ${node.detail}` : ""} (Ln ${node.line + 1})`}
                onClick={() => {
                  const ctx = activeContext();
                  if (!ctx) return;
                  if (ctx.virtualUri) {
                    props.tabs.openVirtualLocation(
                      ctx.virtualUri,
                      node.line,
                      node.character,
                    );
                  } else {
                    props.tabs.openLocation(
                      ctx.relPath,
                      node.line,
                      node.character,
                    );
                  }
                }}
              >
                <span class="symbol-kind-tag">{node.kindLabel}</span>
                <span class="outline-item-name">{node.name}</span>
                <span class="outline-item-line">:{node.line + 1}</span>
              </button>
            </div>

            <Show when={hasChildren() && !collapsed()}>
              {renderNodes(node.children, depth + 1)}
            </Show>
          </div>
        );
      }}
    </For>
  );

  return (
    <div class="side-list-view outline-view">
      <DockViewHeader title="Outline" />

      <Show when={nodes().length > 0}>
        <div class="side-list-toolbar">
          <input
            type="text"
            class="side-list-filter"
            placeholder="Filter symbols…"
            aria-label="Filter document outline"
            value={query()}
            onInput={(e) => setQuery(e.currentTarget.value)}
          />
        </div>
      </Show>

      <div class="side-list-scroll">
        <Show
          when={activeContext()}
          fallback={
            <div class="side-list-empty">
              Open a file with an active LSP server to view its outline.
            </div>
          }
        >
          {(ctx) => (
            <Show
              when={ctx().ready}
              fallback={
                <div class="side-list-empty">
                  Waiting for language server symbol support…
                </div>
              }
            >
              <Show
                when={visibleNodes().length > 0}
                fallback={
                  <div class="side-list-empty">
                    {loading()
                      ? "Loading outline…"
                      : query().trim()
                        ? "No matching symbols"
                        : "No symbols in this document"}
                  </div>
                }
              >
                {renderNodes(visibleNodes(), 0)}
              </Show>
            </Show>
          )}
        </Show>
      </div>
    </div>
  );
}
