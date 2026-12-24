import { createEffect, createMemo, createSignal, For, Show } from "solid-js";
import { renderFileTypeIcon } from "../components/FileIcons";
import { ChevronDownIcon, ChevronRightIcon } from "../components/Icons";
import { getLspClient, type LspReferenceItem } from "../lsp/client";
import { isNotistVirtualUri } from "../lsp/virtualUri";
import { getNotistClient } from "../notist/client";
import { getDocPath, type WorkspaceState } from "../store/workspace";
import { getTransport } from "../transport";
import { DockViewHeader } from "../workbench/DockViewHeader";
import type { TabManager } from "../workbench/tabs";

interface ReferencesViewProps {
  workspace: WorkspaceState;
  tabs: TabManager;
}

interface ReferenceGroup {
  relPath: string;
  items: LspReferenceItem[];
}

function splitRelPath(relPath: string): { fileName: string; dir: string } {
  const idx = relPath.lastIndexOf("/");
  if (idx === -1) return { fileName: relPath, dir: "" };
  return {
    fileName: relPath.slice(idx + 1),
    dir: relPath.slice(0, idx),
  };
}

export function ReferencesView(props: ReferencesViewProps) {
  const lspClient = getLspClient();
  const [collapsedFiles, setCollapsedFiles] = createSignal<
    Record<string, boolean>
  >({});
  const [linePreviews, setLinePreviews] = createSignal<Record<string, string>>(
    {},
  );

  const state = () => lspClient.referencesState();

  const groups = createMemo<ReferenceGroup[]>(() => {
    const s = state();
    if (!s || s.items.length === 0) return [];
    const byPath = new Map<string, LspReferenceItem[]>();
    for (const item of s.items) {
      const list = byPath.get(item.relPath);
      if (list) list.push(item);
      else byPath.set(item.relPath, [item]);
    }
    const result: ReferenceGroup[] = [];
    for (const [relPath, items] of byPath.entries()) {
      items.sort((a, b) =>
        a.range.start.line !== b.range.start.line
          ? a.range.start.line - b.range.start.line
          : a.range.start.character - b.range.start.character,
      );
      result.push({ relPath, items });
    }
    result.sort((a, b) => a.relPath.localeCompare(b.relPath));
    return result;
  });

  // Lazily fetch line preview text for every referenced file (in-memory first, then disk)
  createEffect(
    () => groups(),
    (currentGroups) => {
      if (currentGroups.length === 0) {
        setLinePreviews({});
        return;
      }
      let cancelled = false;
      const next: Record<string, string> = {};

      const load = async () => {
        for (const group of currentGroups) {
          let content: string | null = null;
          const firstUri = group.items[0]?.uri;
          const isVirtual = Boolean(firstUri && isNotistVirtualUri(firstUri));
          const loadedDoc = props.workspace.documents.find((d) =>
            isVirtual
              ? d.loaded && d.virtualUri === firstUri
              : d.loaded && !d.virtualUri && getDocPath(d) === group.relPath,
          );
          if (loadedDoc) {
            content = loadedDoc.content;
          } else if (isVirtual && firstUri) {
            const vdoc = await getNotistClient().readVirtualDocument(firstUri);
            content = vdoc?.text ?? null;
          } else {
            try {
              content = await getTransport().readFile(group.relPath);
            } catch {
              content = null;
            }
          }
          if (cancelled) return;
          if (content !== null) {
            const lines = content.split(/\r?\n/);
            for (const item of group.items) {
              const lineIdx = item.range.start.line;
              const key = `${group.relPath}:${lineIdx}:${item.range.start.character}`;
              next[key] = (lines[lineIdx] ?? "").trim();
            }
          }
        }
        if (!cancelled) {
          setLinePreviews(next);
        }
      };

      void load();
      return () => {
        cancelled = true;
      };
    },
  );

  const toggleCollapsed = (relPath: string) => {
    setCollapsedFiles((prev) => ({
      ...prev,
      [relPath]: !prev[relPath],
    }));
  };

  return (
    <div class="side-list-view references-view">
      <DockViewHeader title="References">
        <Show when={state() && !state()!.loading && state()!.items.length > 0}>
          <span class="side-list-counts">{state()!.items.length}</span>
        </Show>
      </DockViewHeader>

      <Show when={state()}>
        {(s) => (
          <div class="ref-summary-bar" title={`From ${s().sourceRelPath}`}>
            <span class="ref-summary-symbol">{s().symbolLabel}</span>
            <span class="ref-summary-meta">
              {s().loading
                ? "Searching…"
                : `${s().items.length} ref${s().items.length === 1 ? "" : "s"} in ${groups().length} file${groups().length === 1 ? "" : "s"}`}
            </span>
          </div>
        )}
      </Show>

      <div class="side-list-scroll">
        <Show
          when={state()}
          fallback={
            <div class="side-list-empty">
              Press <kbd class="ref-kbd">Shift+F12</kbd> on a symbol, heading,
              or anchor to inspect references &amp; backlinks.
            </div>
          }
        >
          {(s) => (
            <Show
              when={!s().loading}
              fallback={<div class="side-list-empty">Finding references…</div>}
            >
              <Show
                when={groups().length > 0}
                fallback={
                  <div class="side-list-empty">
                    No references found for “{s().symbolLabel}”
                  </div>
                }
              >
                <For each={groups()}>
                  {(group) => {
                    const parts = () => splitRelPath(group.relPath);
                    const collapsed = () =>
                      Boolean(collapsedFiles()[group.relPath]);
                    return (
                      <div class="side-group">
                        <button
                          type="button"
                          class="side-group-header"
                          aria-expanded={collapsed() ? "false" : "true"}
                          title={group.relPath}
                          onClick={() => toggleCollapsed(group.relPath)}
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
                            {renderFileTypeIcon(parts().fileName)}
                          </span>
                          <span class="side-group-name">
                            {parts().fileName}
                          </span>
                          <Show when={parts().dir}>
                            <span class="side-group-dir">{parts().dir}</span>
                          </Show>
                          <span class="side-group-count">
                            {group.items.length}
                          </span>
                        </button>

                        <Show when={!collapsed()}>
                          <div class="side-group-items">
                            <For each={group.items}>
                              {(item) => {
                                const key = `${group.relPath}:${item.range.start.line}:${item.range.start.character}`;
                                const snippet = () => linePreviews()[key] ?? "";
                                return (
                                  <button
                                    type="button"
                                    class="ref-item"
                                    title={snippet() || group.relPath}
                                    onClick={() => {
                                      if (isNotistVirtualUri(item.uri)) {
                                        props.tabs.openVirtualLocation(
                                          item.uri,
                                          item.range.start.line,
                                          item.range.start.character,
                                        );
                                      } else {
                                        props.tabs.openLocation(
                                          group.relPath,
                                          item.range.start.line,
                                          item.range.start.character,
                                        );
                                      }
                                    }}
                                  >
                                    <span class="ref-item-line">
                                      :{item.range.start.line + 1}
                                    </span>
                                    <span class="ref-item-snippet">
                                      {snippet() ||
                                        `Ln ${item.range.start.line + 1}, Col ${item.range.start.character + 1}`}
                                    </span>
                                  </button>
                                );
                              }}
                            </For>
                          </div>
                        </Show>
                      </div>
                    );
                  }}
                </For>
              </Show>
            </Show>
          )}
        </Show>
      </div>
    </div>
  );
}
