import type { TransportCapabilities } from "./capabilities";
import type { VaultAppearance } from "./vaultRail";

export type RemoteAuthMode = "token" | "trusted-proxy" | "none";

export type RemoteTokenStorageKind = "safeStorage" | "fallback" | "none";

export type TransportConnectionState =
  "connected" | "connecting" | "reconnecting" | "disconnected";

export interface RemoteVaultProfile extends VaultAppearance {
  /** Stable identifier for this remote vault profile */
  id: string;
  /** Normalized server origin (e.g. "http://100.94.77.25:4711" or "https://notes.ts.net") */
  serverUrl: string;
  /** Display name (custom or detected from remote /api/workspace) */
  name: string;
  /** Authentication mode for connecting to this server */
  authMode: RemoteAuthMode;
  /** Whether a token is stored in the main process (raw token is never returned to renderer) */
  hasToken: boolean;
  /** How the token is persisted on disk */
  tokenStorage: RemoteTokenStorageKind;
  /** Last connected timestamp in epoch milliseconds */
  lastOpenedAt: number;
  /** Last observed remote vault name reported by /api/workspace */
  remoteVaultName?: string;
}

export interface SaveRemoteVaultInput {
  id?: string;
  serverUrl: string;
  name?: string;
  authMode: RemoteAuthMode;
  /** Optional raw token; omitted on edit to preserve existing stored token */
  token?: string;
  /** Explicitly clear any stored token */
  clearToken?: boolean;
  appearance?: VaultAppearance;
}

export interface TestRemoteConnectionInput {
  serverUrl: string;
  authMode: RemoteAuthMode;
  token?: string;
  /** Optional saved vault ID so testConnection can reuse its securely stored token */
  vaultId?: string;
}

export interface RemoteConnectionTestResult {
  ok: boolean;
  serverUrl: string;
  vaultName?: string;
  capabilities?: TransportCapabilities;
  authMode?: string;
  error?: string;
  statusCode?: number;
  latencyMs?: number;
}

export interface RemoteConnectResult {
  ok: boolean;
  vault?: RemoteVaultProfile;
  serverUrl?: string;
  vaultName?: string;
  capabilities?: TransportCapabilities;
  error?: string;
}

export interface ActiveRemoteSessionInfo {
  vaultId: string;
  name: string;
  serverUrl: string;
  hostLabel: string;
  authMode: RemoteAuthMode;
}

export function extractRemoteHostLabel(serverUrl: string): string {
  const trimmed = serverUrl.trim();
  if (!trimmed) {
    if (typeof window !== "undefined" && window.location?.host) {
      return window.location.host;
    }
    return "remote";
  }
  try {
    const parsed = new URL(trimmed);
    return parsed.host || trimmed;
  } catch {
    return trimmed.replace(/^https?:\/\//i, "").replace(/\/.*$/, "");
  }
}
