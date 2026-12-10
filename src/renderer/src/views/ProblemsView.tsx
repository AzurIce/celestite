import { createMemo, createSignal, For, Show } from "solid-js";
import type { LspDiagnostic } from "@shared/lsp";
import { renderFileTypeIcon } from "../components/FileIcons";
import { ChevronDownIcon, ChevronRightIcon } from "../components/Icons";
import { getLspClient, type WorkspaceDiagnosticGroup } from "../lsp/client";
import type { WorkspaceState } from "../store/workspace";
import { DockViewHeader } from "../workbench/DockViewHeader";
import type { TabManager } from "../workbench/tabs";

interface ProblemsViewProps {
  workspace: WorkspaceState;
  tabs: TabManager;
}

type SeverityFilter = "all" | "errors" | "warnings";

const AUTO_COLLAPSE_THRESHOLD = 60;
const DEFAULT_EXPANDED_GROUPS = 5;
const INITIAL_GROUPS_LIMIT = 40;
const INITIAL_ITEMS_PER_GROUP = 35;

function splitRelPath(relPath: string): { fileName: string; dir: string } {
  const idx = relPath.lastIndexOf("/");
  if (idx === -1) return { fileName: relPath, dir: "" };
  return {
    fileName: relPath.slice(idx + 1),
    dir: relPath.slice(0, idx),
  };
}

function diagnosticSeverityClass(diag: LspDiagnostic): string {
  const sev = diag.severity ?? 1;
  if (sev === 1) return "is-error";
  if (sev === 2) return "is-warn";
  return "is-info";
}

