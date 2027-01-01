import type { TransportCapabilities } from "./capabilities";
import type {
  LspLogEntry,
  LspNotificationEvent,
  LspServerOverride,
  LspServerStatus,
} from "./lsp";
import type {
  ActiveEditorSnapshot,
  EditorSelectionRange,
  McpNavigateRequest,
  McpOpenTabSummary,
  McpRendererContextResponse,
  McpRendererReadBufferResponse,
  OrcaActiveChatPointer,
  OrcaAddPinnedChatInput,
  OrcaAllBotChatItem,
  OrcaBotChatSummary,
  OrcaBotResolution,
  OrcaBotSummary,
  OrcaBotWorkItem,
  OrcaBotWorkSource,
  OrcaChatMessage,
  OrcaMcpRegistrationResult,
  OrcaMessageCardSlot,
  OrcaNotistCardRecord,
  OrcaPinnedChat,
  OrcaReadSessionResult,
  OrcaSaveAttachmentInput,
  OrcaSavedAttachment,
  OrcaSendOptions,
  OrcaSendResult,
  OrcaSessionRecord,
  OrcaStatusResult,
  OrcaToolActivity,
  OrcaTurnUpdateEvent,
  OrcaVaultPinsState,
} from "./orca";
import type {
  RemoteAuthMode,
  RemoteConnectionTestResult,
  RemoteConnectResult,
  RemoteTokenStorageKind,
  RemoteVaultProfile,
  SaveRemoteVaultInput,
  TestRemoteConnectionInput,
  TransportConnectionState,
} from "./remoteVault";
import type {
  PersistedTerminalLayout,
  TerminalCreateOptions,
  TerminalDataEvent,
  TerminalExitEvent,
  TerminalHostStatusEvent,
  TerminalSessionInfo,
} from "./terminal";
import type {
  VaultAppearance,
  VaultColorId,
  VaultIconSpec,
  VaultPresetIcon,
  VaultRailFolderItem,
  VaultRailItem,
  VaultRailVaultItem,
} from "./vaultRail";

export type {
  ActiveEditorSnapshot,
  EditorSelectionRange,
  McpNavigateRequest,
  McpOpenTabSummary,
  McpRendererContextResponse,
  McpRendererReadBufferResponse,
  OrcaActiveChatPointer,
  OrcaAddPinnedChatInput,
  OrcaAllBotChatItem,
  OrcaBotChatSummary,
  OrcaBotResolution,
  OrcaBotSummary,
  OrcaBotWorkItem,
  OrcaBotWorkSource,
  OrcaChatMessage,
  OrcaMcpRegistrationResult,
  OrcaMessageCardSlot,
  OrcaNotistCardRecord,
  OrcaPinnedChat,
  OrcaReadSessionResult,
  OrcaSaveAttachmentInput,
  OrcaSavedAttachment,
  OrcaSendOptions,
  OrcaSendResult,
  OrcaSessionRecord,
  OrcaStatusResult,
  OrcaToolActivity,
  OrcaTurnUpdateEvent,
  OrcaVaultPinsState,
  PersistedTerminalLayout,
  RemoteAuthMode,
  RemoteConnectionTestResult,
  RemoteConnectResult,
  RemoteTokenStorageKind,
  RemoteVaultProfile,
  SaveRemoteVaultInput,
  TerminalCreateOptions,
  TerminalDataEvent,
  TerminalExitEvent,
  TerminalHostStatusEvent,
  TerminalSessionInfo,
  TestRemoteConnectionInput,
  TransportCapabilities,
  TransportConnectionState,
  VaultAppearance,
  VaultColorId,
  VaultIconSpec,
  VaultPresetIcon,
  VaultRailFolderItem,
  VaultRailItem,
  VaultRailVaultItem,
};

