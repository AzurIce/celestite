import { createSignal } from "solid-js";
import {
  DESKTOP_LOCAL_CAPABILITIES,
  type TransportCapabilities,
} from "../../../shared/capabilities";
import type { CelestiteApi } from "../../../shared/ipc";
import type {
  ActiveRemoteSessionInfo,
  TransportConnectionState,
} from "../../../shared/remoteVault";
import { createElectronAssetUrlResolver } from "./assets";
import { createElectronTransport } from "./electronTransport";
import {
  createHttpWsTransport,
  type HttpTransportOptions,
} from "./httpTransport";
import type { AssetUrlResolver, CelestiteTransport } from "./types";

export type {
  AssetUrlResolver,
  CelestiteTransport,
  OfficeWasmFormat,
  PdfJsAssetCategory,
} from "./types";
export {
  createElectronAssetUrlResolver,
  createHttpAssetUrlResolver,
  encodeRelPathForUrl,
  type HttpAssetUrlResolverOptions,
} from "./assets";
export { createElectronTransport } from "./electronTransport";
export {
  createHttpTransport,
  createHttpWsTransport,
  HttpStatusError,
  isAuthStatusError,
  isRemoteFileConflictError,
  RemoteFileConflictError,
  type HttpTransportOptions,
} from "./httpTransport";
export {
  buildRemoteWsUrl,
  RemoteWsClient,
  WsRpcClientError,
  type RemoteWsClientOptions,
} from "./wsClient";

let explicitTransport: CelestiteTransport | null = null;
let cachedElectronApi: CelestiteApi | null = null;
let cachedElectronTransport: CelestiteTransport | null = null;
let cachedHttpTransport: CelestiteTransport | null = null;

let unsubActiveCaps: (() => void) | null = null;
let unsubActiveConn: (() => void) | null = null;
let boundTransportRef: CelestiteTransport | null = null;

const [transportVersion, setTransportVersion] = createSignal(0);
const [capabilitiesSignal, setCapabilitiesSignal] =
  createSignal<TransportCapabilities>({ ...DESKTOP_LOCAL_CAPABILITIES });
const [connectionStateSignal, setConnectionStateSignal] =
  createSignal<TransportConnectionState>("connected");
const [activeRemoteSessionSignal, setActiveRemoteSessionSignal] =
  createSignal<ActiveRemoteSessionInfo | null>(null);

const fallbackAssets: AssetUrlResolver = createElectronAssetUrlResolver();

