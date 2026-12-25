import { randomUUID } from "node:crypto";
import {
  chmod,
  mkdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import type { TransportCapabilities } from "../shared/capabilities";
import type {
  RemoteAuthMode,
  RemoteConnectionTestResult,
  RemoteConnectResult,
  RemoteTokenStorageKind,
  RemoteVaultProfile,
  SaveRemoteVaultInput,
  TestRemoteConnectionInput,
} from "../shared/remoteVault";
import { extractRemoteHostLabel } from "../shared/remoteVault";
import { sanitizeVaultAppearance } from "../shared/vaultRail";

const REMOTE_VAULTS_FILENAME = "remote-vaults.json";
const TEMP_PREFIX = ".celestite-remote-tmp-";
const DEFAULT_PROBE_TIMEOUT_MS = 8_000;

export interface TokenCipher {
  isEncryptionAvailable(): boolean;
  encrypt(plaintext: string): string;
  decrypt(ciphertext: string): string;
}

export interface PersistedRemoteVaultRecord {
  id: string;
  serverUrl: string;
  name: string;
  authMode: RemoteAuthMode;
  tokenCipher?: string;
  tokenStorage: RemoteTokenStorageKind;
  lastOpenedAt: number;
  remoteVaultName?: string;
  alias?: string;
  shortLabel?: string;
  color?: RemoteVaultProfile["color"];
  icon?: RemoteVaultProfile["icon"];
}

export interface ActiveRemoteOriginSession {
  vaultId: string;
  origin: string;
  authMode: RemoteAuthMode;
  token?: string;
}

export interface NormalizedRemoteUrl {
  origin: string;
  hostLabel: string;
}

/**
 * Validates and normalizes a user-supplied remote server URL into a canonical
 * `http://host[:port]` or `https://host[:port]` origin.
 */
export function normalizeRemoteServerUrl(raw: string): NormalizedRemoteUrl {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error("Server URL is required");
  }
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)
    ? trimmed
    : `http://${trimmed}`;

  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch {
    throw new Error(`Invalid server URL: ${raw}`);
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(
      `Unsupported protocol "${parsed.protocol}" (use http:// or https://)`,
    );
  }
  if (!parsed.hostname) {
    throw new Error("Server URL is missing a hostname");
  }
  if (parsed.username || parsed.password) {
    throw new Error(
      "Embedded credentials in URL are not allowed; enter the token in the Token field",
    );
  }

  const origin = parsed.origin.replace(/\/+$/, "");
  return {
    origin,
    hostLabel: extractRemoteHostLabel(origin),
  };
}

/**
 * Converts an `http://` / `https://` / `ws://` / `wss://` URL to its canonical
 * HTTP(S) origin string for exact single-origin comparison.
 */
export function canonicalHttpOriginForUrl(requestUrl: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(requestUrl);
  } catch {
    return null;
  }
  if (parsed.protocol === "http:" || parsed.protocol === "https:") {
    return parsed.origin;
  }
  if (parsed.protocol === "ws:") {
    return `http://${parsed.host}`;
  }
  if (parsed.protocol === "wss:") {
    return `https://${parsed.host}`;
  }
  return null;
}

/**
 * Strictly checks whether `requestUrl` belongs to the exact single active remote
 * origin (matching scheme family http/ws vs https/wss, hostname, and port).
 */
export function shouldInjectAuthHeader(
  requestUrl: string,
  activeOrigin: string | null,
): boolean {
  if (!activeOrigin) return false;
  let targetOrigin: URL;
  try {
    targetOrigin = new URL(activeOrigin);
  } catch {
    return false;
  }
  if (targetOrigin.protocol !== "http:" && targetOrigin.protocol !== "https:") {
    return false;
  }

  let reqUrl: URL;
  try {
    reqUrl = new URL(requestUrl);
  } catch {
    return false;
  }

  const expectedWsProto = targetOrigin.protocol === "https:" ? "wss:" : "ws:";
  if (
    reqUrl.protocol !== targetOrigin.protocol &&
    reqUrl.protocol !== expectedWsProto
  ) {
    return false;
  }

  return reqUrl.host.toLowerCase() === targetOrigin.host.toLowerCase();
}