export const IPC_CHANNELS = {
  PING: "app:ping",
  GET_VERSIONS: "app:get-versions",
  GET_CAPABILITIES: "app:get-capabilities",
  APP_CLOSE_REQUESTED: "app:close-requested",
  APP_CONFIRM_CLOSE: "app:confirm-close",
  WORKSPACE_INIT: "workspace:init",
  WORKSPACE_PICK_FOLDER: "workspace:pick-folder",
  WORKSPACE_OPEN: "workspace:open",
  WORKSPACE_CLOSE: "workspace:close",
  WORKSPACE_REMOVE_RECENT: "workspace:remove-recent",
  WORKSPACE_UPDATE_VAULT_APPEARANCE: "workspace:update-vault-appearance",
  WORKSPACE_SAVE_RAIL_ITEMS: "workspace:save-rail-items",
  WORKSPACE_PICK_VAULT_ICON: "workspace:pick-vault-icon",
  WORKSPACE_GIT_STATUS: "workspace:git-status",
  WORKSPACE_SAVE_SETTINGS: "workspace:save-settings",
  WORKSPACE_SAVE_STATE: "workspace:save-state",
  WORKSPACE_WATCH_DIRS: "workspace:watch-dirs",
  WORKSPACE_CHANGED: "workspace:changed",
  WORKSPACE_GIT_CHANGED: "workspace:git-changed",
  FS_LIST_DIR: "fs:list-dir",
  FS_LIST_ALL_FILES: "fs:list-all-files",
  FS_SEARCH_VAULT: "fs:search-vault",
  FS_SEARCH_CANCEL: "fs:search-cancel",
  FS_STAT_FILE: "fs:stat-file",
  FS_READ_FILE: "fs:read-file",
  FS_SAVE_PASTED_IMAGE: "fs:save-pasted-image",
  FS_IMPORT_EXTERNAL_PATHS: "fs:import-external-paths",
  FS_IMPORT_EXTERNAL_FILES: "fs:import-external-files",
  FS_WRITE_FILE: "fs:write-file",
  FS_CREATE_FILE: "fs:create-file",
  FS_CREATE_FOLDER: "fs:create-folder",
  FS_RENAME_ENTRY: "fs:rename-entry",
  FS_DELETE_ENTRY: "fs:delete-entry",
  FS_OPEN_EXTERNAL: "fs:open-external",
  FS_REVEAL_IN_FILE_MANAGER: "fs:reveal-in-file-manager",
  LSP_LIST_STATUS: "lsp:list-status",
  LSP_ENSURE_STARTED: "lsp:ensure-started",
  LSP_REQUEST: "lsp:request",
  LSP_NOTIFY: "lsp:notify",
  LSP_RESTART: "lsp:restart",
  LSP_STOP: "lsp:stop",
  LSP_GET_LOGS: "lsp:get-logs",
  LSP_CLEAR_LOGS: "lsp:clear-logs",
  LSP_NOTIFICATION: "lsp:notification",
  LSP_STATUS_CHANGED: "lsp:status-changed",
  LSP_LOG: "lsp:log",
  TERMINAL_CREATE: "terminal:create",
  TERMINAL_LIST: "terminal:list",
  TERMINAL_WRITE: "terminal:write",
  TERMINAL_RESIZE: "terminal:resize",
  TERMINAL_ACK: "terminal:ack",
  TERMINAL_KILL: "terminal:kill",
  TERMINAL_KILL_ALL: "terminal:kill-all",
  TERMINAL_DATA: "terminal:data",
  TERMINAL_EXIT: "terminal:exit",
  TERMINAL_HOST_STATUS: "terminal:host-status",
  ORCA_GET_STATUS: "orca:get-status",
  ORCA_RESOLVE_BOT: "orca:resolve-bot",
  ORCA_LIST_SESSIONS: "orca:list-sessions",
  ORCA_LIST_BOT_CHATS: "orca:list-bot-chats",
  ORCA_LIST_ALL_BOT_CHATS: "orca:list-all-bot-chats",
  ORCA_LIST_PINNED_CHATS: "orca:list-pinned-chats",
  ORCA_ADD_PINNED_CHAT: "orca:add-pinned-chat",
  ORCA_REMOVE_PINNED_CHAT: "orca:remove-pinned-chat",
  ORCA_SET_ACTIVE_PINNED_CHAT: "orca:set-active-pinned-chat",
  ORCA_LIST_BOT_WORK: "orca:list-bot-work",
  ORCA_GET_LAST_SESSION: "orca:get-last-session",
  ORCA_SET_LAST_SESSION: "orca:set-last-session",
  ORCA_CREATE_SESSION: "orca:create-session",
  ORCA_DELETE_LOCAL_SESSION: "orca:delete-local-session",
  ORCA_READ_SESSION: "orca:read-session",
  ORCA_SEND_MESSAGE: "orca:send-message",
  ORCA_ENSURE_CHAT_OPEN: "orca:ensure-chat-open",
  ORCA_OPEN_IN_ORCA: "orca:open-in-orca",
  ORCA_SAVE_ATTACHMENT: "orca:save-attachment",
  ORCA_PICK_IMAGE_ATTACHMENTS: "orca:pick-image-attachments",
  ORCA_REGISTER_MCP: "orca:register-mcp",
  ORCA_UNREGISTER_MCP: "orca:unregister-mcp",
  ORCA_TURN_UPDATE: "orca:turn-update",
  ORCA_LIST_CARDS: "orca:list-cards",
  ORCA_GET_CARD: "orca:get-card",
  ORCA_CARD_CREATED: "orca:card-created",
  MCP_CONTEXT_REQUEST: "mcp:context-request",
  MCP_CONTEXT_RESPONSE: "mcp:context-response",
  MCP_READ_BUFFER_REQUEST: "mcp:read-buffer-request",
  MCP_READ_BUFFER_RESPONSE: "mcp:read-buffer-response",
  MCP_NAVIGATE: "mcp:navigate",
  REMOTE_LIST_VAULTS: "remote:list-vaults",
  REMOTE_SAVE_VAULT: "remote:save-vault",
  REMOTE_REMOVE_VAULT: "remote:remove-vault",
  REMOTE_TEST_CONNECTION: "remote:test-connection",
  REMOTE_CONNECT_VAULT: "remote:connect-vault",
  REMOTE_DISCONNECT_VAULT: "remote:disconnect-vault",
} as const;

