import { contextBridge, ipcRenderer, webUtils } from "electron";
import {
  IPC_CHANNELS,
  type CelestiteApi,
  type McpNavigateRequest,
  type OrcaNotistCardRecord,
  type OrcaTurnUpdateEvent,
  type SlideCursor,
  type SlidesState,
  type TerminalDataEvent,
  type TerminalExitEvent,
  type TerminalHostStatusEvent,
  type WorkspaceChangeEvent,
} from "@shared/ipc";
import type {
  LspLogEntry,
  LspNotificationEvent,
  LspServerStatus,
} from "@shared/lsp";

const api: CelestiteApi = {
  slidesUnavailable: () => ipcRenderer.invoke(IPC_CHANNELS.SLIDES_UNAVAILABLE),
  startSlides: (path) => ipcRenderer.invoke(IPC_CHANNELS.SLIDES_START, path),
  stopSlides: () => ipcRenderer.invoke(IPC_CHANNELS.SLIDES_STOP),
  openSlides: () => ipcRenderer.invoke(IPC_CHANNELS.SLIDES_OPEN),
  slideCursor: (cursor) => ipcRenderer.send(IPC_CHANNELS.SLIDES_CURSOR, cursor),
  onSlideCursor(listener) {
    const handler = (_: unknown, cursor: SlideCursor) => listener(cursor);
    ipcRenderer.on(IPC_CHANNELS.SLIDES_CURSOR, handler);
    return () => ipcRenderer.off(IPC_CHANNELS.SLIDES_CURSOR, handler);
  },
  onSlidesState(listener) {
    let initial = true;
    const handler = (_: unknown, state: SlidesState) => {
      initial = false;
      listener(state);
    };
    ipcRenderer.on(IPC_CHANNELS.SLIDES_STATE, handler);
    void ipcRenderer.invoke(IPC_CHANNELS.SLIDES_STATE).then((state) => {
      if (initial) listener(state);
    });
    return () => {
      initial = false;
      ipcRenderer.off(IPC_CHANNELS.SLIDES_STATE, handler);
    };
  },
  ping: (message) => ipcRenderer.invoke(IPC_CHANNELS.PING, message),
  getVersions: () => ipcRenderer.invoke(IPC_CHANNELS.GET_VERSIONS),
  getCapabilities: () => ipcRenderer.invoke(IPC_CHANNELS.GET_CAPABILITIES),
  onCloseRequested: (listener) => {
    const handler = () => listener();
    ipcRenderer.on(IPC_CHANNELS.APP_CLOSE_REQUESTED, handler);
    return () => {
      ipcRenderer.off(IPC_CHANNELS.APP_CLOSE_REQUESTED, handler);
    };
  },
  confirmCloseWindow: () => ipcRenderer.invoke(IPC_CHANNELS.APP_CONFIRM_CLOSE),
  getInitialWorkspace: () => ipcRenderer.invoke(IPC_CHANNELS.WORKSPACE_INIT),
  pickWorkspaceFolder: () =>
    ipcRenderer.invoke(IPC_CHANNELS.WORKSPACE_PICK_FOLDER),
  openWorkspace: (dirPath) =>
    ipcRenderer.invoke(IPC_CHANNELS.WORKSPACE_OPEN, dirPath),
  closeWorkspace: () => ipcRenderer.invoke(IPC_CHANNELS.WORKSPACE_CLOSE),
  removeRecentWorkspace: (dirPath) =>
    ipcRenderer.invoke(IPC_CHANNELS.WORKSPACE_REMOVE_RECENT, dirPath),
  updateVaultAppearance: (dirPath, appearance) =>
    ipcRenderer.invoke(
      IPC_CHANNELS.WORKSPACE_UPDATE_VAULT_APPEARANCE,
      dirPath,
      appearance,
    ),
  saveVaultRailItems: (railItems) =>
    ipcRenderer.invoke(IPC_CHANNELS.WORKSPACE_SAVE_RAIL_ITEMS, railItems),
  pickVaultIconImage: () =>
    ipcRenderer.invoke(IPC_CHANNELS.WORKSPACE_PICK_VAULT_ICON),
  getGitStatus: () => ipcRenderer.invoke(IPC_CHANNELS.WORKSPACE_GIT_STATUS),
  saveWorkspaceSettings: (settings) =>
    ipcRenderer.invoke(IPC_CHANNELS.WORKSPACE_SAVE_SETTINGS, settings),
  saveWorkspaceState: (rootPath, state) =>
    ipcRenderer.invoke(IPC_CHANNELS.WORKSPACE_SAVE_STATE, rootPath, state),
  saveWorkspaceStateSync: (rootPath, state) => {
    ipcRenderer.send(IPC_CHANNELS.WORKSPACE_SAVE_STATE, rootPath, state);
  },
  onWorkspaceChanged: (listener) => {
    const handler = (
      _event: Electron.IpcRendererEvent,
      payload?: WorkspaceChangeEvent,
    ) => listener(payload);
    ipcRenderer.on(IPC_CHANNELS.WORKSPACE_CHANGED, handler);
    return () => {
      ipcRenderer.off(IPC_CHANNELS.WORKSPACE_CHANGED, handler);
    };
  },
  onGitChanged: (listener) => {
    const handler = () => listener();
    ipcRenderer.on(IPC_CHANNELS.WORKSPACE_GIT_CHANGED, handler);
    return () => {
      ipcRenderer.off(IPC_CHANNELS.WORKSPACE_GIT_CHANGED, handler);
    };
  },
  setWatchedDirs: (relDirs) =>
    ipcRenderer.invoke(IPC_CHANNELS.WORKSPACE_WATCH_DIRS, relDirs),
  listDir: (relFolder) =>
    ipcRenderer.invoke(IPC_CHANNELS.FS_LIST_DIR, relFolder),
  listAllFiles: (scope) =>
    ipcRenderer.invoke(IPC_CHANNELS.FS_LIST_ALL_FILES, scope),
  searchVault: (query, options) =>
    ipcRenderer.invoke(IPC_CHANNELS.FS_SEARCH_VAULT, query, options),
  statFile: (relPath) => ipcRenderer.invoke(IPC_CHANNELS.FS_STAT_FILE, relPath),
  readFile: (relPath) => ipcRenderer.invoke(IPC_CHANNELS.FS_READ_FILE, relPath),
  savePastedImage: (rootPath, folder, mime, bytes) =>
    ipcRenderer.invoke(
      IPC_CHANNELS.FS_SAVE_PASTED_IMAGE,
      rootPath,
      folder,
      mime,
      bytes,
    ),
  getPathForFile: (file) => {
    try {
      return webUtils.getPathForFile(file) || "";
    } catch {
      return "";
    }
  },
  importExternalPaths: (rootPath, targetFolder, sourcePaths, options) =>
    ipcRenderer.invoke(
      IPC_CHANNELS.FS_IMPORT_EXTERNAL_PATHS,
      rootPath,
      targetFolder,
      sourcePaths,
      options,
    ),
  importExternalFiles: (rootPath, targetFolder, files) =>
    ipcRenderer.invoke(
      IPC_CHANNELS.FS_IMPORT_EXTERNAL_FILES,
      rootPath,
      targetFolder,
      files,
    ),
  writeFile: (relPath, content) =>
    ipcRenderer.invoke(IPC_CHANNELS.FS_WRITE_FILE, relPath, content),
  createFile: (relPath) =>
    ipcRenderer.invoke(IPC_CHANNELS.FS_CREATE_FILE, relPath),
  createFolder: (relPath) =>
    ipcRenderer.invoke(IPC_CHANNELS.FS_CREATE_FOLDER, relPath),
  renameEntry: (oldRelPath, newRelPath) =>
    ipcRenderer.invoke(IPC_CHANNELS.FS_RENAME_ENTRY, oldRelPath, newRelPath),
  deleteEntry: (relPath) =>
    ipcRenderer.invoke(IPC_CHANNELS.FS_DELETE_ENTRY, relPath),
  openExternal: (relPath) =>
    ipcRenderer.invoke(IPC_CHANNELS.FS_OPEN_EXTERNAL, relPath),
  revealInFileManager: (relPath) =>
    ipcRenderer.invoke(IPC_CHANNELS.FS_REVEAL_IN_FILE_MANAGER, relPath),
  lsp: {
    listStatus: () => ipcRenderer.invoke(IPC_CHANNELS.LSP_LIST_STATUS),
    ensureStarted: (serverId) =>
      ipcRenderer.invoke(IPC_CHANNELS.LSP_ENSURE_STARTED, serverId),
    request: (serverId, method, params) =>
      ipcRenderer.invoke(IPC_CHANNELS.LSP_REQUEST, serverId, method, params),
    notify: (serverId, method, params) =>
      ipcRenderer.invoke(IPC_CHANNELS.LSP_NOTIFY, serverId, method, params),
    restart: (serverId) =>
      ipcRenderer.invoke(IPC_CHANNELS.LSP_RESTART, serverId),
    stop: (serverId) => ipcRenderer.invoke(IPC_CHANNELS.LSP_STOP, serverId),
    getLogs: (serverId) =>
      ipcRenderer.invoke(IPC_CHANNELS.LSP_GET_LOGS, serverId),
    clearLogs: (serverId) =>
      ipcRenderer.invoke(IPC_CHANNELS.LSP_CLEAR_LOGS, serverId),
    onNotification: (listener) => {
      const handler = (
        _event: Electron.IpcRendererEvent,
        payload: LspNotificationEvent,
      ) => listener(payload);
      ipcRenderer.on(IPC_CHANNELS.LSP_NOTIFICATION, handler);
      return () => {
        ipcRenderer.off(IPC_CHANNELS.LSP_NOTIFICATION, handler);
      };
    },
    onStatusChanged: (listener) => {
      const handler = (
        _event: Electron.IpcRendererEvent,
        status: LspServerStatus,
      ) => listener(status);
      ipcRenderer.on(IPC_CHANNELS.LSP_STATUS_CHANGED, handler);
      return () => {
        ipcRenderer.off(IPC_CHANNELS.LSP_STATUS_CHANGED, handler);
      };
    },
    onLog: (listener) => {
      const handler = (_event: Electron.IpcRendererEvent, entry: LspLogEntry) =>
        listener(entry);
      ipcRenderer.on(IPC_CHANNELS.LSP_LOG, handler);
      return () => {
        ipcRenderer.off(IPC_CHANNELS.LSP_LOG, handler);
      };
    },
  },
  terminal: {
    create: (options) =>
      ipcRenderer.invoke(IPC_CHANNELS.TERMINAL_CREATE, options),
    list: () => ipcRenderer.invoke(IPC_CHANNELS.TERMINAL_LIST),
    write: (sessionId, data) => {
      ipcRenderer.send(IPC_CHANNELS.TERMINAL_WRITE, sessionId, data);
    },
    resize: (sessionId, cols, rows) => {
      ipcRenderer.send(IPC_CHANNELS.TERMINAL_RESIZE, sessionId, cols, rows);
    },
    ack: (sessionId, bytes) => {
      ipcRenderer.send(IPC_CHANNELS.TERMINAL_ACK, sessionId, bytes);
    },
    kill: (sessionId) =>
      ipcRenderer.invoke(IPC_CHANNELS.TERMINAL_KILL, sessionId),
    killAll: () => ipcRenderer.invoke(IPC_CHANNELS.TERMINAL_KILL_ALL),
    onData: (listener) => {
      const handler = (
        _event: Electron.IpcRendererEvent,
        payload: TerminalDataEvent,
      ) => listener(payload);
      ipcRenderer.on(IPC_CHANNELS.TERMINAL_DATA, handler);
      return () => {
        ipcRenderer.off(IPC_CHANNELS.TERMINAL_DATA, handler);
      };
    },
    onExit: (listener) => {
      const handler = (
        _event: Electron.IpcRendererEvent,
        payload: TerminalExitEvent,
      ) => listener(payload);
      ipcRenderer.on(IPC_CHANNELS.TERMINAL_EXIT, handler);
      return () => {
        ipcRenderer.off(IPC_CHANNELS.TERMINAL_EXIT, handler);
      };
    },
    onHostStatus: (listener) => {
      const handler = (
        _event: Electron.IpcRendererEvent,
        status: TerminalHostStatusEvent,
      ) => listener(status);
      ipcRenderer.on(IPC_CHANNELS.TERMINAL_HOST_STATUS, handler);
      return () => {
        ipcRenderer.off(IPC_CHANNELS.TERMINAL_HOST_STATUS, handler);
      };
    },
  },
  orca: {
    getStatus: () => ipcRenderer.invoke(IPC_CHANNELS.ORCA_GET_STATUS),
    openApp: () => ipcRenderer.invoke(IPC_CHANNELS.ORCA_OPEN_APP),
    resolveBot: (botName) =>
      ipcRenderer.invoke(IPC_CHANNELS.ORCA_RESOLVE_BOT, botName),
    listSessions: (botName, vaultRoot) =>
      ipcRenderer.invoke(IPC_CHANNELS.ORCA_LIST_SESSIONS, botName, vaultRoot),
    listBotChats: (botName) =>
      ipcRenderer.invoke(IPC_CHANNELS.ORCA_LIST_BOT_CHATS, botName),
    listAllBotChats: () =>
      ipcRenderer.invoke(IPC_CHANNELS.ORCA_LIST_ALL_BOT_CHATS),
    listPinnedChats: (vaultRoot) =>
      ipcRenderer.invoke(IPC_CHANNELS.ORCA_LIST_PINNED_CHATS, vaultRoot),
    addPinnedChat: (vaultRoot, input) =>
      ipcRenderer.invoke(IPC_CHANNELS.ORCA_ADD_PINNED_CHAT, vaultRoot, input),
    removePinnedChat: (vaultRoot, botName, sessionId) =>
      ipcRenderer.invoke(
        IPC_CHANNELS.ORCA_REMOVE_PINNED_CHAT,
        vaultRoot,
        botName,
        sessionId,
      ),
    setActivePinnedChat: (vaultRoot, activeChat) =>
      ipcRenderer.invoke(
        IPC_CHANNELS.ORCA_SET_ACTIVE_PINNED_CHAT,
        vaultRoot,
        activeChat,
      ),
    listBotWork: (botName) =>
      ipcRenderer.invoke(IPC_CHANNELS.ORCA_LIST_BOT_WORK, botName),
    getLastSelectedSession: (botName, vaultRoot) =>
      ipcRenderer.invoke(
        IPC_CHANNELS.ORCA_GET_LAST_SESSION,
        botName,
        vaultRoot,
      ),
    setLastSelectedSession: (botName, vaultRoot, sessionId) =>
      ipcRenderer.invoke(
        IPC_CHANNELS.ORCA_SET_LAST_SESSION,
        botName,
        vaultRoot,
        sessionId,
      ),
    createSession: (botName, vaultRoot, title) =>
      ipcRenderer.invoke(
        IPC_CHANNELS.ORCA_CREATE_SESSION,
        botName,
        vaultRoot,
        title,
      ),
    deleteLocalSession: (sessionId) =>
      ipcRenderer.invoke(IPC_CHANNELS.ORCA_DELETE_LOCAL_SESSION, sessionId),
    readSession: (sessionId, limit) =>
      ipcRenderer.invoke(IPC_CHANNELS.ORCA_READ_SESSION, sessionId, limit),
    sendMessage: (sessionId, text, options) =>
      ipcRenderer.invoke(
        IPC_CHANNELS.ORCA_SEND_MESSAGE,
        sessionId,
        text,
        options,
      ),
    ensureChatOpen: (botName, sessionId) =>
      ipcRenderer.invoke(
        IPC_CHANNELS.ORCA_ENSURE_CHAT_OPEN,
        botName,
        sessionId,
      ),
    openInOrca: (botName, sessionId) =>
      ipcRenderer.invoke(IPC_CHANNELS.ORCA_OPEN_IN_ORCA, botName, sessionId),
    saveAttachment: (input) =>
      ipcRenderer.invoke(IPC_CHANNELS.ORCA_SAVE_ATTACHMENT, input),
    pickImageAttachments: () =>
      ipcRenderer.invoke(IPC_CHANNELS.ORCA_PICK_IMAGE_ATTACHMENTS),
    registerMcpBridge: (botName) =>
      ipcRenderer.invoke(IPC_CHANNELS.ORCA_REGISTER_MCP, botName),
    unregisterMcpBridge: (botName) =>
      ipcRenderer.invoke(IPC_CHANNELS.ORCA_UNREGISTER_MCP, botName),
    onTurnUpdate: (listener) => {
      const handler = (
        _event: Electron.IpcRendererEvent,
        payload: OrcaTurnUpdateEvent,
      ) => listener(payload);
      ipcRenderer.on(IPC_CHANNELS.ORCA_TURN_UPDATE, handler);
      return () => {
        ipcRenderer.off(IPC_CHANNELS.ORCA_TURN_UPDATE, handler);
      };
    },
    listCards: (vaultRoot) =>
      ipcRenderer.invoke(IPC_CHANNELS.ORCA_LIST_CARDS, vaultRoot),
    getCard: (cardId) => ipcRenderer.invoke(IPC_CHANNELS.ORCA_GET_CARD, cardId),
    onCardCreated: (listener) => {
      const handler = (
        _event: Electron.IpcRendererEvent,
        card: OrcaNotistCardRecord,
      ) => listener(card);
      ipcRenderer.on(IPC_CHANNELS.ORCA_CARD_CREATED, handler);
      return () => {
        ipcRenderer.off(IPC_CHANNELS.ORCA_CARD_CREATED, handler);
      };
    },
    onMcpContextRequest: (listener) => {
      const handler = (_event: Electron.IpcRendererEvent, requestId: string) =>
        listener(requestId);
      ipcRenderer.on(IPC_CHANNELS.MCP_CONTEXT_REQUEST, handler);
      return () => {
        ipcRenderer.off(IPC_CHANNELS.MCP_CONTEXT_REQUEST, handler);
      };
    },
    sendMcpContextResponse: (requestId, data) => {
      ipcRenderer.send(IPC_CHANNELS.MCP_CONTEXT_RESPONSE, requestId, data);
    },
    onMcpReadBufferRequest: (listener) => {
      const handler = (
        _event: Electron.IpcRendererEvent,
        payload: { requestId: string; relPath: string },
      ) => listener(payload);
      ipcRenderer.on(IPC_CHANNELS.MCP_READ_BUFFER_REQUEST, handler);
      return () => {
        ipcRenderer.off(IPC_CHANNELS.MCP_READ_BUFFER_REQUEST, handler);
      };
    },
    sendMcpReadBufferResponse: (requestId, data) => {
      ipcRenderer.send(IPC_CHANNELS.MCP_READ_BUFFER_RESPONSE, requestId, data);
    },
    onMcpNavigate: (listener) => {
      const handler = (
        _event: Electron.IpcRendererEvent,
        payload: McpNavigateRequest,
      ) => listener(payload);
      ipcRenderer.on(IPC_CHANNELS.MCP_NAVIGATE, handler);
      return () => {
        ipcRenderer.off(IPC_CHANNELS.MCP_NAVIGATE, handler);
      };
    },
  },
  remote: {
    listVaults: () => ipcRenderer.invoke(IPC_CHANNELS.REMOTE_LIST_VAULTS),
    saveVault: (input) =>
      ipcRenderer.invoke(IPC_CHANNELS.REMOTE_SAVE_VAULT, input),
    removeVault: (id) =>
      ipcRenderer.invoke(IPC_CHANNELS.REMOTE_REMOVE_VAULT, id),
    testConnection: (input) =>
      ipcRenderer.invoke(IPC_CHANNELS.REMOTE_TEST_CONNECTION, input),
    connectVault: (id) =>
      ipcRenderer.invoke(IPC_CHANNELS.REMOTE_CONNECT_VAULT, id),
    disconnectVault: () =>
      ipcRenderer.invoke(IPC_CHANNELS.REMOTE_DISCONNECT_VAULT),
  },
};

contextBridge.exposeInMainWorld("celestite", api);