/**
 * Pure request-header transformer used by Electron's `onBeforeSendHeaders`.
 * Injects `Authorization: Bearer <token>` ONLY for the exact active remote origin
 * and NEVER modifies headers for any other origin.
 */
export function applyOriginScopedAuthHeader(
  requestUrl: string,
  headers: Record<string, string>,
  activeSession: ActiveRemoteOriginSession | null,
): Record<string, string> {
  if (
    !activeSession ||
    activeSession.authMode !== "token" ||
    !activeSession.token
  ) {
    return headers;
  }
  if (!shouldInjectAuthHeader(requestUrl, activeSession.origin)) {
    return headers;
  }
  const next = { ...headers };
  // Remove any lower-case duplicate before setting canonical Authorization header
  for (const key of Object.keys(next)) {
    if (key.toLowerCase() === "authorization") {
      delete next[key];
    }
  }
  next["Authorization"] = `Bearer ${activeSession.token}`;
  return next;
}

/**
 * Pure request filter enforcing single-origin allowance for plain `http:`, `ws:`,
 * and `wss:` network traffic from the Electron renderer.
 */
export function isAllowedRemoteRequestUrl(
  requestUrl: string,
  activeOrigin: string | null,
  allowedDevOrigins: readonly string[] = [],
): boolean {
  let parsed: URL;
  try {
    parsed = new URL(requestUrl);
  } catch {
    return false;
  }
  const proto = parsed.protocol.toLowerCase();
  // Always permit local/internal schemes and standard HTTPS assets (fonts, images, etc.)
  if (
    proto === "file:" ||
    proto === "celestite-file:" ||
    proto === "devtools:" ||
    proto === "chrome-extension:" ||
    proto === "data:" ||
    proto === "blob:" ||
    proto === "https:"
  ) {
    return true;
  }

  if (proto === "http:" || proto === "ws:" || proto === "wss:") {
    if (shouldInjectAuthHeader(requestUrl, activeOrigin)) {
      return true;
    }
    for (const devOrigin of allowedDevOrigins) {
      if (shouldInjectAuthHeader(requestUrl, devOrigin)) {
        return true;
      }
    }
    return false;
  }

  return false;
}

/**
 * Pure response-header transformer used by Electron's `onHeadersReceived` so
 * cross-origin `fetch()`, dynamic ESM `import()`, PDF.js, and media requests
 * to the single active remote origin satisfy Chromium CORS checks without
 * weakening the headless server's CORS policy for external web browsers.
 */
export function applyOriginScopedCorsHeaders(
  requestUrl: string,
  responseHeaders: Record<string, string[]>,
  activeOrigin: string | null,
  rendererOrigin?: string,
): Record<string, string[]> {
  if (!shouldInjectAuthHeader(requestUrl, activeOrigin)) {
    return responseHeaders;
  }
  const next: Record<string, string[]> = {};
  for (const [k, v] of Object.entries(responseHeaders)) {
    const lower = k.toLowerCase();
    if (
      lower === "access-control-allow-origin" ||
      lower === "access-control-allow-credentials" ||
      lower === "access-control-allow-headers" ||
      lower === "access-control-allow-methods" ||
      lower === "access-control-expose-headers"
    ) {
      continue;
    }
    next[k] = v;
  }

  const allowOrigin =
    rendererOrigin && rendererOrigin !== "null" ? rendererOrigin : "*";
  next["Access-Control-Allow-Origin"] = [allowOrigin];
  if (allowOrigin !== "*") {
    next["Access-Control-Allow-Credentials"] = ["true"];
  }
  next["Access-Control-Allow-Methods"] = [
    "GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS",
  ];
  next["Access-Control-Allow-Headers"] = [
    "Authorization, Content-Type, X-Folder, X-Filename, Range",
  ];
  next["Access-Control-Expose-Headers"] = [
    "X-Celestite-Sha256, X-Celestite-Mtime-Ms, X-Celestite-Size, Accept-Ranges, Content-Range, Content-Length, ETag",
  ];
  return next;
}

/**
 * Dynamically appends ONLY the single active remote origin (HTTP + WS) to a
 * Content-Security-Policy directive string when a remote vault is connected.
 */