export type ThemePreference = "system" | "light" | "dark";
export type AutoSaveMode = "off" | "afterDelay" | "onBlur";
export type ScopeViewMode = "pills" | "tree";
export type MinimapMode = "auto" | "always" | "never";

export type ShortcutActionId =
  | "save"
  | "saveAll"
  | "closeTab"
  | "openFolder"
  | "openSettings"
  | "toggleSidebar"
  | "toggleTerminal"
  | "toggleMinimap"
  | "switchEditorView"
  | "quickOpen"
  | "searchInVault"
  | "goToSymbol"
  | "askBot";

export type ShortcutMap = Record<ShortcutActionId, string>;

export const DEFAULT_SHORTCUTS: ShortcutMap = {
  save: "Mod+S",
  saveAll: "Mod+Shift+S",
  closeTab: "Mod+W",
  openFolder: "Mod+O",
  openSettings: "Mod+,",
  toggleSidebar: "Mod+B",
  toggleTerminal: "Ctrl+`",
  toggleMinimap: "",
  switchEditorView: "Mod+E",
  quickOpen: "Mod+P",
  searchInVault: "Mod+Shift+F",
  goToSymbol: "Mod+T",
  askBot: "Mod+Shift+L",
};

export interface VaultScope {
  id: string;
  /** Display name shown in the scope bar and breadcrumb */
  name: string;
  /** Vault-relative POSIX subdirectory path (non-empty for custom scopes) */
  path: string;
}

export type SemanticHighlighting = "off" | "combined" | "full";

export interface WorkspaceSettings {
  semanticHighlighting: SemanticHighlighting;
  theme: ThemePreference;
  editorFontSize: number;
  markdownMaxWidth: number;
  tabSize: number;
  wordWrap: boolean;
  minimap: MinimapMode;
  autoSave: AutoSaveMode;
  autoSaveDelayMs: number;
  showHiddenFiles: boolean;
  showGitStatus: boolean;
  shortcuts: ShortcutMap;
  /** Custom subdirectory scopes within this vault (root scope is implicit and undeletable) */
  scopes: VaultScope[];
  /** Vault-relative directory where Notist Web Component scripts are loaded from */
  notistComponentsDir: string;
  /** Vault-relative folder, or empty to save beside the document. */
  pastedImagesDir: string;
  /** Load vault-local direnv environment when spawning external LSP servers */
  lspUseDirenv: boolean;
  /** Per-server LSP configuration overrides keyed by server id */
  lspServers: Record<string, LspServerOverride>;
}