function createNodeFallbackTransport(): CelestiteTransport {
  const noop = async () => undefined as never;
  const noopUnsub = () => () => {};
  return {
    capabilities: { ...DESKTOP_LOCAL_CAPABILITIES },
    assets: fallbackAssets,
    connectionState: "connected",
    getCapabilities: async () => ({ ...DESKTOP_LOCAL_CAPABILITIES }),
    listAllFiles: async () => [],
    searchVault: async (query) => ({
      query,
      matches: [],
      truncated: false,
      engine: "node",
    }),
    ping: async (msg) => `pong: ${msg}`,
    getVersions: async () => ({
      electron: "",
      chrome: "",
      node: "",
      platform: "",
    }),
    onCloseRequested: noopUnsub,
    confirmCloseWindow: async () => {},
    getInitialWorkspace: async () => ({
      workspace: null,
      recent: [],
      railItems: [],
    }),
    pickWorkspaceFolder: async () => null,
    openWorkspace: async () => null,
    closeWorkspace: async () => {},
    removeRecentWorkspace: async () => ({ recent: [], railItems: [] }),
    updateVaultAppearance: async () => ({ recent: [], railItems: [] }),
    saveVaultRailItems: async () => ({ recent: [], railItems: [] }),
    pickVaultIconImage: async () => ({ kind: "canceled" }),
    getGitStatus: async () => ({
      isRepo: false,
      statuses: {},
      ignoredDirs: [],
      untrackedDirs: [],
    }),
    saveWorkspaceSettings: async () => {},
    saveWorkspaceState: async () => {},
    saveWorkspaceStateSync: () => {},
    onWorkspaceChanged: noopUnsub,
    onGitChanged: noopUnsub,
    setWatchedDirs: async () => {},
    listDir: async () => [],
    statFile: noop,
    readFile: noop,
    savePastedImage: noop,
    getPathForFile: () => "",
    importExternalPaths: async () => ({ imported: [], skipped: [] }),
    importExternalFiles: async () => ({ imported: [], skipped: [] }),
    writeFile: async () => {},
    createFile: async () => {},
    createFolder: async () => {},
    renameEntry: async () => {},
    deleteEntry: async () => {},
    openExternal: async () => {},
    revealInFileManager: async () => {},
    startSlides: async () => {},
    stopSlides: async () => {},
    openSlides: async () => {},
    slidesUnavailable: async () => null,
    slideCursor: () => {},
    onSlideCursor: noopUnsub,
    onSlidesState: noopUnsub,
    lsp: {
      listStatus: async () => [],
      ensureStarted: noop,
      request: noop,
      notify: async () => {},
      restart: noop,
      stop: async () => {},
      getLogs: async () => [],
      clearLogs: async () => {},
      onNotification: noopUnsub,
      onStatusChanged: noopUnsub,
      onLog: noopUnsub,
    },
    terminal: {
      create: noop,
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
      getStatus: noop,
      openApp: noop,
      resolveBot: noop,
      listSessions: async () => [],
      listBotChats: async () => [],
      listAllBotChats: async () => [],
      listPinnedChats: async (vaultRoot) => ({
        vaultRoot,
        pinnedChats: [],
        activeChat: null,
      }),
      addPinnedChat: async (vaultRoot) => ({
        vaultRoot,
        pinnedChats: [],
        activeChat: null,
      }),
      removePinnedChat: async (vaultRoot) => ({
        vaultRoot,
        pinnedChats: [],
        activeChat: null,
      }),
      setActivePinnedChat: async (vaultRoot) => ({
        vaultRoot,
        pinnedChats: [],
        activeChat: null,
      }),
      listBotWork: async () => [],
      getLastSelectedSession: async () => null,
      setLastSelectedSession: async () => {},
      createSession: noop,
      deleteLocalSession: async () => {},
      readSession: noop,
      sendMessage: noop,
      ensureChatOpen: async () => {},
      openInOrca: async () => {},
      saveAttachment: noop,
      pickImageAttachments: async () => [],
      registerMcpBridge: noop,
      unregisterMcpBridge: noop,
      onTurnUpdate: noopUnsub,
      listCards: async () => [],
      getCard: async () => null,
      onCardCreated: noopUnsub,
      onMcpContextRequest: noopUnsub,
      sendMcpContextResponse: () => {},
      onMcpReadBufferRequest: noopUnsub,
      sendMcpReadBufferResponse: () => {},
      onMcpNavigate: noopUnsub,
    },
  };
}

let nodeFallbackTransport: CelestiteTransport | null = null;

function bindTransportSignals(transport: CelestiteTransport): void {
  if (boundTransportRef === transport) return;
  unsubActiveCaps?.();
  unsubActiveCaps = null;
  unsubActiveConn?.();
  unsubActiveConn = null;
  boundTransportRef = transport;

  setCapabilitiesSignal({ ...transport.capabilities });
  setConnectionStateSignal(transport.connectionState ?? "connected");

  if (transport.onCapabilitiesChanged) {
    unsubActiveCaps = transport.onCapabilitiesChanged((next) => {
      if (boundTransportRef === transport) {
        setCapabilitiesSignal({ ...next });
      }
    });
  }
  if (transport.onConnectionStateChanged) {
    unsubActiveConn = transport.onConnectionStateChanged((next) => {
      if (boundTransportRef === transport) {
        setConnectionStateSignal(next);
      }
    });
  }
}

function resolveCurrentTransport(): CelestiteTransport {
  if (explicitTransport) {
    return explicitTransport;
  }
  if (typeof window !== "undefined") {
    const winApi = (window as Partial<Window>).celestite;
    if (winApi) {
      if (cachedElectronApi !== winApi || !cachedElectronTransport) {
        cachedElectronApi = winApi;
        cachedElectronTransport = createElectronTransport(winApi);
      }
      return cachedElectronTransport;
    }
    if (!cachedHttpTransport) {
      cachedHttpTransport = createHttpWsTransport();
    }
    return cachedHttpTransport;
  }
  if (!nodeFallbackTransport) {
    nodeFallbackTransport = createNodeFallbackTransport();
  }
  return nodeFallbackTransport;
}