export function buildRemoteCspHeader(
  baseCsp: string,
  activeOrigin: string | null,
): string {
  if (!activeOrigin) return baseCsp;
  let parsed: URL;
  try {
    parsed = new URL(activeOrigin);
  } catch {
    return baseCsp;
  }
  const httpOrigin = parsed.origin;
  const wsOrigin =
    parsed.protocol === "https:"
      ? `wss://${parsed.host}`
      : `ws://${parsed.host}`;

  const directives = baseCsp
    .split(";")
    .map((d) => d.trim())
    .filter(Boolean);

  const extendMap: Record<string, string[]> = {
    "script-src": [httpOrigin],
    "style-src": [httpOrigin],
    "font-src": [httpOrigin],
    "img-src": [httpOrigin],
    "media-src": [httpOrigin],
    "connect-src": [httpOrigin, wsOrigin],
    "frame-src": [httpOrigin],
  };

  return directives
    .map((dir) => {
      const spaceIdx = dir.indexOf(" ");
      const name = (
        spaceIdx === -1 ? dir : dir.slice(0, spaceIdx)
      ).toLowerCase();
      const additions = extendMap[name];
      if (!additions) return dir;
      const existing = new Set(dir.split(/\s+/));
      const toAdd = additions.filter((item) => !existing.has(item));
      return toAdd.length > 0 ? `${dir} ${toAdd.join(" ")}` : dir;
    })
    .join("; ");
}

function encodeFallbackToken(plain: string): string {
  return Buffer.from(plain, "utf8").toString("base64");
}

function decodeFallbackToken(encoded: string): string {
  return Buffer.from(encoded, "base64").toString("utf8");
}

function sanitizeAuthMode(raw: unknown): RemoteAuthMode {
  if (raw === "token" || raw === "trusted-proxy" || raw === "none") {
    return raw;
  }
  return "token";
}

function toPublicProfile(rec: PersistedRemoteVaultRecord): RemoteVaultProfile {
  const appearance = sanitizeVaultAppearance(rec);
  return {
    id: rec.id,
    serverUrl: rec.serverUrl,
    name: rec.name,
    authMode: rec.authMode,
    hasToken: Boolean(rec.tokenCipher),
    tokenStorage: rec.tokenCipher ? rec.tokenStorage : "none",
    lastOpenedAt: rec.lastOpenedAt,
    ...(rec.remoteVaultName ? { remoteVaultName: rec.remoteVaultName } : {}),
    ...appearance,
  };
}

export interface RemoteVaultStoreOptions {
  dataDir: string | (() => string);
  cipher?: TokenCipher;
}

export class RemoteVaultStore {
  private readonly dataDir: string | (() => string);
  private readonly cipher?: TokenCipher;
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(options: RemoteVaultStoreOptions) {
    this.dataDir = options.dataDir;
    this.cipher = options.cipher;
  }

  private getFilePath(): string {
    const dir =
      typeof this.dataDir === "function" ? this.dataDir() : this.dataDir;
    return join(dir, REMOTE_VAULTS_FILENAME);
  }

  private encryptToken(plaintext: string): {
    tokenCipher: string;
    tokenStorage: RemoteTokenStorageKind;
  } {
    if (this.cipher?.isEncryptionAvailable()) {
      return {
        tokenCipher: this.cipher.encrypt(plaintext),
        tokenStorage: "safeStorage",
      };
    }
    return {
      tokenCipher: encodeFallbackToken(plaintext),
      tokenStorage: "fallback",
    };
  }

  private decryptToken(rec: PersistedRemoteVaultRecord): string | undefined {
    if (!rec.tokenCipher) return undefined;
    if (rec.tokenStorage === "safeStorage") {
      if (!this.cipher?.isEncryptionAvailable()) {
        throw new Error(
          "OS keychain encryption is unavailable to decrypt saved remote token",
        );
      }
      return this.cipher.decrypt(rec.tokenCipher);
    }
    if (rec.tokenStorage === "fallback") {
      return decodeFallbackToken(rec.tokenCipher);
    }
    return undefined;
  }

