import { createMemo, For, Show } from "solid-js";
import { getLspClient } from "../lsp/client";
import {
  getDocPath,
  isDocDirty,
  type WorkspaceState,
} from "../store/workspace";
import { withShortcutHint } from "./shortcuts";
import type { TabManager } from "./tabs";

interface StatusBarProps {
  tabs: TabManager;
  workspace: WorkspaceState;
  onOpenLspLogs?: (serverId: string | null) => void;
  onOpenLspSettings?: () => void;
}

export function StatusBar(props: StatusBarProps) {
  const lspClient = getLspClient();

  const activeDirty = createMemo<boolean | null>(() => {
    const doc = props.tabs.activeDoc();
    const provider = props.tabs.activeProvider();
    if (!doc || !provider) return null;
    if (provider.loadsText === false) return null;
    return isDocDirty(doc);
  });

  const isReadOnlyTab = createMemo(() => {
    const provider = props.tabs.activeProvider();
    return Boolean(provider && provider.loadsText === false);
  });

  const canSwitchEditor = createMemo(
    () => props.tabs.activeAvailableEditors().length > 1,
  );

  const activeRelPath = createMemo(() => {
    const doc = props.tabs.activeDoc();
    return doc ? getDocPath(doc) : null;
  });

  const activeLsp = createMemo(() => {
    const relPath = activeRelPath();
    const provider = props.tabs.activeProvider();
    if (!relPath || !provider || provider.loadsText === false) return null;
    const server = lspClient.getServerForPath(
      relPath,
      props.workspace.settings(),
    );
    if (!server) return null;
    const status = lspClient.statuses()[server.id];
    const state = status?.state ?? "idle";
    return {
      server,
      state,
      message: status?.message,
    };
  });

  const activeDiagnostics = createMemo(() => {
    const rootPath = props.workspace.rootPath();
    const relPath = activeRelPath();
    const list = lspClient.getDiagnosticsForPath(rootPath, relPath);
    let errors = 0;
    let warnings = 0;
    for (const diag of list) {
      const sev = diag.severity ?? 1;
      if (sev === 1) errors += 1;
      else if (sev === 2) warnings += 1;
    }
    return {
      errors,
      warnings,
      firstMessage: list[0]?.message ?? "",
    };
  });

  const themeLabel = () => {
    const mode = props.workspace.themeMode();
    if (mode === "system") return "System";
    if (mode === "light") return "Light";
    return "Dark";
  };

  return (
    <footer class="statusbar" aria-label="Editor status">
      <div class="statusbar-group">
        <Show
          when={activeDirty() !== null}
          fallback={
            <span class="status-item">
              {isReadOnlyTab() ? "Preview" : "Ready"}
            </span>
          }
        >
          <button
            type="button"
            class="status-btn"
            title={withShortcutHint(
              "Save file",
              props.workspace.settings().shortcuts.save,
            )}
            onClick={() => props.tabs.saveActiveTab()}
          >
            <span
              class={{
                "status-dot": true,
                "is-dirty": Boolean(activeDirty()),
              }}
            />
            <span>{activeDirty() ? "Unsaved" : "Saved"}</span>
          </button>
        </Show>

        <Show
          when={
            activeDiagnostics().errors > 0 || activeDiagnostics().warnings > 0
          }
        >
          <span
            class="status-diag"
            title={activeDiagnostics().firstMessage || "Diagnostics"}
          >
            <Show when={activeDiagnostics().errors > 0}>
              <span class="status-diag-error">
                {activeDiagnostics().errors}E
              </span>
            </Show>
            <Show when={activeDiagnostics().warnings > 0}>
              <span class="status-diag-warn">
                {activeDiagnostics().warnings}W
              </span>
            </Show>
          </span>
        </Show>

        <Show when={activeLsp()}>
          {(info) => {
            const label = () => {
              const s = info();
              if (s.state === "starting") return `${s.server.name}…`;
              if (s.state === "unavailable")
                return `${s.server.name} (not found)`;
              if (s.state === "error") return `${s.server.name} (error)`;
              return s.server.name;
            };
            const tooltip = () => {
              const s = info();
              const cmd = [s.server.command, ...s.server.args].join(" ");
              if (s.state === "unavailable") {
                return `${s.message ?? `${s.server.command} not found`} — Click to inspect LSP logs & configure`;
              }
              if (s.state === "error") {
                return `${s.server.name} error: ${s.message ?? "stopped"} — Click to inspect LSP logs`;
              }
              if (s.state === "ready") {
                return `${s.server.name} (${cmd}) · Ready — Click to inspect LSP logs or restart`;
              }
              return `${s.server.name} (${cmd}) · ${s.state} — Click to inspect LSP logs`;
            };
            return (
              <button
                type="button"
                class="status-btn lsp-status-btn"
                title={tooltip()}
                onClick={() => {
                  const s = info();
                  if (props.onOpenLspLogs) {
                    props.onOpenLspLogs(s.server.id);
                  } else if (
                    s.state === "unavailable" &&
                    props.onOpenLspSettings
                  ) {
                    props.onOpenLspSettings();
                  } else {
                    void lspClient.restartServer(s.server.id);
                  }
                }}
              >
                <span
                  class={{
                    "lsp-status-dot": true,
                    "is-ready": info().state === "ready",
                    "is-starting": info().state === "starting",
                    "is-unavailable": info().state === "unavailable",
                    "is-error": info().state === "error",
                  }}
                />
                <span>{label()}</span>
              </button>
            );
          }}
        </Show>
      </div>

      <div class="statusbar-group">
        <For each={props.tabs.statusItems()}>
          {(item) => (
            <Show
              when={item.onClick}
              fallback={
                <span class="status-item" title={item.title}>
                  {item.label}
                </span>
              }
            >
              {(handler) => (
                <button
                  type="button"
                  class="status-btn"
                  title={item.title}
                  onClick={() => handler()()}
                >
                  {item.label}
                </button>
              )}
            </Show>
          )}
        </For>

        <Show when={props.tabs.activeProvider()}>
          {(provider) => (
            <Show
              when={canSwitchEditor()}
              fallback={<span class="status-item">{provider().label}</span>}
            >
              <button
                type="button"
                class="status-btn"
                title={withShortcutHint(
                  "Switch editor view for this file",
                  props.workspace.settings().shortcuts.switchEditorView,
                )}
                onClick={() => props.tabs.cycleActiveTabEditor()}
              >
                {provider().label}
              </button>
            </Show>
          )}
        </Show>

        <button
          type="button"
          class="status-btn"
          title="Switch theme (System / Light / Dark)"
          onClick={() => props.workspace.cycleTheme()}
        >
          {themeLabel()}
        </button>
      </div>
    </footer>
  );
}
