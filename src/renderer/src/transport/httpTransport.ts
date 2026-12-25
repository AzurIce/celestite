import {
  createWebCapabilities,
  type TransportCapabilities,
} from "../../../shared/capabilities";
import type {
  AppVersions,
  FileStatInfo,
  GitStatusSnapshot,
  ImportExternalResult,
  PickVaultIconResult,
  SlidesState,
  VaultRailSnapshot,
  VaultSearchOptions,
  VaultSearchResult,
  WorkspaceChangeEvent,
  WorkspaceEntry,
  WorkspaceInitResult,
  WorkspaceSessionState,
} from "../../../shared/ipc";
import type {
  LspNotificationEvent,
  LspServerStatus,
} from "../../../shared/lsp";
import type {
  OrcaBotChatSummary,
  OrcaBotResolution,
  OrcaNotistCardRecord,
  OrcaReadSessionResult,
  OrcaSaveAttachmentInput,
  OrcaSavedAttachment,
  OrcaSendOptions,
  OrcaSendResult,
  OrcaSessionRecord,
  OrcaStatusResult,
  OrcaTurnUpdateEvent,
} from "../../../shared/orca";
import type {
  RenderDocumentOptions,
  RenderDocumentResponse,
} from "../notist/types";
import { createHttpAssetUrlResolver } from "./assets";
import type {
  AuthStatusInfo,
  CelestiteTransport,
  DocumentOutlineResponse,
} from "./types";

export class HttpStatusError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "HttpStatusError";
    this.status = status;
  }
}

export function isAuthStatusError(err: unknown): boolean {
  return err instanceof HttpStatusError && err.status === 401;
}

export interface HttpTransportOptions {
  /** Base origin URL (e.g. "https://notes.example.ts.net"), or "" for same-origin */
  baseUrl?: string;
  /** Optional Bearer token for non-cookie clients */
  bearerToken?: string;
  /** Custom fetch implementation (for testing) */
  fetchImpl?: typeof fetch;
  /** Custom EventSource constructor (for testing) */
  EventSourceImpl?: typeof EventSource;
  /** Optional clientId override (defaults to random UUID) */
  clientId?: string;
}

const SESSION_STORAGE_PREFIX = "celestite.web.session.v1:";
const EMPTY_GIT: GitStatusSnapshot = {
  isRepo: false,
  statuses: {},
  ignoredDirs: [],
  untrackedDirs: [],
};

