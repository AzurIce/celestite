import { EMPTY_GIT_STATUS } from "../../../shared/gitStatus";
import {
  createWebCapabilities,
  type TransportCapabilities,
  type TransportMode,
} from "../../../shared/capabilities";
import type {
  AppVersions,
  CelestiteApi,
  ExternalMemoryFileInput,
  FileStatInfo,
  GitStatusSnapshot,
  ImportExternalResult,
  ListAllFilesOptions,
  PickVaultIconResult,
  VaultRailSnapshot,
  VaultSearchOptions,
  VaultSearchResult,
  WorkspaceChangeEvent,
  WorkspaceEntry,
  WorkspaceInitResult,
  WorkspaceSessionState,
  WorkspaceSettings,
  WriteFileOptions,
} from "../../../shared/ipc";
import type {
  LspLogEntry,
  LspNotificationEvent,
  LspServerStatus,
} from "../../../shared/lsp";
import type {
  OrcaActiveChatPointer,
  OrcaAddPinnedChatInput,
  OrcaAllBotChatItem,
  OrcaBotChatSummary,
  OrcaBotResolution,
  OrcaBotWorkItem,
  OrcaNotistCardRecord,
  OrcaReadSessionResult,
  OrcaSaveAttachmentInput,
  OrcaSavedAttachment,
  OrcaSendOptions,
  OrcaSendResult,
  OrcaSessionRecord,
  OrcaStatusResult,
  OrcaTurnUpdateEvent,
  OrcaVaultPinsState,
} from "../../../shared/orca";
import type {
  RemoteFileConflictResponse,
  RemoteFileWriteResponse,
  RemotePasteImageResponse,
  RemoteWsEventMap,
  RemoteWsEventName,
} from "../../../shared/remoteProtocol";
import type {
  RemoteAuthMode,
  TransportConnectionState,
} from "../../../shared/remoteVault";
import type {
  TerminalCreateOptions,
  TerminalDataEvent,
  TerminalExitEvent,
  TerminalHostStatusEvent,
  TerminalSessionInfo,
} from "../../../shared/terminal";
import type {
  EvaluateDocumentOptions,
  EvaluateDocumentResponse,
} from "../notist/types";
import { createHttpAssetUrlResolver } from "./assets";
import type {
  AuthStatusInfo,
  CelestiteTransport,
  DocumentOutlineResponse,
} from "./types";
import { RemoteWsClient } from "./wsClient";

export class HttpStatusError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "HttpStatusError";
    this.status = status;
  }
}

export class RemoteFileConflictError extends HttpStatusError {
  readonly code = "conflict" as const;
  readonly currentMtimeMs: number;
  readonly currentSha256: string;
  readonly currentContent: string;

  constructor(payload: RemoteFileConflictResponse) {
    super(409, payload.error || "File has changed on the remote server");
    this.name = "RemoteFileConflictError";
    this.currentMtimeMs = payload.currentMtimeMs;
    this.currentSha256 = payload.currentSha256;
    this.currentContent = payload.currentContent;
  }
}

export function isAuthStatusError(err: unknown): boolean {
  return err instanceof HttpStatusError && err.status === 401;
}

export function isRemoteFileConflictError(
  err: unknown,
): err is RemoteFileConflictError {
  return err instanceof RemoteFileConflictError;
}

export interface HttpTransportOptions {
  /** Base origin URL (e.g. "https://notes.example.ts.net"), or "" for same-origin */
  baseUrl?: string;
  /** Optional Bearer token (also aliased as `bearerToken`) */
  token?: string;
  /** Optional Bearer token for non-cookie clients */
  bearerToken?: string;
  /** Optional authentication mode hint */
  authMode?: RemoteAuthMode;
  /** Transport mode ("web" for browser, "desktop-remote" for Electron connecting to remote) */
  mode?: Extract<TransportMode, "web" | "desktop-remote">;
  /** Optional Electron host API for desktop-remote window/dialog delegation */
  electronHostApi?: CelestiteApi;
  /** Optional stable remote vault ID used to scope session state in localStorage */
  remoteVaultId?: string;
  /** Initial capabilities snapshot (e.g. probed by Electron connectVault) */
  initialCapabilities?: Partial<TransportCapabilities>;
  /** Custom fetch implementation (for testing) */
  fetchImpl?: typeof fetch;
  /** Custom WebSocket constructor (for testing) */
  WebSocketImpl?: typeof WebSocket;
  /** Custom EventSource constructor (for testing SSE fallback) */
  EventSourceImpl?: typeof EventSource;
  /** Explicit location origin fallback (for non-DOM tests) */
  locationOrigin?: string;
  /** Optional reconnect base delay in ms (for testing) */
  reconnectBaseDelayMs?: number;
  /** Optional clientId override (defaults to random UUID) */
  clientId?: string;
}

interface FileOptimisticMeta {
  mtimeMs?: number;
  sha256?: string;
}

const SESSION_STORAGE_PREFIX = "celestite.web.session.v1:";

