import { createMemo, For, Show } from "solid-js";
import { extractRemoteHostLabel } from "@shared/remoteVault";
import { RemoteServerIcon } from "../components/Icons";
import { getLspClient } from "../lsp/client";
import { buildReaderUrl, buildShellModeUrl } from "../mobile/mode";
import {
  getDocPath,
  isDocDirty,
  type WorkspaceState,
} from "../store/workspace";
import {
  activeRemoteSession,
  transportCapabilities,
  transportConnectionState,
} from "../transport";
import { withShortcutHint } from "./shortcuts";
import {
  formatStatusBarLspLabel,
  formatStatusBarLspTooltip,
  resolveStatusBarLsp,
} from "./statusBarLsp";
import type { TabManager } from "./tabs";

interface StatusBarProps {
  tabs: TabManager;
  workspace: WorkspaceState;
  terminalOpen?: boolean;
  terminalCount?: number;
  onToggleTerminal?: () => void;
  onOpenProblems?: () => void;
  onOpenLspLogs?: (serverId: string | null) => void;
  onOpenLspSettings?: () => void;
  onOpenRemoteConnection?: () => void;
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
    const provider = props.tabs.activeProvider();
    return resolveStatusBarLsp({
      activeRelPath: activeRelPath(),
      activeLoadsText: Boolean(provider && provider.loadsText !== false),
      settings: props.workspace.settings(),
      statuses: lspClient.statuses(),
    });
  });

  const vaultDiagnostics = createMemo(() =>
    lspClient.getTotalDiagnosticCounts(props.workspace.rootPath()),
  );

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

  const activeProgressItem = createMemo(() => {
    const list = Object.values(lspClient.activeProgress());
    return list.length > 0 ? list[0] : null;
  });

  const diagTooltip = () => {
    const v = vaultDiagnostics();
    const a = activeDiagnostics();
    const parts = [
      `Vault: ${v.errors} error(s), ${v.warnings} warning(s) across ${v.files} file(s)`,
    ];
    if (a.errors > 0 || a.warnings > 0) {
      parts.push(`Current file: ${a.errors}E, ${a.warnings}W`);
      if (a.firstMessage) parts.push(a.firstMessage);
    }
    parts.push("Click to open Problems");
    return parts.join(" · ");
  };

  const caps = () => transportCapabilities();
  const connState = () => transportConnectionState();
  const remoteSession = () => activeRemoteSession();
  const isRemoteOrWeb = () => caps().mode !== "desktop-local";
  const remoteHostLabel = () => {
    const session = remoteSession();
    if (session) return session.hostLabel;
    return extractRemoteHostLabel("");
  };
  const remoteConnSuffix = () => {
    const st = connState();
    if (st === "reconnecting") return "Reconnecting…";
    if (st === "connecting") return "Connecting…";
    if (st === "disconnected") return "Offline";
    return "";
  };
  const remoteBadgeTooltip = () => {
    const session = remoteSession();
    const target = session ? session.serverUrl : remoteHostLabel();
    const access = caps().write ? "Read / Write" : "Read-only";
    const st = connState();
    return `${caps().mode === "desktop-remote" ? "Remote server" : "Web server"}: ${target} · ${access} · ${st}`;
  };

  const themeLabel = () => {
    const mode = props.workspace.themeMode();
    if (mode === "system") return "System";
    if (mode === "light") return "Light";
    return "Dark";
  };

  return (
    <footer class="statusbar" aria-label="Editor status">
      <div class="statusbar-group">
        <Show when={isRemoteOrWeb()}>
          <Show
            when={
              props.onOpenRemoteConnection && caps().mode === "desktop-remote"
            }
            fallback={
              <span
                class={{
                  "status-item": true,
                  "status-remote-badge": true,
                  [`is-${connState()}`]: true,
                }}
                title={remoteBadgeTooltip()}
              >
                <span
                  class={{
                    "status-remote-dot": true,
                    [`is-${connState()}`]: true,
                  }}
                />
                <RemoteServerIcon size={11} />
                <span class="status-remote-host">{remoteHostLabel()}</span>
                <span class="status-remote-perm">
                  {caps().write ? "RW" : "RO"}
                </span>
                <Show when={remoteConnSuffix()}>
                  <span class="status-remote-state">{remoteConnSuffix()}</span>
                </Show>
              </span>
            }
          >
            <button
              type="button"
              class={{
                "status-btn": true,
                "status-remote-badge": true,
                [`is-${connState()}`]: true,
              }}
              title={remoteBadgeTooltip()}
              onClick={() => props.onOpenRemoteConnection?.()}
            >
              <span
                class={{
                  "status-remote-dot": true,
                  [`is-${connState()}`]: true,
                }}
              />
              <RemoteServerIcon size={11} />
              <span class="status-remote-host">{remoteHostLabel()}</span>
              <span class="status-remote-perm">
                {caps().write ? "RW" : "RO"}
              </span>
              <Show when={remoteConnSuffix()}>
                <span class="status-remote-state">{remoteConnSuffix()}</span>
              </Show>
            </button>
          </Show>
        </Show>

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
            vaultDiagnostics().errors > 0 || vaultDiagnostics().warnings > 0
          }
        >
          <button
            type="button"
            class="status-btn status-diag"
            title={diagTooltip()}
            onClick={() => props.onOpenProblems?.()}
          >
            <Show when={vaultDiagnostics().errors > 0}>
              <span class="status-diag-error">
                {vaultDiagnostics().errors}E
              </span>
            </Show>
            <Show when={vaultDiagnostics().warnings > 0}>
              <span class="status-diag-warn">
                {vaultDiagnostics().warnings}W
              </span>
            </Show>
          </button>
        </Show>

        <Show when={activeLsp()}>
          {(info) => {
            const label = () => formatStatusBarLspLabel(info());
            const tooltip = () => formatStatusBarLspTooltip(info());
            return (
              <button
                type="button"
                class={{
                  "status-btn": true,
                  "lsp-status-btn": true,
                  "is-starting": info().state === "starting",
                }}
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
                <span class="lsp-status-label">{label()}</span>
              </button>
            );
          }}
        </Show>

        <Show when={activeProgressItem()}>
          {(prog) => (
            <button
              type="button"
              class="status-btn status-progress"
              title={`${prog().serverId}: ${prog().title}${prog().message ? ` — ${prog().message}` : ""}${prog().percentage !== undefined ? ` (${Math.round(prog().percentage!)}%)` : ""}`}
              onClick={() => props.onOpenLspLogs?.(prog().serverId)}
            >
              <span class="lsp-status-dot is-starting" />
              <span class="status-progress-text">
                {prog().title}
                <Show when={prog().message}> · {prog().message}</Show>
                <Show when={prog().percentage !== undefined}>
                  {" "}
                  {Math.round(prog().percentage!)}%
                </Show>
              </span>
            </button>
          )}
        </Show>

        <Show when={lspClient.statusNotice()}>
          {(notice) => (
            <span class="status-item status-notice">{notice()}</span>
          )}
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

        <Show when={props.onToggleTerminal}>
          <button
            type="button"
            class={{
              "status-btn": true,
              "is-terminal-open": Boolean(props.terminalOpen),
            }}
            title={withShortcutHint(
              "Toggle terminal",
              props.workspace.settings().shortcuts.toggleTerminal,
            )}
            onClick={() => props.onToggleTerminal?.()}
          >
            <span>
              Terminal
              <Show when={(props.terminalCount ?? 0) > 0}>
                {` (${props.terminalCount})`}
              </Show>
            </span>
          </button>
        </Show>

        <Show when={caps().mode === "web"}>
          <button
            type="button"
            class="status-btn"
            title="Switch to Mobile / Single-Column Reader mode"
            onClick={() => {
              const withMode = buildShellModeUrl(
                window.location.href,
                "reader",
              );
              const nextUrl = buildReaderUrl(
                new URL(withMode, window.location.origin).href,
                activeRelPath(),
              );
              window.location.assign(nextUrl);
            }}
          >
            Reader
          </button>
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