export const DEFAULT_WORKSPACE_SETTINGS: WorkspaceSettings = {
  semanticHighlighting: "combined",
  theme: "system",
  editorFontSize: 15,
  markdownMaxWidth: 720,
  tabSize: 2,
  wordWrap: false,
  minimap: "auto",
  autoSave: "off",
  autoSaveDelayMs: 1000,
  showHiddenFiles: true,
  showGitStatus: true,
  shortcuts: { ...DEFAULT_SHORTCUTS },
  scopes: [],
  notistComponentsDir: "",
  pastedImagesDir: ".celestite/assets",
  lspUseDirenv: true,
  lspServers: {},
};

export interface AppVersions {
  electron: string;
  chrome: string;
  node: string;
  platform: string;
}

export interface WorkspaceEntry {
  kind: "file" | "folder";
  /** POSIX-style path relative to workspace root, e.g. "notes/arch.md" */
  path: string;
  name: string;
  /** Parent folder relative path, "" for root */
  folder: string;
}

export type GitFileStatus = "added" | "modified" | "conflict" | "ignored";

export interface GitStatusSnapshot {
  isRepo: boolean;
  /** Direct file & propagated ancestor folder statuses by relative path */
  statuses: Record<string, GitFileStatus>;
  /** Folder paths ignored by git (descendants inherit "ignored") */
  ignoredDirs: string[];
  /** Untracked folder paths (descendants inherit "added") */
  untrackedDirs: string[];
}

export interface RecentWorkspace extends VaultAppearance {
  path: string;
  name: string;
  displayPath: string;
  lastOpenedAt: number;
  /** Ephemeral auto-discovered project favicon/logo data URL (computed in main process) */
  autoIconDataUrl?: string;
  /** Ephemeral custom image icon data URL when icon.kind === "image" (computed in main process) */
  customIconDataUrl?: string;
}

export interface VaultRailSnapshot {
  recent: RecentWorkspace[];
  railItems: VaultRailItem[];
}

export type PickVaultIconResult =
  | { kind: "canceled" }
  | { kind: "error"; message: string }
  | { kind: "selected"; path: string; dataUrl: string };

export interface PersistedTabState {
  /** Workspace-relative POSIX path, e.g. "notes/arch.md" */
  path: string;
  editorId: string;
  preview: boolean;
}

export interface PersistedDockSlot {
  viewIds: string[];
  activeViewId: string | null;
  open: boolean;
  width: number;
}

export interface PersistedDockLayout {
  left: PersistedDockSlot;
  right: PersistedDockSlot;
}

export type PersistedSplitDirection = "horizontal" | "vertical";

export interface PersistedEditorPaneNode {
  type: "pane";
  id: string;
  tabs: PersistedTabState[];
  activeTabPath: string | null;
  activeTabEditorId?: string;
}

export interface PersistedEditorSplitNode {
  type: "split";
  direction: PersistedSplitDirection;
  sizes: number[];
  children: PersistedEditorLayoutNode[];
}

export type PersistedEditorLayoutNode =
  PersistedEditorPaneNode | PersistedEditorSplitNode;

export interface PersistedEditorLayout {
  root: PersistedEditorLayoutNode;
  activePaneId: string | null;
}

export const MAX_PERSISTED_FILE_PROVIDERS = 300;

export interface WorkspaceSessionState {
  expandedFolders: string[];
  tabs: PersistedTabState[];
  activeTabPath: string | null;
  /** Multi-pane editor split tree (falls back to legacy flat `tabs` when absent) */
  editorLayout?: PersistedEditorLayout;
  /** Per-file remembered non-default editor providers (relPath -> editorId, LRU-ordered) */
  fileProviders?: Record<string, string>;
  /** Active scope relative folder path within this vault ("" = vault root) */
  activeScopePath?: string;
  /** Preferred scope UI presentation for this vault ("pills" or "tree") */
  scopeViewMode?: ScopeViewMode;
  /** Whether the Scopes tree section is collapsed for this vault */
  scopeTreeCollapsed?: boolean;
  layout?: PersistedDockLayout;
  /** Bottom auxiliary terminal panel layout state */
  terminal?: PersistedTerminalLayout;
}

export const EMPTY_WORKSPACE_SESSION_STATE: WorkspaceSessionState = {
  expandedFolders: [],
  tabs: [],
  activeTabPath: null,
  activeScopePath: "",
  scopeViewMode: "pills",
  scopeTreeCollapsed: false,
};