function generateClientId(): string {
  if (
    typeof crypto !== "undefined" &&
    typeof crypto.randomUUID === "function"
  ) {
    return crypto.randomUUID();
  }
  return `web-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function readLocalSessionState(rootPath: string): WorkspaceSessionState | null {
  if (typeof localStorage === "undefined") return null;
  try {
    const raw = localStorage.getItem(`${SESSION_STORAGE_PREFIX}${rootPath}`);
    if (!raw) return null;
    return JSON.parse(raw) as WorkspaceSessionState;
  } catch {
    return null;
  }
}

function writeLocalSessionState(
  rootPath: string,
  state: WorkspaceSessionState,
): void {
  if (typeof localStorage === "undefined" || !rootPath) return;
  try {
    localStorage.setItem(
      `${SESSION_STORAGE_PREFIX}${rootPath}`,
      JSON.stringify(state),
    );
  } catch {
    // Ignore storage quota errors
  }
}

export function createHttpTransport(
  options: HttpTransportOptions = {},
): CelestiteTransport {
  const prefix = (options.baseUrl ?? "").trim().replace(/\/+$/, "");
  const assets = createHttpAssetUrlResolver(prefix);
  const capabilities: TransportCapabilities = createWebCapabilities();
  const fetchFn: typeof fetch =
    options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
  const EventSourceCtor =
    options.EventSourceImpl ??
    (typeof EventSource !== "undefined" ? EventSource : undefined);
  const clientId = options.clientId ?? generateClientId();

  const workspaceChangeListeners = new Set<
    (event?: WorkspaceChangeEvent) => void
  >();
  const gitChangeListeners = new Set<() => void>();
  const lspStatusListeners = new Set<(status: LspServerStatus) => void>();
  const lspNotificationListeners = new Set<
    (event: LspNotificationEvent) => void
  >();
  const orcaTurnUpdateListeners = new Set<
    (event: OrcaTurnUpdateEvent) => void
  >();
  const orcaCardCreatedListeners = new Set<
    (card: OrcaNotistCardRecord) => void
  >();
  const authRequiredListeners = new Set<() => void>();
  const offlineCacheListeners = new Set<(fromCache: boolean) => void>();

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

  let eventSource: EventSource | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let reconnectAttempt = 0;
  let disposed = false;

  const hasAnyEventListener = () =>
    workspaceChangeListeners.size > 0 ||
    gitChangeListeners.size > 0 ||
    lspStatusListeners.size > 0 ||
    lspNotificationListeners.size > 0 ||
    orcaTurnUpdateListeners.size > 0 ||
    orcaCardCreatedListeners.size > 0;

  const closeEventSource = () => {
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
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

  const scheduleReconnect = () => {
    if (disposed || !hasAnyEventListener() || reconnectTimer !== null) return;
    const delayMs = Math.min(30_000, 1000 * Math.pow(2, reconnectAttempt));
    reconnectAttempt += 1;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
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
      scheduleReconnect();
      return;
    }
    eventSource = es;

    es.addEventListener("open", () => {
      reconnectAttempt = 0;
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

    es.addEventListener("git:changed", () => {
      for (const listener of gitChangeListeners) {
        listener();
      }
    });

    es.addEventListener("lsp:status", (evt: Event) => {
      const msg = evt as MessageEvent<string>;
      try {
        const status = JSON.parse(msg.data) as LspServerStatus;
        for (const listener of lspStatusListeners) {
          listener(status);
        }
      } catch {
        // ignore malformed event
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
      scheduleReconnect();
    });
  };

  const maybeCloseIdleEventSource = () => {
    if (!hasAnyEventListener()) {
      closeEventSource();
    }
  };

  const buildHeaders = (extra?: Record<string, string>): Headers => {
    const headers = new Headers(extra);
    if (options.bearerToken) {
      headers.set("Authorization", `Bearer ${options.bearerToken}`);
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
        const body = (await res.json()) as { error?: string };
        if (body?.error) detail = body.error;
      } catch {
        // ignore
      }
      throw new HttpStatusError(res.status, detail);
    }
    inspectResponseCacheHeader(res);
    if (res.status === 204) return undefined as T;
    return (await res.json()) as T;
  };

  const requestText = async (path: string): Promise<string> => {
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
    return res.text();
  };

  const rejectReadOnly = (op: string): Promise<never> =>
    Promise.reject(
      new Error(`Operation "${op}" is not supported in web read-only mode`),
    );

  const noopUnsub = () => () => {};

  const refreshCapabilities = async (): Promise<TransportCapabilities> => {
    const caps = await requestJson<TransportCapabilities>("/api/capabilities");
    Object.assign(capabilities, caps);
    return { ...capabilities };
  };

  return {
    capabilities,
    assets,
    refreshCapabilities,
    renderNotistDocument: async (
      relPath: string,
      renderOpts: RenderDocumentOptions = {},
    ): Promise<RenderDocumentResponse | null> => {
      try {
        return await requestJson<RenderDocumentResponse>("/api/notist/render", {
          method: "POST",
          body: JSON.stringify({
            relPath,
            ...(renderOpts.text !== undefined ? { text: renderOpts.text } : {}),
            assetBaseUrl: assets.notistAssetBaseUrl(),
            mathMode: renderOpts.mathMode ?? "raw",
            ...(renderOpts.sourceMap ? { sourceMap: true } : {}),
          }),
        });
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
        closeEventSource();
      },
    },
    dispose: () => {
      disposed = true;
      closeEventSource();
      workspaceChangeListeners.clear();
      gitChangeListeners.clear();
      lspStatusListeners.clear();
      lspNotificationListeners.clear();
      orcaTurnUpdateListeners.clear();
      orcaCardCreatedListeners.clear();
      authRequiredListeners.clear();
      offlineCacheListeners.clear();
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
        platform: res.platform ?? "web",
      };
    },
    getCapabilities: refreshCapabilities,

    onCloseRequested: noopUnsub,
    confirmCloseWindow: async () => {},

    getInitialWorkspace: async (): Promise<WorkspaceInitResult> => {
      await refreshCapabilities().catch(() => undefined);
      const result = await requestJson<WorkspaceInitResult>("/api/workspace");
      if (result.workspace) {
        const saved = readLocalSessionState(result.workspace.rootPath);
        if (saved) {
          result.workspace.sessionState = saved;
        }
      }
      return result;
    },
    pickWorkspaceFolder: async () => null,
    openWorkspace: async () => null,
    closeWorkspace: async () => {},
    removeRecentWorkspace: async (): Promise<VaultRailSnapshot> => ({
      recent: [],
      railItems: [],
    }),
    updateVaultAppearance: async (): Promise<VaultRailSnapshot> => ({
      recent: [],
      railItems: [],
    }),
    saveVaultRailItems: async (): Promise<VaultRailSnapshot> => ({
      recent: [],
      railItems: [],
    }),
    pickVaultIconImage: async (): Promise<PickVaultIconResult> => ({
      kind: "canceled",
    }),
    getGitStatus: async (): Promise<GitStatusSnapshot> => {
      if (!capabilities.git) return EMPTY_GIT;
      try {
        return await requestJson<GitStatusSnapshot>("/api/git/status");
      } catch {
        return EMPTY_GIT;
      }
    },
    saveWorkspaceSettings: () => rejectReadOnly("saveWorkspaceSettings"),
    saveWorkspaceState: async (rootPath, state) => {
      writeLocalSessionState(rootPath, state);
    },
    saveWorkspaceStateSync: (rootPath, state) => {
      writeLocalSessionState(rootPath, state);
    },
    onWorkspaceChanged: (listener) => {
      workspaceChangeListeners.add(listener);
      connectEventSource();
      return () => {
        workspaceChangeListeners.delete(listener);
        maybeCloseIdleEventSource();
      };
    },
    onGitChanged: (listener) => {
      gitChangeListeners.add(listener);
      connectEventSource();
      return () => {
        gitChangeListeners.delete(listener);
        maybeCloseIdleEventSource();
      };
    },
    setWatchedDirs: async (relDirs: string[]) => {
      await requestJson<void>("/api/watch/dirs", {
        method: "POST",
        body: JSON.stringify({ clientId, dirs: relDirs }),
      }).catch(() => undefined);
    },
    listDir: (relFolder: string) =>
      requestJson<WorkspaceEntry[]>(
        `/api/fs/list?path=${encodeURIComponent(relFolder)}`,
      ),
    listAllFiles: (scope?: string) => {
      const qs = scope ? `?scope=${encodeURIComponent(scope)}` : "";
      return requestJson<string[]>(`/api/fs/index${qs}`);
    },
    searchVault: (query: string, searchOpts?: VaultSearchOptions) => {
      const params = new URLSearchParams({ q: query });
      if (searchOpts?.scope) params.set("scope", searchOpts.scope);
      if (searchOpts?.caseSensitive) params.set("caseSensitive", "1");
      if (searchOpts?.maxResults !== undefined) {
        params.set("maxResults", String(searchOpts.maxResults));
      }
      if (searchOpts?.maxMatchesPerFile !== undefined) {
        params.set("maxMatchesPerFile", String(searchOpts.maxMatchesPerFile));
      }
      if (searchOpts?.includeHidden) params.set("includeHidden", "1");
      return requestJson<VaultSearchResult>(`/api/search?${params.toString()}`);
    },
    statFile: (relPath: string) =>
      requestJson<FileStatInfo>(
        `/api/fs/stat?path=${encodeURIComponent(relPath)}`,
      ),
    readFile: (relPath: string) =>
      requestText(`/api/fs/read?path=${encodeURIComponent(relPath)}`),

    savePastedImage: () => rejectReadOnly("savePastedImage"),
    getPathForFile: () => "",
    importExternalPaths: async (): Promise<ImportExternalResult> => ({
      imported: [],
      skipped: [],
    }),
    importExternalFiles: () => rejectReadOnly("importExternalFiles"),
    writeFile: () => rejectReadOnly("writeFile"),
    createFile: () => rejectReadOnly("createFile"),
    createFolder: () => rejectReadOnly("createFolder"),
    renameEntry: () => rejectReadOnly("renameEntry"),
    deleteEntry: () => rejectReadOnly("deleteEntry"),
    openExternal: async (relPath: string) => {
      if (typeof window !== "undefined") {
        window.open(assets.workspaceFileUrl(relPath), "_blank", "noopener");
      }
    },
    revealInFileManager: async () => {},

    startSlides: () => rejectReadOnly("startSlides"),
    stopSlides: async () => {},
    openSlides: async () => {},
    slidesUnavailable: async () =>
      "Slides preview is only available on desktop.",
    slideCursor: () => {},
    onSlideCursor: noopUnsub,
    onSlidesState: (listener) => {
      listener({ status: "idle" } satisfies SlidesState);
      return () => {};
    },

    lsp: {
      listStatus: () => requestJson<LspServerStatus[]>("/api/lsp/status"),
      ensureStarted: async (serverId: string) => {
        const list = await requestJson<LspServerStatus[]>("/api/lsp/status");
        const found = list.find((s) => s.serverId === serverId);
        if (found) return found;
        return {
          serverId,
          name: serverId,
          state: "unavailable",
          command: "",
          message: "Not available in web read-only mode",
        };
      },
      request: (serverId: string, method: string, params?: unknown) =>
        requestJson<unknown>("/api/lsp/request", {
          method: "POST",
          body: JSON.stringify({ serverId, method, params }),
        }),
      notify: async () => {},
      restart: async (serverId: string) => ({
        serverId,
        name: serverId,
        state: "unavailable",
        command: "",
        message: "Restart is not available in web read-only mode",
      }),
      stop: async () => {},
      getLogs: async () => [],
      clearLogs: async () => {},
      onNotification: (listener) => {
        lspNotificationListeners.add(listener);
        connectEventSource();
        return () => {
          lspNotificationListeners.delete(listener);
          maybeCloseIdleEventSource();
        };
      },
      onStatusChanged: (listener) => {
        lspStatusListeners.add(listener);
        connectEventSource();
        return () => {
          lspStatusListeners.delete(listener);
          maybeCloseIdleEventSource();
        };
      },
      onLog: noopUnsub,
    },

    terminal: {
      create: () => rejectReadOnly("terminal.create"),
      list: async () => [],
      write: () => {},
      resize: () => {},
      ack: () => {},
      kill: async () => {},
      killAll: async () => {},
      onData: noopUnsub,
      onExit: noopUnsub,
      onHostStatus: noopUnsub,
    },

    orca: {
      getStatus: async (): Promise<OrcaStatusResult> => {
        if (!capabilities.orca) {
          return {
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
      openApp: async () => ({
        ok: false,
        error: "Launching the desktop Orca app is not available in web mode.",
      }),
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
        toolName: "",
        command: "",
        message: "MCP bridge registration is only available on desktop.",
      }),
      unregisterMcpBridge: async () => ({
        ok: false,
        registered: false,
        toolName: "",
        command: "",
        message: "MCP bridge registration is only available on desktop.",
      }),
      onTurnUpdate: (listener) => {
        orcaTurnUpdateListeners.add(listener);
        connectEventSource();
        return () => {
          orcaTurnUpdateListeners.delete(listener);
          maybeCloseIdleEventSource();
        };
      },
      listCards: (vaultRoot?: string) => {
        const qs = vaultRoot
          ? `?vaultRoot=${encodeURIComponent(vaultRoot)}`
          : "";
        return requestJson<OrcaNotistCardRecord[]>(`/api/orca/cards${qs}`);
      },
      getCard: async (cardId: string) => {
        try {
          return await requestJson<OrcaNotistCardRecord>(
            `/api/orca/cards/${encodeURIComponent(cardId)}`,
          );
        } catch (err) {
          if (err instanceof HttpStatusError && err.status === 404) {
            return null;
          }
          throw err;
        }
      },
      onCardCreated: (listener) => {
        orcaCardCreatedListeners.add(listener);
        connectEventSource();
        return () => {
          orcaCardCreatedListeners.delete(listener);
          maybeCloseIdleEventSource();
        };
      },
      onMcpContextRequest: noopUnsub,
      sendMcpContextResponse: () => {},
      onMcpReadBufferRequest: noopUnsub,
      sendMcpReadBufferResponse: () => {},
      onMcpNavigate: noopUnsub,
    },
  };
}