  private async readRecords(): Promise<PersistedRemoteVaultRecord[]> {
    try {
      const raw = await readFile(this.getFilePath(), "utf8");
      const parsed = JSON.parse(raw) as { vaults?: unknown };
      if (
        !parsed ||
        typeof parsed !== "object" ||
        !Array.isArray(parsed.vaults)
      ) {
        return [];
      }
      const result: PersistedRemoteVaultRecord[] = [];
      const seenIds = new Set<string>();
      for (const item of parsed.vaults) {
        if (!item || typeof item !== "object") continue;
        const rec = item as Record<string, unknown>;
        const id = typeof rec.id === "string" ? rec.id.trim() : "";
        const rawUrl =
          typeof rec.serverUrl === "string" ? rec.serverUrl.trim() : "";
        if (!id || !rawUrl || seenIds.has(id)) continue;
        let normalizedUrl: NormalizedRemoteUrl;
        try {
          normalizedUrl = normalizeRemoteServerUrl(rawUrl);
        } catch {
          continue;
        }
        seenIds.add(id);
        const appearance = sanitizeVaultAppearance(rec);
        const tokenCipher =
          typeof rec.tokenCipher === "string" && rec.tokenCipher
            ? rec.tokenCipher
            : undefined;
        const tokenStorage: RemoteTokenStorageKind =
          rec.tokenStorage === "safeStorage" || rec.tokenStorage === "fallback"
            ? rec.tokenStorage
            : tokenCipher
              ? "fallback"
              : "none";
        result.push({
          id,
          serverUrl: normalizedUrl.origin,
          name:
            typeof rec.name === "string" && rec.name.trim()
              ? rec.name.trim()
              : normalizedUrl.hostLabel,
          authMode: sanitizeAuthMode(rec.authMode),
          ...(tokenCipher ? { tokenCipher } : {}),
          tokenStorage: tokenCipher ? tokenStorage : "none",
          lastOpenedAt:
            typeof rec.lastOpenedAt === "number" ? rec.lastOpenedAt : 0,
          ...(typeof rec.remoteVaultName === "string" &&
          rec.remoteVaultName.trim()
            ? { remoteVaultName: rec.remoteVaultName.trim() }
            : {}),
          ...appearance,
        });
      }
      return result;
    } catch {
      return [];
    }
  }

  private async writeRecords(
    records: readonly PersistedRemoteVaultRecord[],
  ): Promise<void> {
    const filePath = this.getFilePath();
    const dir = dirname(filePath);
    const tmp = join(dir, `${TEMP_PREFIX}${randomUUID()}`);
    await mkdir(dir, { recursive: true });
    try {
      await writeFile(
        tmp,
        `${JSON.stringify({ version: 1, vaults: records }, null, 2)}\n`,
        { encoding: "utf8", mode: 0o600 },
      );
      await chmod(tmp, 0o600).catch(() => undefined);
      await rename(tmp, filePath);
    } catch (err) {
      await rm(tmp, { force: true }).catch(() => undefined);
      throw err;
    }
  }

  private runSerialized<T>(fn: () => Promise<T>): Promise<T> {
    const task = this.writeQueue.then(fn, fn);
    this.writeQueue = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  }

  async listVaults(): Promise<RemoteVaultProfile[]> {
    await this.writeQueue;
    const records = await this.readRecords();
    return records.map(toPublicProfile);
  }

  async getVaultWithToken(id: string): Promise<{
    profile: RemoteVaultProfile;
    token?: string;
  } | null> {
    await this.writeQueue;
    const records = await this.readRecords();
    const found = records.find((r) => r.id === id);
    if (!found) return null;
    return {
      profile: toPublicProfile(found),
      token: this.decryptToken(found),
    };
  }