export interface WorkspaceSnapshot {
  rootPath: string;
  name: string;
  displayPath: string;
  /** Top-level entries of the workspace root (subfolders load lazily) */
  entries: WorkspaceEntry[];
  git: GitStatusSnapshot;
  settings: WorkspaceSettings;
  sessionState: WorkspaceSessionState;
  recent: RecentWorkspace[];
  railItems: VaultRailItem[];
}

export interface WorkspaceInitResult {
  workspace: WorkspaceSnapshot | null;
  recent: RecentWorkspace[];
  railItems: VaultRailItem[];
}

export interface FileStatInfo {
  size: number;
  mtimeMs: number;
}

export interface WriteFileOptions {
  expectedMtimeMs?: number;
  expectedSha256?: string;
}

export interface ListAllFilesOptions {
  /** Optional vault-relative subdirectory to restrict listing to */
  scope?: string;
  /** Include dotfiles other than blocked sensitive paths (defaults to false) */
  includeHidden?: boolean;
  /** Respect .gitignore / .ignore / .rgignore rules (defaults to true) */
  respectGitignore?: boolean;
}

export interface VaultSearchOptions {
  /** Optional vault-relative subdirectory to restrict search to */
  scope?: string;
  /** Case-sensitive match (defaults to false) */
  caseSensitive?: boolean;
  /** Match whole words only (defaults to false) */
  wholeWord?: boolean;
  /** Treat query as regular expression instead of literal text (defaults to false) */
  regex?: boolean;
  /** Include glob patterns (e.g. ["*.md", "notes/**"]) */
  includeGlobs?: string[];
  /** Exclude glob patterns (e.g. ["*.lock", "drafts/**"]) */
  excludeGlobs?: string[];
  /** Maximum total matches returned (defaults to 200) */
  maxResults?: number;
  /** Maximum matches per file (defaults to 20) */
  maxMatchesPerFile?: number;
  /** Include dotfiles other than blocked sensitive paths (defaults to false) */
  includeHidden?: boolean;
  /** Respect .gitignore / .ignore / .rgignore rules (defaults to true) */
  respectGitignore?: boolean;
  /** Optional logical stream ID so newer queries supersede older in-flight searches */
  queryId?: string;
}

export interface VaultSearchMatch {
  /** Vault-relative POSIX file path */
  path: string;
  /** 1-based line number */
  line: number;
  /** 1-based column number (UTF-16 / char offset) */
  column: number;
  /** Line snippet (trimmed/bounded for display) */
  lineText: string;
  /** 0-based start offset within `lineText` */
  matchStart: number;
  /** 0-based end offset within `lineText` */
  matchEnd: number;
}

export interface VaultSearchResult {
  query: string;
  matches: VaultSearchMatch[];
  fileCount: number;
  truncated: boolean;
  engine: "rg" | "node";
  elapsedMs?: number;
  invalidRegex?: string;
}

export const MAX_EXTERNAL_MEMORY_FILE_BYTES = 50 * 1024 * 1024;
export const MAX_EXTERNAL_MEMORY_TOTAL_BYTES = 100 * 1024 * 1024;

export interface ExternalMemoryFileInput {
  name: string;
  bytes: Uint8Array;
}

export interface ImportedExternalEntry {
  kind: "file" | "folder";
  /** Vault-relative POSIX path where the entry was written, e.g. "notes/photo (1).png" */
  path: string;
  /** Original source file or folder name */
  sourceName: string;
}

export interface SkippedExternalEntry {
  /** Source path or file name that could not be imported */
  source: string;
  reason: string;
}

export interface ImportExternalResult {
  imported: ImportedExternalEntry[];
  skipped: SkippedExternalEntry[];
}

export interface ImportExternalOptions {
  /** Allow recursively copying dropped directories (defaults to true). */
  allowDirectories?: boolean;
}

export type WorkspaceFileChangeKind = "created" | "changed" | "deleted";

export interface WorkspaceFileChange {
  /** Workspace-relative POSIX path, e.g. "notes/arch.md" */
  path: string;
  kind: WorkspaceFileChangeKind;
  /** Optional file modification timestamp (ms) when stat succeeded */
  mtimeMs?: number;
  /** Optional file byte size when stat succeeded */
  size?: number;
}

export interface WorkspaceChangeEvent {
  /** Specific relative entries changed on disk (may be empty if unknown/broad) */
  changes: WorkspaceFileChange[];
  /** True when at least one OS watcher event omitted the filename or was broad */
  hasUnknownChanges: boolean;
}

