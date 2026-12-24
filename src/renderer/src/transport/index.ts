import {
  DESKTOP_LOCAL_CAPABILITIES,
  type TransportCapabilities,
} from "../../../shared/capabilities";
import type { CelestiteApi } from "../../../shared/ipc";
import { createElectronAssetUrlResolver } from "./assets";
import { createElectronTransport } from "./electronTransport";
import {
  createHttpTransport,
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
} from "./assets";
export { createElectronTransport } from "./electronTransport";
export {
  createHttpTransport,
  HttpStatusError,
  isAuthStatusError,
  type HttpTransportOptions,
} from "./httpTransport";

let explicitTransport: CelestiteTransport | null = null;
let cachedElectronApi: CelestiteApi | null = null;
let cachedElectronTransport: CelestiteTransport | null = null;
let cachedHttpTransport: CelestiteTransport | null = null;

const fallbackAssets: AssetUrlResolver = createElectronAssetUrlResolver();

function createNodeFallbackTransport(): CelestiteTransport {
  const noop = async () => undefined as never;
  const noopUnsub = () => () => {};
  return {
    capabilities: { ...DESKTOP_LOCAL_CAPABILITIES },
    assets: fallbackAssets,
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

/**
 * Returns the active transport.
 * - If `setTransport()` / `initTransport()` explicitly configured one, returns it.
 * - In Electron (`window.celestite` present), wraps it with `ElectronTransport`.
 * - In a browser without `window.celestite`, lazily creates an `HttpTransport`.
 * - In non-DOM environments (unit tests without `window`), returns a desktop-local
 *   fallback transport so pure URL/model helpers preserve `celestite-file://` defaults.
 */
export function getTransport(): CelestiteTransport {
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
      cachedHttpTransport = createHttpTransport();
    }
    return cachedHttpTransport;
  }
  if (!nodeFallbackTransport) {
    nodeFallbackTransport = createNodeFallbackTransport();
  }
  return nodeFallbackTransport;
}

export function getCapabilities(): TransportCapabilities {
  return getTransport().capabilities;
}

export function setTransport(transport: CelestiteTransport | null): void {
  explicitTransport = transport;
}

export function initTransport(
  httpOptions?: HttpTransportOptions,
): CelestiteTransport {
  if (typeof window !== "undefined" && (window as Partial<Window>).celestite) {
    const t = createElectronTransport(window.celestite);
    explicitTransport = t;
    return t;
  }
  const t = createHttpTransport(httpOptions);
  explicitTransport = t;
  return t;
}
