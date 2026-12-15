import type { WorkspaceSettings } from "../../../shared/ipc";
import {
  findMatchingLspServer,
  resolveLspServerConfigs,
  type LspServerConfig,
  type LspServerState,
  type LspServerStatus,
} from "../../../shared/lsp";

export interface StatusBarLspDisplay {
  server: LspServerConfig;
  state: LspServerState;
  message?: string;
}

export interface ResolveStatusBarLspInput {
  activeRelPath: string | null;
  activeLoadsText: boolean;
  settings: WorkspaceSettings;
  statuses: Record<string, LspServerStatus>;
}

/**
 * Resolves which LSP server status chip should be displayed in the StatusBar:
 * - When an editable text tab matches an enabled server, show that server.
 * - Otherwise, surface any enabled server currently in `state === "starting"`
 *   so background startup (e.g. direnv/Nix evaluation after workspace switch)
 *   stays visible without cluttering the bar once idle/ready.
 */
export function resolveStatusBarLsp(
  input: ResolveStatusBarLspInput,
): StatusBarLspDisplay | null {
  if (input.activeRelPath && input.activeLoadsText) {
    const matched = findMatchingLspServer(
      input.activeRelPath,
      input.settings.lspServers,
    );
    if (matched) {
      const status = input.statuses[matched.id];
      return {
        server: matched,
        state: status?.state ?? "idle",
        message: status?.message,
      };
    }
  }

  const allServers = resolveLspServerConfigs(input.settings.lspServers);
  for (const server of allServers) {
    if (!server.enabled) continue;
    const status = input.statuses[server.id];
    if (status?.state === "starting") {
      return {
        server,
        state: "starting",
        message: status.message,
      };
    }
  }

  return null;
}

export function formatStatusBarLspLabel(info: StatusBarLspDisplay): string {
  if (info.state === "starting") {
    const detail = info.message?.trim();
    return detail ? `${info.server.name} · ${detail}` : `${info.server.name}…`;
  }
  if (info.state === "unavailable") {
    return `${info.server.name} (not found)`;
  }
  if (info.state === "error") {
    return `${info.server.name} (error)`;
  }
  return info.server.name;
}

export function formatStatusBarLspTooltip(info: StatusBarLspDisplay): string {
  const cmd = [info.server.command, ...info.server.args].join(" ");
  if (info.state === "starting") {
    const detail = info.message?.trim() || "Starting…";
    return `${info.server.name} (${cmd}) · ${detail} — Click to inspect LSP logs`;
  }
  if (info.state === "unavailable") {
    return `${info.message ?? `${info.server.command} not found`} — Click to inspect LSP logs & configure`;
  }
  if (info.state === "error") {
    return `${info.server.name} error: ${info.message ?? "stopped"} — Click to inspect LSP logs`;
  }
  if (info.state === "ready") {
    return `${info.server.name} (${cmd}) · Ready — Click to inspect LSP logs or restart`;
  }
  return `${info.server.name} (${cmd}) · ${info.state} — Click to inspect LSP logs`;
}