export interface CelestiteApi {
  ping: (message: string) => Promise<string>;
  getVersions: () => Promise<AppVersions>;
  getCapabilities?: () => Promise<TransportCapabilities>;
  onCloseRequested: (listener: () => void) => () => void;
  confirmCloseWindow: () => Promise<void>;
  getInitialWorkspace: () => Promise<WorkspaceInitResult>;
  pickWorkspaceFolder: () => Promise<WorkspaceSnapshot | null>;
  openWorkspace: (dirPath: string) => Promise<WorkspaceSnapshot | null>;
  closeWorkspace: () => Promise<void>;
  removeRecentWorkspace: (dirPath: string) => Promise<VaultRailSnapshot>;
  updateVaultAppearance: (
    dirPath: string,
    appearance: VaultAppearance,
  ) => Promise<VaultRailSnapshot>;
  saveVaultRailItems: (
    railItems: VaultRailItem[],
  ) => Promise<VaultRailSnapshot>;
  pickVaultIconImage: () => Promise<PickVaultIconResult>;
  getGitStatus: () => Promise<GitStatusSnapshot>;
  saveWorkspaceSettings: (settings: WorkspaceSettings) => Promise<void>;
  saveWorkspaceState: (
    rootPath: string,
    state: WorkspaceSessionState,
  ) => Promise<void>;
  saveWorkspaceStateSync: (
    rootPath: string,
    state: WorkspaceSessionState,
  ) => void;
  onWorkspaceChanged: (
    listener: (event?: WorkspaceChangeEvent) => void,
  ) => () => void;
  onGitChanged: (listener: () => void) => () => void;
  setWatchedDirs: (relDirs: string[]) => Promise<void>;
  listDir: (relFolder: string) => Promise<WorkspaceEntry[]>;
  listAllFiles?: (
    scopeOrOptions?: string | ListAllFilesOptions,
  ) => Promise<string[]>;
  searchVault?: (
    query: string,
    options?: VaultSearchOptions,
  ) => Promise<VaultSearchResult>;
  cancelSearch?: (queryId: string) => Promise<void>;
  statFile: (relPath: string) => Promise<FileStatInfo>;
  readFile: (relPath: string) => Promise<string>;
  savePastedImage: (
    rootPath: string,
    folder: string,
    mime: string,
    bytes: Uint8Array,
  ) => Promise<string>;
  getPathForFile: (file: File) => string;
  importExternalPaths: (
    rootPath: string,
    targetFolder: string,
    sourcePaths: string[],
    options?: ImportExternalOptions,
  ) => Promise<ImportExternalResult>;
  importExternalFiles: (
    rootPath: string,
    targetFolder: string,
    files: ExternalMemoryFileInput[],
  ) => Promise<ImportExternalResult>;
  writeFile: (
    relPath: string,
    content: string,
    options?: WriteFileOptions,
  ) => Promise<void>;
  createFile: (relPath: string) => Promise<void>;
  createFolder: (relPath: string) => Promise<void>;
  renameEntry: (oldRelPath: string, newRelPath: string) => Promise<void>;
  deleteEntry: (relPath: string) => Promise<void>;
  openExternal: (relPath: string) => Promise<void>;
  revealInFileManager: (relPath: string) => Promise<void>;
  lsp: {
    listStatus: () => Promise<LspServerStatus[]>;
    ensureStarted: (serverId: string) => Promise<LspServerStatus>;
    request: (
      serverId: string,
      method: string,
      params?: unknown,
    ) => Promise<unknown>;
    notify: (
      serverId: string,
      method: string,
      params?: unknown,
    ) => Promise<void>;
    restart: (serverId: string) => Promise<LspServerStatus>;
    stop: (serverId: string) => Promise<void>;
    getLogs: (serverId?: string) => Promise<LspLogEntry[]>;
    clearLogs: (serverId?: string) => Promise<void>;
    onNotification: (
      listener: (event: LspNotificationEvent) => void,
    ) => () => void;
    onStatusChanged: (
      listener: (status: LspServerStatus) => void,
    ) => () => void;
    onLog: (listener: (entry: LspLogEntry) => void) => () => void;
  };
  terminal: {
    create: (options?: TerminalCreateOptions) => Promise<TerminalSessionInfo>;
    list: () => Promise<TerminalSessionInfo[]>;
    write: (sessionId: string, data: string) => void;
    resize: (sessionId: string, cols: number, rows: number) => void;
    ack: (sessionId: string, bytes: number) => void;
    kill: (sessionId: string) => Promise<void>;
    killAll: () => Promise<void>;
    onData: (listener: (event: TerminalDataEvent) => void) => () => void;
    onExit: (listener: (event: TerminalExitEvent) => void) => () => void;
    onHostStatus: (
      listener: (status: TerminalHostStatusEvent) => void,
    ) => () => void;
  };
  orca: {
    getStatus: () => Promise<OrcaStatusResult>;
    resolveBot: (botName: string) => Promise<OrcaBotResolution>;
    listSessions: (
      botName: string,
      vaultRoot: string,
    ) => Promise<OrcaSessionRecord[]>;
    listBotChats: (botName: string) => Promise<OrcaBotChatSummary[]>;
    listAllBotChats: () => Promise<OrcaAllBotChatItem[]>;
    listPinnedChats: (vaultRoot: string) => Promise<OrcaVaultPinsState>;
    addPinnedChat: (
      vaultRoot: string,
      input: OrcaAddPinnedChatInput,
    ) => Promise<OrcaVaultPinsState>;
    removePinnedChat: (
      vaultRoot: string,
      botName: string,
      sessionId: string,
    ) => Promise<OrcaVaultPinsState>;
    setActivePinnedChat: (
      vaultRoot: string,
      activeChat: OrcaActiveChatPointer | null,
    ) => Promise<OrcaVaultPinsState>;
    listBotWork: (botName: string) => Promise<OrcaBotWorkItem[]>;
    getLastSelectedSession: (
      botName: string,
      vaultRoot: string,
    ) => Promise<string | null>;
    setLastSelectedSession: (
      botName: string,
      vaultRoot: string,
      sessionId: string | null,
    ) => Promise<void>;
    createSession: (
      botName: string,
      vaultRoot: string,
      title?: string,
    ) => Promise<OrcaSessionRecord>;
    deleteLocalSession: (sessionId: string) => Promise<void>;
    readSession: (
      sessionId: string,
      limit?: number,
    ) => Promise<OrcaReadSessionResult>;
    sendMessage: (
      sessionId: string,
      text: string,
      options?: OrcaSendOptions,
    ) => Promise<OrcaSendResult>;
    ensureChatOpen: (botName: string, sessionId: string) => Promise<void>;
    openInOrca: (botName: string, sessionId: string) => Promise<void>;
    saveAttachment: (
      input: OrcaSaveAttachmentInput,
    ) => Promise<OrcaSavedAttachment>;
    pickImageAttachments: () => Promise<OrcaSavedAttachment[]>;
    registerMcpBridge: (botName: string) => Promise<OrcaMcpRegistrationResult>;
    unregisterMcpBridge: (
      botName: string,
    ) => Promise<OrcaMcpRegistrationResult>;
    onTurnUpdate: (
      listener: (event: OrcaTurnUpdateEvent) => void,
    ) => () => void;
    listCards: (vaultRoot?: string) => Promise<OrcaNotistCardRecord[]>;
    getCard: (cardId: string) => Promise<OrcaNotistCardRecord | null>;
    onCardCreated: (
      listener: (card: OrcaNotistCardRecord) => void,
    ) => () => void;
    onMcpContextRequest: (listener: (requestId: string) => void) => () => void;
    sendMcpContextResponse: (
      requestId: string,
      data: McpRendererContextResponse,
    ) => void;
    onMcpReadBufferRequest: (
      listener: (req: { requestId: string; relPath: string }) => void,
    ) => () => void;
    sendMcpReadBufferResponse: (
      requestId: string,
      data: McpRendererReadBufferResponse,
    ) => void;
    onMcpNavigate: (listener: (req: McpNavigateRequest) => void) => () => void;
  };
  remote?: {
    listVaults: () => Promise<RemoteVaultProfile[]>;
    saveVault: (input: SaveRemoteVaultInput) => Promise<RemoteVaultProfile>;
    removeVault: (id: string) => Promise<RemoteVaultProfile[]>;
    testConnection: (
      input: TestRemoteConnectionInput,
    ) => Promise<RemoteConnectionTestResult>;
    connectVault: (id: string) => Promise<RemoteConnectResult>;
    disconnectVault: () => Promise<void>;
  };
}