function generateClientId(): string {
  if (
    typeof crypto !== "undefined" &&
    typeof crypto.randomUUID === "function"
  ) {
    return crypto.randomUUID();
  }
  return `web-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function uint8ArrayToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function readLocalSessionState(
  storageKey: string,
): WorkspaceSessionState | null {
  if (typeof localStorage === "undefined") return null;
  try {
    const raw = localStorage.getItem(`${SESSION_STORAGE_PREFIX}${storageKey}`);
    if (!raw) return null;
    return JSON.parse(raw) as WorkspaceSessionState;
  } catch {
    return null;
  }
}

function writeLocalSessionState(
  storageKey: string,
  state: WorkspaceSessionState,
): void {
  if (typeof localStorage === "undefined" || !storageKey) return;
  try {
    localStorage.setItem(
      `${SESSION_STORAGE_PREFIX}${storageKey}`,
      JSON.stringify(state),
    );
  } catch {
    // Ignore storage quota errors
  }
}

function normalizeCapsForMode(
  raw: TransportCapabilities,
  mode: Extract<TransportMode, "web" | "desktop-remote">,
  hasElectronHost: boolean,
): TransportCapabilities {
  return {
    ...raw,
    mode,
    ...(mode === "desktop-remote" && hasElectronHost
      ? {
          nativeDialogs: true,
          windowCloseGuard: true,
        }
      : {}),
  };
}

export function createHttpWsTransport(
  options: HttpTransportOptions = {},
): CelestiteTransport {
  const mode: Extract<TransportMode, "web" | "desktop-remote"> =
    options.mode ?? "web";
  const electronHost = options.electronHostApi;
  const prefix = (options.baseUrl ?? "").trim().replace(/\/+$/, "");
  const effectiveToken = (options.token ?? options.bearerToken ?? "").trim();
  const assets = createHttpAssetUrlResolver(prefix, {
    localBundledAssets: mode === "desktop-remote" && Boolean(electronHost),
  });

  const capabilities: TransportCapabilities = normalizeCapsForMode(
    {
      ...createWebCapabilities(),
      ...(options.initialCapabilities ?? {}),
    },
    mode,
    Boolean(electronHost),
  );

  const fetchFn: typeof fetch =
    options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
  const EventSourceCtor =
    options.EventSourceImpl ??
    (typeof EventSource !== "undefined" ? EventSource : undefined);
  const clientId = options.clientId ?? generateClientId();
  const sessionScopePrefix = options.remoteVaultId
    ? `remote:${options.remoteVaultId}:`
    : prefix
      ? `origin:${prefix}:`
      : "";

  // Use bidirectional WebSocket by default unless a test explicitly supplies
  // only an EventSource stub without a WebSocket stub.
  const useWebSocket =
    !(options.EventSourceImpl && !options.WebSocketImpl) &&
    Boolean(options.WebSocketImpl ?? typeof WebSocket !== "undefined");

  const fileMetaCache = new Map<string, FileOptimisticMeta>();
  const pendingConflictMeta = new Map<string, FileOptimisticMeta>();

  const workspaceChangeListeners = new Set<
    (event?: WorkspaceChangeEvent) => void
  >();
  const gitChangeListeners = new Set<() => void>();
  const lspStatusListeners = new Set<(status: LspServerStatus) => void>();
  const lspNotificationListeners = new Set<
    (event: LspNotificationEvent) => void
  >();
  const lspLogListeners = new Set<(entry: LspLogEntry) => void>();
  const terminalDataListeners = new Set<(event: TerminalDataEvent) => void>();
  const terminalExitListeners = new Set<(event: TerminalExitEvent) => void>();
  const terminalHostStatusListeners = new Set<
    (status: TerminalHostStatusEvent) => void
  >();
  const orcaTurnUpdateListeners = new Set<
    (event: OrcaTurnUpdateEvent) => void
  >();
  const orcaCardCreatedListeners = new Set<
    (card: OrcaNotistCardRecord) => void
  >();
  const authRequiredListeners = new Set<() => void>();
  const offlineCacheListeners = new Set<(fromCache: boolean) => void>();
  const capabilitiesListeners = new Set<
    (caps: TransportCapabilities) => void
  >();
  const connectionStateListeners = new Set<
    (state: TransportConnectionState) => void
  >();
  const reconnectedListeners = new Set<() => void>();

  let lastWatchedDirs: string[] | null = null;
  let connectionState: TransportConnectionState = useWebSocket
    ? "connecting"
    : "connected";
  let disposed = false;

  const notifyCapabilitiesChanged = () => {
    const snapshot = { ...capabilities };
    for (const listener of capabilitiesListeners) {
      listener(snapshot);
    }
  };

  const applyCapabilities = (raw: TransportCapabilities) => {
    const normalized = normalizeCapsForMode(raw, mode, Boolean(electronHost));
    Object.assign(capabilities, normalized);
    notifyCapabilitiesChanged();
    return { ...capabilities };
  };

  const setConnectionState = (next: TransportConnectionState) => {
    if (connectionState === next) return;
    connectionState = next;
    for (const listener of connectionStateListeners) {
      listener(next);
    }
  };

  const notifyAuthRequired = () => {
    for (const listener of authRequiredListeners) {
      listener();
    }
  };

  const notifyOfflineCache = (fromCache: boolean) => {
    for (const listener of offlineCacheListeners) {
      listener(fromCache);
    }
  };

  const dispatchWsEvent = <E extends RemoteWsEventName>(
    event: E,
    payload: RemoteWsEventMap[E],
  ) => {
    switch (event) {
      case "workspace:changed":
        for (const listener of workspaceChangeListeners) {
          listener(payload as WorkspaceChangeEvent);
        }
        break;
      case "workspace:git-changed":
        for (const listener of gitChangeListeners) {
          listener();
        }
        break;
      case "lsp:status":
        for (const listener of lspStatusListeners) {
          listener(payload as LspServerStatus);
        }
        break;
      case "lsp:notification":
        for (const listener of lspNotificationListeners) {
          listener(payload as LspNotificationEvent);
        }
        break;
      case "lsp:log":
        for (const listener of lspLogListeners) {
          listener(payload as LspLogEntry);
        }
        break;
      case "orca:turn-update":
        for (const listener of orcaTurnUpdateListeners) {
          listener(payload as OrcaTurnUpdateEvent);
        }
        break;
      case "orca:card-created":
        for (const listener of orcaCardCreatedListeners) {
          listener(payload as OrcaNotistCardRecord);
        }
        break;
      case "terminal:data":
        for (const listener of terminalDataListeners) {
          listener(payload as TerminalDataEvent);
        }
        break;
      case "terminal:exit":
        for (const listener of terminalExitListeners) {
          listener(payload as TerminalExitEvent);
        }
        break;
      case "terminal:host-status":
        for (const listener of terminalHostStatusListeners) {
          listener(payload as TerminalHostStatusEvent);
        }
        break;
      case "ws:hello":
        break;
    }
  };

  const wsClient: RemoteWsClient | null = useWebSocket
    ? new RemoteWsClient({
        baseUrl: prefix,
        clientId,
        WebSocketImpl: options.WebSocketImpl,
        locationOrigin: options.locationOrigin,
        reconnectBaseDelayMs: options.reconnectBaseDelayMs,
        onConnectionStateChange: (state) => {
          setConnectionState(state);
        },
        onHello: (hello, isReconnect) => {
          if (hello.capabilities) {
            applyCapabilities(hello.capabilities);
          }
          if (lastWatchedDirs !== null) {
            void wsClient
              ?.request("watch.setDirs", { dirs: lastWatchedDirs })
              .catch(() => undefined);
          }
          if (isReconnect) {
            for (const listener of reconnectedListeners) {
              listener();
            }
          }
        },
        onEvent: dispatchWsEvent,
      })
    : null;

  // Legacy SSE fallback (used only when WebSocket is unavailable / disabled in SSE-specific tests)
  let eventSource: EventSource | null = null;
  let sseReconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let sseReconnectAttempt = 0;

  const hasAnyEventListener = () =>
    workspaceChangeListeners.size > 0 ||
    gitChangeListeners.size > 0 ||
    lspStatusListeners.size > 0 ||
    lspNotificationListeners.size > 0 ||
    lspLogListeners.size > 0 ||
    terminalDataListeners.size > 0 ||
    terminalExitListeners.size > 0 ||
    terminalHostStatusListeners.size > 0 ||
    orcaTurnUpdateListeners.size > 0 ||
    orcaCardCreatedListeners.size > 0;

  const closeEventSource = () => {
    if (sseReconnectTimer !== null) {
      clearTimeout(sseReconnectTimer);
      sseReconnectTimer = null;
    }
    if (eventSource) {
      try {
        eventSource.close();
      } catch {
        // ignore
      }
      eventSource = null;
    }
  };

  const scheduleSseReconnect = () => {
    if (disposed || !hasAnyEventListener() || sseReconnectTimer !== null) {
      return;
    }
    const delayMs = Math.min(30_000, 1000 * Math.pow(2, sseReconnectAttempt));
    sseReconnectAttempt += 1;
    sseReconnectTimer = setTimeout(() => {
      sseReconnectTimer = null;
      connectEventSource();
    }, delayMs);
  };

  const connectEventSource = () => {
    if (disposed || !EventSourceCtor || eventSource || !hasAnyEventListener()) {
      return;
    }
    const url = `${prefix}/api/events?clientId=${encodeURIComponent(clientId)}`;
    let es: EventSource;
    try {
      es = new EventSourceCtor(url, { withCredentials: true });
    } catch {
      scheduleSseReconnect();
      return;
    }
    eventSource = es;

    es.addEventListener("open", () => {
      sseReconnectAttempt = 0;
    });

    es.addEventListener("workspace:changed", (evt: Event) => {
      const msg = evt as MessageEvent<string>;
      let payload: WorkspaceChangeEvent | undefined;
      try {
        payload = msg.data
          ? (JSON.parse(msg.data) as WorkspaceChangeEvent)
          : undefined;
      } catch {
        payload = undefined;
      }
      for (const listener of workspaceChangeListeners) {
        listener(payload);
      }
    });

    const notifyGitChanged = () => {
      for (const listener of gitChangeListeners) {
        listener();
      }
    };
    es.addEventListener("git:changed", notifyGitChanged);
    es.addEventListener("workspace:git-changed", notifyGitChanged);

    es.addEventListener("lsp:status", (evt: Event) => {
      const msg = evt as MessageEvent<string>;
      try {
        const status = JSON.parse(msg.data) as LspServerStatus;
        for (const listener of lspStatusListeners) {
          listener(status);
        }
      } catch {
        // ignore
      }
    });

    es.addEventListener("lsp:notification", (evt: Event) => {
      const msg = evt as MessageEvent<string>;
      try {
        const payload = JSON.parse(msg.data) as LspNotificationEvent;
        for (const listener of lspNotificationListeners) {
          listener(payload);
        }
      } catch {
        // ignore
      }
    });

    es.addEventListener("orca:turn-update", (evt: Event) => {
      const msg = evt as MessageEvent<string>;
      try {
        const payload = JSON.parse(msg.data) as OrcaTurnUpdateEvent;
        for (const listener of orcaTurnUpdateListeners) {
          listener(payload);
        }
      } catch {
        // ignore
      }
    });

    es.addEventListener("orca:card-created", (evt: Event) => {
      const msg = evt as MessageEvent<string>;
      try {
        const payload = JSON.parse(msg.data) as OrcaNotistCardRecord;
        for (const listener of orcaCardCreatedListeners) {
          listener(payload);
        }
      } catch {
        // ignore
      }
    });

    es.addEventListener("error", () => {
      if (eventSource === es) {
        try {
          es.close();
        } catch {
          // ignore
        }
        eventSource = null;
      }
      scheduleSseReconnect();
    });
  };

  const ensureRealtimeChannel = () => {
    if (disposed) return;
    if (wsClient) {
      wsClient.connect();
      return;
    }
    connectEventSource();
  };

  const maybeCloseIdleRealtimeChannel = () => {
    if (!wsClient && !hasAnyEventListener()) {
      closeEventSource();
    }
  };

  const buildHeaders = (extra?: Record<string, string>): Headers => {
    const headers = new Headers(extra);
    if (effectiveToken) {
      headers.set("Authorization", `Bearer ${effectiveToken}`);
    }
    return headers;
  };

  const inspectResponseCacheHeader = (res: Response) => {
    const offlineHdr = res.headers?.get?.("X-Celestite-Offline-Cache");
    notifyOfflineCache(offlineHdr === "1");
  };

  const requestJson = async <T>(
    path: string,
    init: RequestInit = {},
  ): Promise<T> => {
    const headers = buildHeaders(
      init.body !== undefined
        ? { "Content-Type": "application/json" }
        : undefined,
    );
    if (init.headers) {
      new Headers(init.headers).forEach((v, k) => headers.set(k, v));
    }
    const res = await fetchFn(`${prefix}${path}`, {
      ...init,
      headers,
      credentials: "include",
    });
    if (!res.ok) {
      if (res.status === 401 && !path.startsWith("/api/auth/")) {
        notifyAuthRequired();
      }
      let detail = `${res.status} ${res.statusText}`;
      try {
        const body = (await res.json()) as {
          error?: string;
          code?: string;
          currentMtimeMs?: number;
          currentSha256?: string;
          currentContent?: string;
        };
        if (
          res.status === 409 &&
          body?.code === "conflict" &&
          typeof body.currentContent === "string"
        ) {
          throw new RemoteFileConflictError({
            code: "conflict",
            error: body.error || "File changed on server",
            currentMtimeMs: Number(body.currentMtimeMs ?? 0),
            currentSha256: String(body.currentSha256 ?? ""),
            currentContent: body.currentContent,
          });
        }
        if (body?.error) detail = body.error;
      } catch (err) {
        if (err instanceof RemoteFileConflictError) throw err;
      }
      throw new HttpStatusError(res.status, detail);
    }
    inspectResponseCacheHeader(res);
    if (res.status === 204) return undefined as T;
    return (await res.json()) as T;
  };

  const requestTextWithMeta = async (
    path: string,
  ): Promise<{ text: string; mtimeMs?: number; sha256?: string }> => {
    const res = await fetchFn(`${prefix}${path}`, {
      method: "GET",
      headers: buildHeaders(),
      credentials: "include",
    });
    if (!res.ok) {
      if (res.status === 401 && !path.startsWith("/api/auth/")) {
        notifyAuthRequired();
      }
      let detail = `${res.status} ${res.statusText}`;
      try {
        const body = (await res.json()) as { error?: string };
        if (body?.error) detail = body.error;
      } catch {
        // ignore
      }
      throw new HttpStatusError(res.status, detail);
    }
    inspectResponseCacheHeader(res);
    const sha256Hdr =
      res.headers?.get?.("X-Celestite-Sha256")?.trim() || undefined;
    const mtimeRaw = res.headers?.get?.("X-Celestite-Mtime-Ms")?.trim();
    const parsedMtime = mtimeRaw ? Number(mtimeRaw) : Number.NaN;
    const mtimeMs = Number.isFinite(parsedMtime) ? parsedMtime : undefined;
    const text = await res.text();
    return { text, mtimeMs, sha256: sha256Hdr };
  };

  const assertWritable = (op: string): void => {
    if (capabilities.readOnly || !capabilities.write) {
      throw new Error(`Operation "${op}" is not supported in read-only mode`);
    }
  };

  const noopUnsub = () => () => {};

  const refreshCapabilities = async (): Promise<TransportCapabilities> => {
    const caps = await requestJson<TransportCapabilities>("/api/capabilities");
    return applyCapabilities(caps);
  };

  const sessionKeyFor = (rootPath: string) =>
    `${sessionScopePrefix}${rootPath}`;

  return {
    capabilities,
    assets,
    get connectionState() {
      return connectionState;
    },
    refreshCapabilities,
    onCapabilitiesChanged: (listener) => {
      capabilitiesListeners.add(listener);
      return () => {
        capabilitiesListeners.delete(listener);
      };
    },
    onConnectionStateChanged: (listener) => {
      connectionStateListeners.add(listener);
      listener(connectionState);
      return () => {
        connectionStateListeners.delete(listener);
      };
    },
    onReconnected: (listener) => {
      reconnectedListeners.add(listener);
      return () => {
        reconnectedListeners.delete(listener);
      };
    },
    acceptConflictBaseline: (relPath: string) => {
      const pending = pendingConflictMeta.get(relPath);
      if (pending) {
        fileMetaCache.set(relPath, pending);
        pendingConflictMeta.delete(relPath);
      }
    },
    getCachedFileMeta: (relPath: string) => {
      const cached = fileMetaCache.get(relPath);
      return cached ? { ...cached } : undefined;
    },
    evaluateNotistDocument: async (
      relPath: string,
      evalOpts: EvaluateDocumentOptions = {},
    ): Promise<EvaluateDocumentResponse | null> => {
      try {
        return await requestJson<EvaluateDocumentResponse>(
          "/api/notist/evaluate",
          {
            method: "POST",
            body: JSON.stringify({
              relPath,
              ...(evalOpts.text !== undefined ? { text: evalOpts.text } : {}),
            }),
          },
        );
      } catch (err) {
        if (isAuthStatusError(err)) throw err;
        return null;
      }
    },
    getOutline: (relPath: string) =>
      requestJson<DocumentOutlineResponse>(
        `/api/outline?path=${encodeURIComponent(relPath)}`,
      ),
    onAuthRequired: (listener) => {
      authRequiredListeners.add(listener);
      return () => {
        authRequiredListeners.delete(listener);
      };
    },
    onOfflineCacheChange: (listener) => {
      offlineCacheListeners.add(listener);
      return () => {
        offlineCacheListeners.delete(listener);
      };
    },
    auth: {
      getStatus: () => requestJson<AuthStatusInfo>("/api/auth/status"),
      loginWithToken: async (token: string) => {
        const res = await fetchFn(`${prefix}/api/auth/login`, {
          method: "POST",
          headers: buildHeaders({ "Content-Type": "application/json" }),
          credentials: "include",
          body: JSON.stringify({ token: token.trim() }),
        });
        if (res.ok) {
          return { ok: true };
        }
        let error = "Invalid access token";
        try {
          const body = (await res.json()) as { error?: string };
          if (body?.error) error = body.error;
        } catch {
          // ignore
        }
        return { ok: false, error };
      },
      logout: async () => {
        await fetchFn(`${prefix}/api/auth/logout`, {
          method: "POST",
          headers: buildHeaders(),
          credentials: "include",
        }).catch(() => undefined);
        wsClient?.disconnect();
        closeEventSource();
      },
    },
    dispose: () => {
      disposed = true;
      wsClient?.dispose();
      closeEventSource();
      fileMetaCache.clear();
      pendingConflictMeta.clear();
      workspaceChangeListeners.clear();
      gitChangeListeners.clear();
      lspStatusListeners.clear();
      lspNotificationListeners.clear();
      lspLogListeners.clear();
      terminalDataListeners.clear();
      terminalExitListeners.clear();
      terminalHostStatusListeners.clear();
      orcaTurnUpdateListeners.clear();
      orcaCardCreatedListeners.clear();
      authRequiredListeners.clear();
      offlineCacheListeners.clear();
      capabilitiesListeners.clear();
      connectionStateListeners.clear();
      reconnectedListeners.clear();
    },

    ping: async (message: string) => {
      const res = await requestJson<{ ok: boolean }>("/api/health");
      return res.ok ? `pong: ${message}` : "";
    },
    getVersions: async (): Promise<AppVersions> => {
      const res = await requestJson<{ node?: string; platform?: string }>(
        "/api/health",
      );
      return {
        electron: "",
        chrome: "",
        node: res.node ?? "",
        platform: res.platform ?? mode,
      };
    },
    getCapabilities: refreshCapabilities,

    onCloseRequested: electronHost
      ? (listener) => electronHost.onCloseRequested(listener)
      : noopUnsub,
    confirmCloseWindow: electronHost
      ? () => electronHost.confirmCloseWindow()
      : async () => {},

    getInitialWorkspace: async (): Promise<WorkspaceInitResult> => {
      await refreshCapabilities().catch(() => undefined);
      const result = await requestJson<WorkspaceInitResult>("/api/workspace");
      if (result.workspace) {
        const saved = readLocalSessionState(
          sessionKeyFor(result.workspace.rootPath),
        );
        if (saved) {
          result.workspace.sessionState = saved;
        }
      }
      if (wsClient) {
        wsClient.connect();
      }
      return result;
    },
    pickWorkspaceFolder: async () => null,
    openWorkspace: async () => null,
    closeWorkspace: async () => {},
    removeRecentWorkspace: electronHost
      ? (dirPath) => electronHost.removeRecentWorkspace(dirPath)
      : async (): Promise<VaultRailSnapshot> => ({
          recent: [],
          railItems: [],
        }),
    updateVaultAppearance: electronHost
      ? (dirPath, appearance) =>
          electronHost.updateVaultAppearance(dirPath, appearance)
      : async (): Promise<VaultRailSnapshot> => ({
          recent: [],
          railItems: [],
        }),
    saveVaultRailItems: electronHost
      ? (railItems) => electronHost.saveVaultRailItems(railItems)
      : async (): Promise<VaultRailSnapshot> => ({
          recent: [],
          railItems: [],
        }),
    pickVaultIconImage: electronHost
      ? () => electronHost.pickVaultIconImage()
      : async (): Promise<PickVaultIconResult> => ({
          kind: "canceled",
        }),
    getGitStatus: async (): Promise<GitStatusSnapshot> => {
      if (!capabilities.git) return EMPTY_GIT_STATUS;
      try {
        return await requestJson<GitStatusSnapshot>("/api/git/status");
      } catch {
        return EMPTY_GIT_STATUS;
      }
    },
    saveWorkspaceSettings: async (settings: WorkspaceSettings) => {
      assertWritable("saveWorkspaceSettings");
      await requestJson<{ ok: boolean }>("/api/workspace/settings", {
        method: "POST",
        body: JSON.stringify({ settings }),
      });
    },
    saveWorkspaceState: async (rootPath, state) => {
      writeLocalSessionState(sessionKeyFor(rootPath), state);
    },
    saveWorkspaceStateSync: (rootPath, state) => {
      writeLocalSessionState(sessionKeyFor(rootPath), state);
    },
    onWorkspaceChanged: (listener) => {
      workspaceChangeListeners.add(listener);
      ensureRealtimeChannel();
      return () => {
        workspaceChangeListeners.delete(listener);
        maybeCloseIdleRealtimeChannel();
      };
    },
    onGitChanged: (listener) => {
      gitChangeListeners.add(listener);
      ensureRealtimeChannel();
      return () => {
        gitChangeListeners.delete(listener);
        maybeCloseIdleRealtimeChannel();
      };
    },
    setWatchedDirs: async (relDirs: string[]) => {
      lastWatchedDirs = [...relDirs];
      if (wsClient && wsClient.isConnected) {
        try {
          await wsClient.request("watch.setDirs", { dirs: relDirs });
          return;
        } catch {
          // Fall back to HTTP POST below
        }
      }
      await requestJson<void>("/api/watch/dirs", {
        method: "POST",
        body: JSON.stringify({ clientId, dirs: relDirs }),
      }).catch(() => undefined);
    },
    listDir: (relFolder: string) =>
      requestJson<WorkspaceEntry[]>(
        `/api/fs/list?path=${encodeURIComponent(relFolder)}`,
      ),
    listAllFiles: (
      scopeOrOptions?: string | ListAllFilesOptions,
      signal?: AbortSignal,
    ) => {
      const opts: ListAllFilesOptions =
        typeof scopeOrOptions === "string"
          ? { scope: scopeOrOptions }
          : (scopeOrOptions ?? {});
      const params = new URLSearchParams();
      if (opts.scope) params.set("scope", opts.scope);
      if (opts.includeHidden) params.set("includeHidden", "1");
      if (opts.respectGitignore === false) params.set("respectGitignore", "0");
      const qs = params.toString();
      return requestJson<string[]>(`/api/fs/index${qs ? `?${qs}` : ""}`, {
        ...(signal ? { signal } : {}),
      });
    },
    searchVault: (
      query: string,
      searchOpts?: VaultSearchOptions,
      signal?: AbortSignal,
    ) => {
      const params = new URLSearchParams({ q: query });
      if (searchOpts?.scope) params.set("scope", searchOpts.scope);
      if (searchOpts?.caseSensitive) params.set("caseSensitive", "1");
      if (searchOpts?.wholeWord) params.set("wholeWord", "1");
      if (searchOpts?.regex) params.set("regex", "1");
      if (searchOpts?.maxResults !== undefined) {
        params.set("maxResults", String(searchOpts.maxResults));
      }
      if (searchOpts?.maxMatchesPerFile !== undefined) {
        params.set("maxMatchesPerFile", String(searchOpts.maxMatchesPerFile));
      }
      if (searchOpts?.includeHidden) params.set("includeHidden", "1");
      if (searchOpts?.respectGitignore === false) {
        params.set("respectGitignore", "0");
      }
      if (searchOpts?.includeGlobs) {
        for (const glob of searchOpts.includeGlobs) {
          const clean = glob.trim();
          if (clean) params.append("include", clean);
        }
      }
      if (searchOpts?.excludeGlobs) {
        for (const glob of searchOpts.excludeGlobs) {
          const clean = glob.trim();
          if (clean) params.append("exclude", clean);
        }
      }
      if (searchOpts?.queryId) params.set("queryId", searchOpts.queryId);
      return requestJson<VaultSearchResult>(
        `/api/search?${params.toString()}`,
        {
          ...(signal ? { signal } : {}),
        },
      );
    },
    statFile: (relPath: string) =>
      requestJson<FileStatInfo>(
        `/api/fs/stat?path=${encodeURIComponent(relPath)}`,
      ),
    readFile: async (relPath: string) => {
      const { text, mtimeMs, sha256 } = await requestTextWithMeta(
        `/api/fs/read?path=${encodeURIComponent(relPath)}`,
      );
      if (mtimeMs !== undefined || sha256 !== undefined) {
        fileMetaCache.set(relPath, { mtimeMs, sha256 });
        pendingConflictMeta.delete(relPath);
      }
      return text;
    },

    savePastedImage: async (
      _rootPath: string,
      folder: string,
      mime: string,
      bytes: Uint8Array,
    ): Promise<string> => {
      assertWritable("savePastedImage");
      const headers = buildHeaders({
        "Content-Type": mime || "application/octet-stream",
      });
      if (folder) {
        headers.set("X-Folder", encodeURIComponent(folder));
      }
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      const res = await fetchFn(`${prefix}/api/fs/paste-image`, {
        method: "POST",
        headers,
        credentials: "include",
        body: new Blob([copy], { type: mime || "application/octet-stream" }),
      });
      if (!res.ok) {
        if (res.status === 401) notifyAuthRequired();
        let detail = `${res.status} ${res.statusText}`;
        try {
          const body = (await res.json()) as { error?: string };
          if (body?.error) detail = body.error;
        } catch {
          // ignore
        }
        throw new HttpStatusError(res.status, detail);
      }
      const data = (await res.json()) as RemotePasteImageResponse;
      return data.path;
    },
    getPathForFile: () => "",
    importExternalPaths: async (): Promise<ImportExternalResult> => ({
      imported: [],
      skipped: [],
    }),
    importExternalFiles: async (
      _rootPath: string,
      targetFolder: string,
      files: ExternalMemoryFileInput[],
    ): Promise<ImportExternalResult> => {
      assertWritable("importExternalFiles");
      return requestJson<ImportExternalResult>("/api/fs/import-files", {
        method: "POST",
        body: JSON.stringify({
          targetFolder,
          files: files.map((file) => ({
            name: file.name,
            base64: uint8ArrayToBase64(file.bytes),
          })),
        }),
      });
    },
    writeFile: async (
      relPath: string,
      content: string,
      writeOpts?: WriteFileOptions,
    ) => {
      assertWritable("writeFile");
      const cached = fileMetaCache.get(relPath);
      const expectedMtimeMs = writeOpts?.expectedMtimeMs ?? cached?.mtimeMs;
      const expectedSha256 = writeOpts?.expectedSha256 ?? cached?.sha256;
      try {
        const res = await requestJson<RemoteFileWriteResponse>(
          "/api/fs/write",
          {
            method: "POST",
            body: JSON.stringify({
              path: relPath,
              content,
              ...(expectedMtimeMs !== undefined ? { expectedMtimeMs } : {}),
              ...(expectedSha256 ? { expectedSha256 } : {}),
            }),
          },
        );
        if (res && typeof res === "object") {
          fileMetaCache.set(relPath, {
            mtimeMs: res.mtimeMs,
            sha256: res.sha256,
          });
          pendingConflictMeta.delete(relPath);
        }
      } catch (err) {
        if (err instanceof RemoteFileConflictError) {
          pendingConflictMeta.set(relPath, {
            mtimeMs: err.currentMtimeMs,
            sha256: err.currentSha256,
          });
        }
        throw err;
      }
    },
    createFile: async (relPath: string) => {
      assertWritable("createFile");
      await requestJson<{ ok: boolean }>("/api/fs/create-file", {
        method: "POST",
        body: JSON.stringify({ path: relPath }),
      });
      fileMetaCache.delete(relPath);
      pendingConflictMeta.delete(relPath);
    },
    createFolder: async (relPath: string) => {
      assertWritable("createFolder");
      await requestJson<{ ok: boolean }>("/api/fs/create-folder", {
        method: "POST",
        body: JSON.stringify({ path: relPath }),
      });
    },
    renameEntry: async (oldRelPath: string, newRelPath: string) => {
      assertWritable("renameEntry");
      await requestJson<{ ok: boolean }>("/api/fs/rename", {
        method: "POST",
        body: JSON.stringify({ oldPath: oldRelPath, newPath: newRelPath }),
      });
      const existing = fileMetaCache.get(oldRelPath);
      if (existing) {
        fileMetaCache.delete(oldRelPath);
        fileMetaCache.set(newRelPath, existing);
      }
      pendingConflictMeta.delete(oldRelPath);
    },
    deleteEntry: async (relPath: string) => {
      assertWritable("deleteEntry");
      await requestJson<{ ok: boolean }>("/api/fs/delete", {
        method: "POST",
        body: JSON.stringify({ path: relPath }),
      });
      fileMetaCache.delete(relPath);
      pendingConflictMeta.delete(relPath);
    },
    openExternal: async (relPath: string) => {
      if (typeof window !== "undefined") {
        window.open(assets.workspaceFileUrl(relPath), "_blank", "noopener");
      }
    },
    revealInFileManager: async () => {},

    lsp: {
      listStatus: async () => {
        if (wsClient) {
          try {
            return await wsClient.request("lsp.listStatus");
          } catch {
            // Fall back to HTTP GET
          }
        }
        return requestJson<LspServerStatus[]>("/api/lsp/status");
      },
      ensureStarted: async (serverId: string) => {
        if (wsClient) {
          return wsClient.request("lsp.ensureStarted", { serverId });
        }
        const list = await requestJson<LspServerStatus[]>("/api/lsp/status");
        const found = list.find((s) => s.serverId === serverId);
        if (found) return found;
        return {
          serverId,
          name: serverId,
          state: "unavailable",
          command: "",
          message: "Not available in read-only mode",
        };
      },
      request: async (serverId: string, method: string, params?: unknown) => {
        if (wsClient) {
          return wsClient.request("lsp.request", { serverId, method, params });
        }
        return requestJson<unknown>("/api/lsp/request", {
          method: "POST",
          body: JSON.stringify({ serverId, method, params }),
        });
      },
      notify: async (serverId: string, method: string, params?: unknown) => {
        if (capabilities.readOnly || !wsClient) return;
        await wsClient.request("lsp.notify", { serverId, method, params });
      },
      restart: async (serverId: string) => {
        if (capabilities.readOnly || !wsClient) {
          return {
            serverId,
            name: serverId,
            state: "unavailable",
            command: "",
            message: "Restart is not available in read-only mode",
          };
        }
        return wsClient.request("lsp.restart", { serverId });
      },
      stop: async (serverId: string) => {
        if (capabilities.readOnly || !wsClient) return;
        await wsClient.request("lsp.stop", { serverId });
      },
      getLogs: async (serverId?: string) => {
        if (!wsClient) return [];
        return wsClient.request(
          "lsp.getLogs",
          serverId ? { serverId } : undefined,
        );
      },
      clearLogs: async (serverId?: string) => {
        if (capabilities.readOnly || !wsClient) return;
        await wsClient.request(
          "lsp.clearLogs",
          serverId ? { serverId } : undefined,
        );
      },
      onNotification: (listener) => {
        lspNotificationListeners.add(listener);
        ensureRealtimeChannel();
        return () => {
          lspNotificationListeners.delete(listener);
          maybeCloseIdleRealtimeChannel();
        };
      },
      onStatusChanged: (listener) => {
        lspStatusListeners.add(listener);
        ensureRealtimeChannel();
        return () => {
          lspStatusListeners.delete(listener);
          maybeCloseIdleRealtimeChannel();
        };
      },
      onLog: (listener) => {
        lspLogListeners.add(listener);
        ensureRealtimeChannel();
        return () => {
          lspLogListeners.delete(listener);
          maybeCloseIdleRealtimeChannel();
        };
      },
    },

    terminal: {
      create: async (opts?: TerminalCreateOptions) => {
        if (!capabilities.terminal || !wsClient) {
          throw new Error("Terminal is disabled on this remote server");
        }
        return wsClient.request("terminal.create", opts);
      },
      list: async (): Promise<TerminalSessionInfo[]> => {
        if (!capabilities.terminal || !wsClient) return [];
        return wsClient.request("terminal.list");
      },
      write: (sessionId: string, data: string) => {
        if (!capabilities.terminal || !wsClient) return;
        void wsClient
          .request("terminal.write", { sessionId, data })
          .catch(() => undefined);
      },
      resize: (sessionId: string, cols: number, rows: number) => {
        if (!capabilities.terminal || !wsClient) return;
        void wsClient
          .request("terminal.resize", { sessionId, cols, rows })
          .catch(() => undefined);
      },
      ack: (sessionId: string, bytes: number) => {
        if (!capabilities.terminal || !wsClient) return;
        void wsClient
          .request("terminal.ack", { sessionId, bytes })
          .catch(() => undefined);
      },
      kill: async (sessionId: string) => {
        if (!capabilities.terminal || !wsClient) return;
        await wsClient.request("terminal.kill", { sessionId });
      },
      killAll: async () => {
        if (!capabilities.terminal || !wsClient) return;
        await wsClient.request("terminal.killAll");
      },
      onData: (listener) => {
        terminalDataListeners.add(listener);
        if (capabilities.terminal) ensureRealtimeChannel();
        return () => {
          terminalDataListeners.delete(listener);
          maybeCloseIdleRealtimeChannel();
        };
      },
      onExit: (listener) => {
        terminalExitListeners.add(listener);
        if (capabilities.terminal) ensureRealtimeChannel();
        return () => {
          terminalExitListeners.delete(listener);
          maybeCloseIdleRealtimeChannel();
        };
      },
      onHostStatus: (listener) => {
        terminalHostStatusListeners.add(listener);
        if (capabilities.terminal) ensureRealtimeChannel();
        return () => {
          terminalHostStatusListeners.delete(listener);
          maybeCloseIdleRealtimeChannel();
        };
      },
    },

    orca: {
      getStatus: async (): Promise<OrcaStatusResult> => {
        if (!capabilities.orca) {
          return {
            state: "error",
            available: false,
            running: false,
            cliCommand: null,
            bots: [],
            defaultBot: "Life",
            error: "Orca integration is disabled on this server.",
          };
        }
        return requestJson<OrcaStatusResult>("/api/orca/status");
      },
      resolveBot: (botName: string) =>
        requestJson<OrcaBotResolution>(
          `/api/orca/bot?name=${encodeURIComponent(botName)}`,
        ),
      listSessions: (botName: string, vaultRoot: string) => {
        const params = new URLSearchParams({ bot: botName });
        if (vaultRoot) params.set("vaultRoot", vaultRoot);
        return requestJson<OrcaSessionRecord[]>(
          `/api/orca/sessions?${params.toString()}`,
        );
      },
      listBotChats: (botName: string) =>
        requestJson<OrcaBotChatSummary[]>(
          `/api/orca/bot-chats?bot=${encodeURIComponent(botName)}`,
        ),
      listAllBotChats: () =>
        requestJson<OrcaAllBotChatItem[]>("/api/orca/all-bot-chats"),
      listPinnedChats: (vaultRoot: string) => {
        const qs = vaultRoot
          ? `?vaultRoot=${encodeURIComponent(vaultRoot)}`
          : "";
        return requestJson<OrcaVaultPinsState>(`/api/orca/pinned-chats${qs}`);
      },
      addPinnedChat: (vaultRoot: string, input: OrcaAddPinnedChatInput) =>
        requestJson<OrcaVaultPinsState>("/api/orca/pinned-chats", {
          method: "POST",
          body: JSON.stringify({
            vaultRoot,
            botName: input.botName,
            sessionId: input.sessionId,
            ...(input.title ? { title: input.title } : {}),
            ...(input.activate !== undefined
              ? { activate: input.activate }
              : {}),
          }),
        }),
      removePinnedChat: (
        vaultRoot: string,
        botName: string,
        sessionId: string,
      ) => {
        const params = new URLSearchParams({
          bot: botName,
          sessionId,
        });
        if (vaultRoot) params.set("vaultRoot", vaultRoot);
        return requestJson<OrcaVaultPinsState>(
          `/api/orca/pinned-chats?${params.toString()}`,
          { method: "DELETE" },
        );
      },
      setActivePinnedChat: (
        vaultRoot: string,
        activeChat: OrcaActiveChatPointer | null,
      ) =>
        requestJson<OrcaVaultPinsState>("/api/orca/pinned-chats/active", {
          method: "POST",
          body: JSON.stringify({ vaultRoot, activeChat }),
        }),
      listBotWork: (botName: string) =>
        requestJson<OrcaBotWorkItem[]>(
          `/api/orca/work?bot=${encodeURIComponent(botName)}`,
        ),
      getLastSelectedSession: async (botName: string, vaultRoot: string) => {
        const params = new URLSearchParams({ bot: botName });
        if (vaultRoot) params.set("vaultRoot", vaultRoot);
        const res = await requestJson<{ sessionId: string | null }>(
          `/api/orca/last-session?${params.toString()}`,
        );
        return res.sessionId ?? null;
      },
      setLastSelectedSession: async (
        botName: string,
        vaultRoot: string,
        sessionId: string | null,
      ) => {
        await requestJson<{ ok: boolean }>("/api/orca/last-session", {
          method: "POST",
          body: JSON.stringify({ botName, vaultRoot, sessionId }),
        });
      },
      createSession: (botName: string, vaultRoot: string, title?: string) =>
        requestJson<OrcaSessionRecord>("/api/orca/sessions", {
          method: "POST",
          body: JSON.stringify({
            botName,
            vaultRoot,
            ...(title ? { title } : {}),
          }),
        }),
      deleteLocalSession: async (sessionId: string) => {
        await requestJson<{ ok: boolean }>(
          `/api/orca/sessions/${encodeURIComponent(sessionId)}`,
          { method: "DELETE" },
        );
      },
      readSession: (sessionId: string, limit?: number) => {
        const qs =
          limit !== undefined ? `?limit=${encodeURIComponent(limit)}` : "";
        return requestJson<OrcaReadSessionResult>(
          `/api/orca/sessions/${encodeURIComponent(sessionId)}/messages${qs}`,
        );
      },
      sendMessage: (
        sessionId: string,
        text: string,
        sendOpts?: OrcaSendOptions,
      ) =>
        requestJson<OrcaSendResult>(
          `/api/orca/sessions/${encodeURIComponent(sessionId)}/messages`,
          {
            method: "POST",
            body: JSON.stringify({
              text,
              ...(sendOpts?.now !== undefined ? { now: sendOpts.now } : {}),
              ...(sendOpts?.botName ? { botName: sendOpts.botName } : {}),
              ...(sendOpts?.ensureOpen !== undefined
                ? { ensureOpen: sendOpts.ensureOpen }
                : {}),
            }),
          },
        ),
      ensureChatOpen: async (botName: string, sessionId: string) => {
        await requestJson<{ ok: boolean }>(
          `/api/orca/sessions/${encodeURIComponent(sessionId)}/ensure-open`,
          {
            method: "POST",
            body: JSON.stringify({ botName }),
          },
        );
      },
      openInOrca: async () => {},
      saveAttachment: async (
        input: OrcaSaveAttachmentInput,
      ): Promise<OrcaSavedAttachment> => {
        const headers = buildHeaders({
          "Content-Type": input.mime || "application/octet-stream",
        });
        if (input.name) {
          headers.set("X-Filename", encodeURIComponent(input.name));
        }
        const rawBytes = input.bytes;
        const copy = new Uint8Array(rawBytes.byteLength);
        copy.set(rawBytes);
        const res = await fetchFn(`${prefix}/api/orca/attachments`, {
          method: "POST",
          headers,
          credentials: "include",
          body: new Blob([copy], {
            type: input.mime || "application/octet-stream",
          }),
        });
        if (!res.ok) {
          if (res.status === 401) {
            notifyAuthRequired();
          }
          let detail = `${res.status} ${res.statusText}`;
          try {
            const body = (await res.json()) as { error?: string };
            if (body?.error) detail = body.error;
          } catch {
            // ignore
          }
          throw new HttpStatusError(res.status, detail);
        }
        return (await res.json()) as OrcaSavedAttachment;
      },
      pickImageAttachments: async () => [],
      registerMcpBridge: async () => ({
        ok: false,
        registered: false,
        toolName: "celestite",
        command: "",
        message: "MCP bridge registration is only available on desktop.",
      }),
      unregisterMcpBridge: async () => ({
        ok: false,
        registered: false,
        toolName: "celestite",
        command: "",
        message: "MCP bridge registration is only available on desktop.",
      }),
      onTurnUpdate: (listener) => {
        orcaTurnUpdateListeners.add(listener);
        ensureRealtimeChannel();
        return () => {
          orcaTurnUpdateListeners.delete(listener);
          maybeCloseIdleRealtimeChannel();
        };
      },
      listCards: async (vaultRoot?: string) => {
        if (!capabilities.orca) return [];
        const qs = vaultRoot
          ? `?vaultRoot=${encodeURIComponent(vaultRoot)}`
          : "";
        return requestJson<OrcaNotistCardRecord[]>(`/api/orca/cards${qs}`);
      },
      getCard: async (cardId: string) => {
        if (!capabilities.orca) return null;
        try {
          return await requestJson<OrcaNotistCardRecord>(
            `/api/orca/cards/${encodeURIComponent(cardId)}`,
          );
        } catch (err) {
          if (err instanceof HttpStatusError && err.status === 404) return null;
          throw err;
        }
      },
      onCardCreated: (listener) => {
        orcaCardCreatedListeners.add(listener);
        ensureRealtimeChannel();
        return () => {
          orcaCardCreatedListeners.delete(listener);
          maybeCloseIdleRealtimeChannel();
        };
      },
      onMcpContextRequest: noopUnsub,
      sendMcpContextResponse: () => {},
      onMcpReadBufferRequest: noopUnsub,
      sendMcpReadBufferResponse: () => {},
      onMcpNavigate: noopUnsub,
    },

    ...(electronHost?.remote ? { remote: electronHost.remote } : {}),
  };
}

/** Backwards-compatible alias for `createHttpWsTransport`. */
export const createHttpTransport = createHttpWsTransport;