  async saveVault(input: SaveRemoteVaultInput): Promise<RemoteVaultProfile> {
    return this.runSerialized(async () => {
      const { origin, hostLabel } = normalizeRemoteServerUrl(input.serverUrl);
      const records = await this.readRecords();
      const existingIdx = input.id
        ? records.findIndex((r) => r.id === input.id)
        : records.findIndex((r) => r.serverUrl === origin);
      const existing = existingIdx >= 0 ? records[existingIdx] : undefined;

      const id = existing?.id ?? input.id?.trim() ?? `remote:${randomUUID()}`;
      const authMode = sanitizeAuthMode(input.authMode);
      const trimmedToken = input.token?.trim();

      let tokenCipher = existing?.tokenCipher;
      let tokenStorage: RemoteTokenStorageKind =
        existing?.tokenStorage ?? "none";

      if (authMode !== "token" || input.clearToken) {
        tokenCipher = undefined;
        tokenStorage = "none";
      } else if (trimmedToken) {
        const encrypted = this.encryptToken(trimmedToken);
        tokenCipher = encrypted.tokenCipher;
        tokenStorage = encrypted.tokenStorage;
      }

      const appearance = sanitizeVaultAppearance({
        ...(existing ?? {}),
        ...(input.appearance ?? {}),
      });

      const nextRecord: PersistedRemoteVaultRecord = {
        id,
        serverUrl: origin,
        name:
          input.name?.trim() ||
          existing?.name ||
          existing?.remoteVaultName ||
          hostLabel,
        authMode,
        ...(tokenCipher ? { tokenCipher } : {}),
        tokenStorage: tokenCipher ? tokenStorage : "none",
        lastOpenedAt: existing?.lastOpenedAt ?? Date.now(),
        ...(existing?.remoteVaultName
          ? { remoteVaultName: existing.remoteVaultName }
          : {}),
        ...appearance,
      };

      const nextRecords =
        existingIdx >= 0
          ? records.map((r, idx) => (idx === existingIdx ? nextRecord : r))
          : [...records, nextRecord];

      await this.writeRecords(nextRecords);
      return toPublicProfile(nextRecord);
    });
  }

  async removeVault(id: string): Promise<RemoteVaultProfile[]> {
    return this.runSerialized(async () => {
      const records = await this.readRecords();
      const next = records.filter((r) => r.id !== id);
      await this.writeRecords(next);
      return next.map(toPublicProfile);
    });
  }

  async touchLastOpened(
    id: string,
    remoteVaultName?: string,
  ): Promise<RemoteVaultProfile | null> {
    return this.runSerialized(async () => {
      const records = await this.readRecords();
      const idx = records.findIndex((r) => r.id === id);
      if (idx < 0) return null;
      const existing = records[idx]!;
      const updated: PersistedRemoteVaultRecord = {
        ...existing,
        lastOpenedAt: Date.now(),
        ...(remoteVaultName ? { remoteVaultName } : {}),
        name:
          existing.name === extractRemoteHostLabel(existing.serverUrl) &&
          remoteVaultName
            ? remoteVaultName
            : existing.name,
      };
      const next = records.map((r, i) => (i === idx ? updated : r));
      await this.writeRecords(next);
      return toPublicProfile(updated);
    });
  }
}