/**
 * Returns the active transport synchronously.
 */
export function getTransport(): CelestiteTransport {
  const transport = resolveCurrentTransport();
  bindTransportSignals(transport);
  return transport;
}

/**
 * Reactive accessor returning the active transport (re-tracks on runtime transport switch).
 */
export function activeTransport(): CelestiteTransport {
  transportVersion();
  return getTransport();
}

/**
 * Reactive accessor returning the active transport capabilities (re-tracks on
 * async capability refresh, WS hello, or local <-> remote transport switch).
 */
export function transportCapabilities(): TransportCapabilities {
  transportVersion();
  const current = resolveCurrentTransport();
  bindTransportSignals(current);
  return capabilitiesSignal();
}

/**
 * Reactive accessor returning the current remote/WS connection state.
 */
export function transportConnectionState(): TransportConnectionState {
  transportVersion();
  const current = resolveCurrentTransport();
  bindTransportSignals(current);
  return connectionStateSignal();
}

/**
 * Reactive accessor returning active remote vault session metadata when in desktop-remote mode.
 */
export function activeRemoteSession(): ActiveRemoteSessionInfo | null {
  return activeRemoteSessionSignal();
}

/**
 * Returns the underlying Electron host API (`window.celestite`) if running in desktop Electron,
 * even while the active workspace transport is switched to a remote `HttpWsTransport`.
 */
export function getElectronHostApi(): CelestiteApi | null {
  if (typeof window !== "undefined") {
    const winApi = (window as Partial<Window>).celestite;
    if (winApi) return winApi;
  }
  return null;
}

/**
 * True when Electron remote vault management IPC is available in this runtime.
 */
export function hasRemoteVaultSupport(): boolean {
  const host = getElectronHostApi();
  return Boolean(host?.remote);
}

export function getCapabilities(): TransportCapabilities {
  return getTransport().capabilities;
}

export function setTransport(transport: CelestiteTransport | null): void {
  explicitTransport = transport;
  if (!transport) {
    unsubActiveCaps?.();
    unsubActiveCaps = null;
    unsubActiveConn?.();
    unsubActiveConn = null;
    boundTransportRef = null;
    setActiveRemoteSessionSignal(null);
  }
  const current = resolveCurrentTransport();
  bindTransportSignals(current);
  setTransportVersion((v) => v + 1);
}

export function initTransport(
  httpOptions?: HttpTransportOptions,
): CelestiteTransport {
  const host = getElectronHostApi();
  if (host) {
    const t = createElectronTransport(host);
    setActiveRemoteSessionSignal(null);
    setTransport(t);
    return t;
  }
  const t = createHttpWsTransport(httpOptions);
  setActiveRemoteSessionSignal(null);
  setTransport(t);
  return t;
}

/**
 * Runtime switch from local Electron (or previous remote) to a remote `HttpWsTransport`.
 * Cleanly disposes any previous remote transport.
 */
export function switchToRemoteTransport(
  options: Omit<HttpTransportOptions, "mode" | "electronHostApi">,
  sessionInfo: ActiveRemoteSessionInfo,
): CelestiteTransport {
  const prev = explicitTransport;
  if (prev && prev.capabilities.mode !== "desktop-local") {
    prev.dispose?.();
  }
  const host = getElectronHostApi() ?? undefined;
  const next = createHttpWsTransport({
    ...options,
    mode: "desktop-remote",
    electronHostApi: host,
    remoteVaultId: sessionInfo.vaultId,
  });
  setActiveRemoteSessionSignal(sessionInfo);
  setTransport(next);
  return next;
}

/**
 * Runtime switch back to local `ElectronTransport`.
 * Cleanly disposes the active remote transport.
 */
export function switchToLocalTransport(): CelestiteTransport {
  const prev = explicitTransport;
  if (prev && prev.capabilities.mode !== "desktop-local") {
    prev.dispose?.();
  }
  const host = getElectronHostApi();
  setActiveRemoteSessionSignal(null);
  if (host) {
    const local =
      cachedElectronApi === host && cachedElectronTransport
        ? cachedElectronTransport
        : createElectronTransport(host);
    cachedElectronApi = host;
    cachedElectronTransport = local;
    setTransport(local);
    return local;
  }
  setTransport(null);
  return getTransport();
}