export function ProblemsView(props: ProblemsViewProps) {
  const lspClient = getLspClient();
  const [severityFilter, setSeverityFilter] =
    createSignal<SeverityFilter>("all");
  const [query, setQuery] = createSignal("");
  const [collapsedOverrides, setCollapsedOverrides] = createSignal<
    Record<string, boolean>
  >({});
  const [groupLimit, setGroupLimit] = createSignal(INITIAL_GROUPS_LIMIT);
  const [itemLimits, setItemLimits] = createSignal<Record<string, number>>({});

  const allGroups = createMemo<WorkspaceDiagnosticGroup[]>(() =>
    lspClient.getWorkspaceDiagnostics(props.workspace.rootPath()),
  );

  const totals = createMemo(() => {
    let errors = 0;
    let warnings = 0;
    let total = 0;
    for (const g of allGroups()) {
      errors += g.errors;
      warnings += g.warnings;
      total += g.diagnostics.length;
    }
    return { errors, warnings, total };
  });

  const filteredGroups = createMemo<WorkspaceDiagnosticGroup[]>(() => {
    const filter = severityFilter();
    const q = query().trim().toLowerCase();
    const out: WorkspaceDiagnosticGroup[] = [];

    for (const group of allGroups()) {
      const pathMatches = !q || group.relPath.toLowerCase().includes(q);
      const matched = group.diagnostics.filter((d) => {
        const sev = d.severity ?? 1;
        if (filter === "errors" && sev !== 1) return false;
        if (filter === "warnings" && sev !== 2) return false;
        if (!q || pathMatches) return true;
        return (
          d.message.toLowerCase().includes(q) ||
          (d.source?.toLowerCase().includes(q) ?? false) ||
          (d.code !== undefined && String(d.code).toLowerCase().includes(q))
        );
      });
      if (matched.length === 0) continue;
      let errors = 0;
      let warnings = 0;
      for (const d of matched) {
        const sev = d.severity ?? 1;
        if (sev === 1) errors += 1;
        else if (sev === 2) warnings += 1;
      }
      out.push({
        uri: group.uri,
        relPath: group.relPath,
        diagnostics: matched,
        errors,
        warnings,
      });
    }
    return out;
  });

  const visibleGroups = createMemo(() =>
    filteredGroups().slice(0, groupLimit()),
  );

  const isGroupCollapsed = (relPath: string, index: number): boolean => {
    const override = collapsedOverrides()[relPath];
    if (override !== undefined) return override;
    if (query().trim()) return false;
    return (
      totals().total > AUTO_COLLAPSE_THRESHOLD &&
      index >= DEFAULT_EXPANDED_GROUPS
    );
  };

  const toggleFileCollapsed = (relPath: string, index: number) => {
    const currentlyCollapsed = isGroupCollapsed(relPath, index);
    setCollapsedOverrides((prev) => ({
      ...prev,
      [relPath]: !currentlyCollapsed,
    }));
  };

  const showMoreInFile = (relPath: string, totalInFile: number) => {
    setItemLimits((prev) => ({
      ...prev,
      [relPath]: Math.min(
        totalInFile,
        (prev[relPath] ?? INITIAL_ITEMS_PER_GROUP) + 60,
      ),
    }));
  };

  return (
    <div class="side-list-view problems-view">
      <DockViewHeader title="Problems">
        <Show when={totals().errors > 0 || totals().warnings > 0}>
          <span class="side-list-counts">
            <Show when={totals().errors > 0}>
              <span class="status-diag-error">{totals().errors}E</span>
            </Show>
            <Show when={totals().warnings > 0}>
              <span class="status-diag-warn">{totals().warnings}W</span>
            </Show>
          </span>
        </Show>
      </DockViewHeader>

      <div class="side-list-toolbar">
        <input
          type="text"
          class="side-list-filter"
          placeholder="Filter problems…"
          aria-label="Filter problems"
          value={query()}
          onInput={(e) => {
            setQuery(e.currentTarget.value);
            setGroupLimit(INITIAL_GROUPS_LIMIT);
          }}
        />
        <div
          class="side-list-pills"
          role="tablist"
          aria-label="Filter by severity"
        >
          <button
            type="button"
            role="tab"
            aria-selected={severityFilter() === "all" ? "true" : "false"}
            class={{
              "side-list-pill": true,
              "is-active": severityFilter() === "all",
            }}
            onClick={() => setSeverityFilter("all")}
          >
            All ({totals().total})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={severityFilter() === "errors" ? "true" : "false"}
            class={{
              "side-list-pill": true,
              "is-active": severityFilter() === "errors",
            }}
            onClick={() => setSeverityFilter("errors")}
          >
            Errors ({totals().errors})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={severityFilter() === "warnings" ? "true" : "false"}
            class={{
              "side-list-pill": true,
              "is-active": severityFilter() === "warnings",
            }}
            onClick={() => setSeverityFilter("warnings")}
          >
            Warnings ({totals().warnings})
          </button>
        </div>
      </div>

      <div class="side-list-scroll">
        <Show
          when={props.workspace.rootPath() !== null}
          fallback={
            <div class="side-list-empty">Open a vault to inspect problems</div>
          }
        >
          <Show
            when={filteredGroups().length > 0}
            fallback={
              <div class="side-list-empty">
                {totals().total === 0
                  ? "No problems detected in workspace"
                  : "No matching problems"}
              </div>
            }
          >
            <For each={visibleGroups()}>
              {(group, idx) => {
                const parts = () => splitRelPath(group.relPath);
                const collapsed = () => isGroupCollapsed(group.relPath, idx());
                const limit = () =>
                  itemLimits()[group.relPath] ?? INITIAL_ITEMS_PER_GROUP;
                const shownDiagnostics = () =>
                  group.diagnostics.slice(0, limit());
                const remainingInFile = () =>
                  group.diagnostics.length - shownDiagnostics().length;

                return (
                  <div class="side-group">
                    <button
                      type="button"
                      class="side-group-header"
                      aria-expanded={collapsed() ? "false" : "true"}
                      title={group.relPath}
                      onClick={() => toggleFileCollapsed(group.relPath, idx())}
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
                      <span class="side-group-name">{parts().fileName}</span>
                      <Show when={parts().dir}>
                        <span class="side-group-dir">{parts().dir}</span>
                      </Show>
                      <span class="side-group-count">
                        {group.diagnostics.length}
                      </span>
                    </button>

                    <Show when={!collapsed()}>
                      <div class="side-group-items">
                        <For each={shownDiagnostics()}>
                          {(diag) => (
                            <button
                              type="button"
                              class="problem-item"
                              title={diag.message}
                              onClick={() => {
                                props.tabs.openLocation(
                                  group.relPath,
                                  diag.range.start.line,
                                  diag.range.start.character,
                                );
                              }}
                            >
                              <span
                                class={{
                                  "problem-sev-dot": true,
                                  [diagnosticSeverityClass(diag)]: true,
                                }}
                              />
                              <span class="problem-item-body">
                                <span class="problem-item-msg">
                                  {diag.message}
                                </span>
                                <span class="problem-item-meta">
                                  <span>
                                    Ln {diag.range.start.line + 1}, Col{" "}
                                    {diag.range.start.character + 1}
                                  </span>
                                  <Show when={diag.source}>
                                    <span>· {diag.source}</span>
                                  </Show>
                                  <Show when={diag.code !== undefined}>
                                    <span>[{String(diag.code)}]</span>
                                  </Show>
                                </span>
                              </span>
                            </button>
                          )}
                        </For>
                        <Show when={remainingInFile() > 0}>
                          <button
                            type="button"
                            class="side-show-more-btn"
                            onClick={() =>
                              showMoreInFile(
                                group.relPath,
                                group.diagnostics.length,
                              )
                            }
                          >
                            Show {Math.min(60, remainingInFile())} more (
                            {remainingInFile()} remaining)
                          </button>
                        </Show>
                      </div>
                    </Show>
                  </div>
                );
              }}
            </For>

            <Show when={filteredGroups().length > visibleGroups().length}>
              <button
                type="button"
                class="side-show-more-btn is-root"
                onClick={() => setGroupLimit((n) => n + 40)}
              >
                Show more files (
                {filteredGroups().length - visibleGroups().length} remaining)
              </button>
            </Show>
          </Show>
        </Show>
      </div>
    </div>
  );
}
