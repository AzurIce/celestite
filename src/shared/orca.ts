export interface OrcaBotSummary {
  name: string;
  id?: string;
  agent?: string;
  host?: string;
  online?: boolean;
}

export type OrcaBridgeConnectionState =
  "ready" | "not_running" | "cli_missing" | "error";

export type OrcaConnectionState = "connecting" | OrcaBridgeConnectionState;

export interface OrcaStatusResult {
  state?: OrcaBridgeConnectionState;
  available: boolean;
  running: boolean;
  cliCommand: string | null;
  bots: OrcaBotSummary[];
  defaultBot: string;
  error?: string;
}

export interface OrcaBotResolution {
  botName: string;
  agent: string;
  workspace: string;
  mcpRegistered: boolean;
  mcpDetail?: string;
  mcpMatchesCurrentBridge: boolean;
  problems?: Record<string, unknown>;
}

export interface OrcaSessionRecord {
  sessionId: string;
  botName: string;
  vaultRoot: string;
  title: string;
  createdAt: number;
  updatedAt: number;
}

export interface OrcaBotChatSummary {
  id: string;
  title: string;
  lastActivityAt: number;
  lastAsked?: string | null;
  lastSaid?: string | null;
  home: boolean;
  closed: boolean;
  working?: boolean;
}

export interface OrcaPinnedChat {
  botName: string;
  sessionId: string;
  title?: string;
  addedAt: number;
}

export interface OrcaActiveChatPointer {
  botName: string;
  sessionId: string;
}

export interface OrcaVaultPinsState {
  vaultRoot: string;
  pinnedChats: OrcaPinnedChat[];
  activeChat: OrcaActiveChatPointer | null;
}

export interface OrcaAddPinnedChatInput {
  botName: string;
  sessionId: string;
  title?: string;
  activate?: boolean;
}

export interface OrcaAllBotChatItem {
  botName: string;
  sessionId: string;
  title: string;
  updatedAt: number;
  isHome: boolean;
  isWorking: boolean;
  lastAsked?: string | null;
  lastSaid?: string | null;
  closed?: boolean;
}

export interface OrcaBotWorkSource {
  source?: string;
  title?: string;
}

export interface OrcaBotWorkItem {
  id: string;
  botName: string;
  title: string;
  agent?: string;
  state: string;
  dispatchId?: string;
  workspace?: string;
  server?: string | null;
  pr?: string | null;
  startedAt: number;
  source?: OrcaBotWorkSource;
}

export const MAX_ORCA_ATTACHMENT_BYTES = 20 * 1024 * 1024;

export const ORCA_ATTACHMENT_MIME_TO_EXT: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
};

export interface OrcaSaveAttachmentInput {
  mime: string;
  bytes: Uint8Array;
  name?: string;
}

export interface OrcaSavedAttachment {
  id: string;
  path: string;
  filename: string;
  mime: string;
  size: number;
  previewUrl: string;
}

export interface OrcaNotistCardRecord {
  cardId: string;
  title?: string;
  source: string;
  relPath: string;
  vaultRoot: string;
  createdAt: number;
  sessionId?: string;
  turnIndex?: number;
  requiredComponents?: string[];
}

export interface OrcaMessageCardSlot {
  cardId?: string;
  toolName: string;
  state: string;
  turnIndex: number;
  ordinalInSession: number;
}

export interface OrcaChatMessage {
  id: string;
  role: "user" | "assistant" | "system";
  text: string;
  timestamp?: number;
  rawKind?: string;
  turnIndex?: number;
  renderCardSlots?: OrcaMessageCardSlot[];
}

export interface OrcaToolActivity {
  name: string;
  state: string;
  detail?: string;
}

export interface OrcaReadSessionResult {
  sessionId: string;
  state: string;
  messages: OrcaChatMessage[];
  activeTools: OrcaToolActivity[];
  stageSummary?: string;
  trailingCardSlots?: OrcaMessageCardSlot[];
  limited: boolean;
}

export interface OrcaSendOptions {
  now?: boolean;
  botName?: string;
  ensureOpen?: boolean;
}

export interface OrcaSendResult {
  sessionId: string;
  requestId?: string;
  queued?: boolean;
  state?: string;
}

export interface OrcaTurnUpdateEvent {
  sessionId: string;
  botName?: string;
  phase: "working" | "done" | "error" | "timed_out";
  state?: string;
  activeTools?: OrcaToolActivity[];
  stageSummary?: string;
  messages?: OrcaChatMessage[];
  trailingCardSlots?: OrcaMessageCardSlot[];
  error?: string;
  chatUnavailable?: boolean;
}

export interface OrcaMcpRegistrationResult {
  ok: boolean;
  registered: boolean;
  toolName: string;
  command: string;
  message?: string;
}

export interface EditorSelectionRange {
  /** 1-based start line */
  startLine: number;
  /** 1-based start column */
  startColumn: number;
  /** 1-based end line */
  endLine: number;
  /** 1-based end column */
  endColumn: number;
  text: string;
  isEmpty: boolean;
}

export interface ActiveEditorSnapshot {
  docId: string | null;
  relPath: string | null;
  virtualUri?: string | null;
  language: string | null;
  dirty: boolean;
  readOnly: boolean;
  cursor: { line: number; column: number } | null;
  selections: EditorSelectionRange[];
  totalLines: number;
  updatedAt: number;
}

export interface McpOpenTabSummary {
  tabId: string;
  paneId: string;
  active: boolean;
  relPath: string;
  virtualUri?: string;
  dirty: boolean;
  readOnly: boolean;
  editorId: string;
}

export interface McpRendererContextResponse {
  vaultRoot: string | null;
  activeScope: string;
  activePaneId: string | null;
  activeEditor: ActiveEditorSnapshot | null;
  openTabs: McpOpenTabSummary[];
  activeOrcaSessionId?: string | null;
  activeOrcaTurnIndex?: number;
}

export interface McpRendererReadBufferResponse {
  found: boolean;
  relPath: string;
  content?: string;
  savedContent?: string;
  dirty?: boolean;
  readOnly?: boolean;
  virtualUri?: string;
}

export interface McpNavigateRequest {
  relPath?: string;
  virtualUri?: string;
  /** 1-based line number */
  line: number;
  /** 1-based column / character offset (default 1) */
  character?: number;
}