export interface ProbeRemoteServerOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export async function probeRemoteServer(
  input: {
    serverUrl: string;
    authMode: RemoteAuthMode;
    token?: string;
  },
  options: ProbeRemoteServerOptions = {},
): Promise<RemoteConnectionTestResult> {
  let normalized: NormalizedRemoteUrl;
  try {
    normalized = normalizeRemoteServerUrl(input.serverUrl);
  } catch (err) {
    return {
      ok: false,
      serverUrl: input.serverUrl,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const startedAt = Date.now();
  const headers: Record<string, string> = {};
  if (input.authMode === "token" && input.token?.trim()) {
    headers["Authorization"] = `Bearer ${input.token.trim()}`;
  }

  const fetchWithTimeout = async (path: string) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fetchFn(`${normalized.origin}${path}`, {
        method: "GET",
        headers,
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
  };

  try {
    const healthRes = await fetchWithTimeout("/api/health");
    if (!healthRes.ok) {
      return {
        ok: false,
        serverUrl: normalized.origin,
        statusCode: healthRes.status,
        error: `Health check failed (${healthRes.status} ${healthRes.statusText})`,
      };
    }
    const healthData = (await healthRes.json()) as {
      ok?: boolean;
      authMode?: string;
    };

    const capsRes = await fetchWithTimeout("/api/capabilities");
    if (!capsRes.ok) {
      let detail = `Authentication or capability check failed (${capsRes.status})`;
      try {
        const body = (await capsRes.json()) as { error?: string };
        if (body?.error) detail = body.error;
      } catch {
        // ignore
      }
      return {
        ok: false,
        serverUrl: normalized.origin,
        statusCode: capsRes.status,
        authMode: healthData.authMode,
        error: detail,
      };
    }
    const capabilities = (await capsRes.json()) as TransportCapabilities;

    let vaultName: string | undefined;
    try {
      const wsRes = await fetchWithTimeout("/api/workspace");
      if (wsRes.ok) {
        const wsData = (await wsRes.json()) as {
          workspace?: { name?: string };
        };
        vaultName = wsData.workspace?.name;
      }
    } catch {
      // Optional vault name probe
    }

    return {
      ok: true,
      serverUrl: normalized.origin,
      vaultName: vaultName || normalized.hostLabel,
      capabilities: {
        ...capabilities,
        mode: "desktop-remote",
      },
      authMode: healthData.authMode ?? input.authMode,
      latencyMs: Date.now() - startedAt,
    };
  } catch (err) {
    const message =
      err instanceof Error
        ? err.name === "AbortError"
          ? `Connection timed out after ${Math.round(timeoutMs / 1000)}s`
          : err.message
        : String(err);
    return {
      ok: false,
      serverUrl: normalized.origin,
      error: message,
    };
  }
}

export class RemoteVaultController {
  private readonly store: RemoteVaultStore;
  private readonly fetchImpl?: typeof fetch;
  private activeSession: ActiveRemoteOriginSession | null = null;
  private readonly onSessionChange?: (
    session: ActiveRemoteOriginSession | null,
  ) => void;

  constructor(options: {
    store: RemoteVaultStore;
    fetchImpl?: typeof fetch;
    onSessionChange?: (session: ActiveRemoteOriginSession | null) => void;
  }) {
    this.store = options.store;
    this.fetchImpl = options.fetchImpl;
    this.onSessionChange = options.onSessionChange;
  }

  getActiveSession(): ActiveRemoteOriginSession | null {
    return this.activeSession;
  }

  listVaults(): Promise<RemoteVaultProfile[]> {
    return this.store.listVaults();
  }

  saveVault(input: SaveRemoteVaultInput): Promise<RemoteVaultProfile> {
    return this.store.saveVault(input);
  }

  async removeVault(id: string): Promise<RemoteVaultProfile[]> {
    if (this.activeSession?.vaultId === id) {
      this.disconnectVault();
    }
    return this.store.removeVault(id);
  }

  async testConnection(
    input: TestRemoteConnectionInput,
  ): Promise<RemoteConnectionTestResult> {
    let token = input.token?.trim();
    if (!token && input.vaultId && input.authMode === "token") {
      try {
        const stored = await this.store.getVaultWithToken(input.vaultId);
        token = stored?.token;
      } catch (err) {
        return {
          ok: false,
          serverUrl: input.serverUrl,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }
    return probeRemoteServer(
      {
        serverUrl: input.serverUrl,
        authMode: input.authMode,
        token,
      },
      { fetchImpl: this.fetchImpl },
    );
  }

  async connectVault(id: string): Promise<RemoteConnectResult> {
    let loaded: { profile: RemoteVaultProfile; token?: string } | null;
    try {
      loaded = await this.store.getVaultWithToken(id);
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
    if (!loaded) {
      return { ok: false, error: "Remote vault not found" };
    }

    const probe = await probeRemoteServer(
      {
        serverUrl: loaded.profile.serverUrl,
        authMode: loaded.profile.authMode,
        token: loaded.token,
      },
      { fetchImpl: this.fetchImpl },
    );
    if (!probe.ok || !probe.capabilities) {
      return {
        ok: false,
        error: probe.error || "Failed to connect to remote server",
      };
    }

    this.activeSession = {
      vaultId: loaded.profile.id,
      origin: loaded.profile.serverUrl,
      authMode: loaded.profile.authMode,
      ...(loaded.profile.authMode === "token" && loaded.token
        ? { token: loaded.token }
        : {}),
    };
    this.onSessionChange?.(this.activeSession);

    const updated =
      (await this.store.touchLastOpened(loaded.profile.id, probe.vaultName)) ??
      loaded.profile;

    return {
      ok: true,
      vault: updated,
      serverUrl: updated.serverUrl,
      vaultName: probe.vaultName ?? updated.name,
      capabilities: probe.capabilities,
    };
  }

  disconnectVault(): void {
    if (!this.activeSession) return;
    this.activeSession = null;
    this.onSessionChange?.(null);
  }
}
