import type { TransportCapabilities } from "./capabilities";
import type { WorkspaceChangeEvent, WorkspaceSettings } from "./ipc";
import type { LspLogEntry, LspNotificationEvent, LspServerStatus } from "./lsp";
import type { OrcaNotistCardRecord, OrcaTurnUpdateEvent } from "./orca";
import type {
  TerminalCreateOptions,
  TerminalDataEvent,
  TerminalExitEvent,
  TerminalHostStatusEvent,
  TerminalSessionInfo,
} from "./terminal";

export const REMOTE_WS_PATH = "/api/ws";

// ---------------------------------------------------------------------------
// HTTP File Read/Write & Optimistic Locking Contracts
// ---------------------------------------------------------------------------

export interface RemoteFileReadResponse {
  path: string;
  content: string;
  mtimeMs: number;
  sha256: string;
  size: number;
}

export interface RemoteFileWriteRequest {
  path: string;
  content: string;
  expectedMtimeMs?: number;
  expectedSha256?: string;
}

export interface RemoteFileWriteResponse {
  mtimeMs: number;
  sha256: string;
  size: number;
}

export interface RemoteFileConflictResponse {
  code: "conflict";
  error: string;
  currentMtimeMs: number;
  currentSha256: string;
  currentContent: string;
}

export interface RemotePasteImageRequest {
  folder?: string;
  mime: string;
  base64: string;
}

export interface RemotePasteImageResponse {
  path: string;
}

export interface RemoteImportFileEntry {
  name: string;
  base64: string;
}

export interface RemoteImportFilesRequest {
  targetFolder?: string;
  files: RemoteImportFileEntry[];
}

export interface RemoteWorkspaceSettingsRequest {
  settings: WorkspaceSettings;
}

// ---------------------------------------------------------------------------
// Bidirectional WebSocket Multiplexed Frame Protocol (/api/ws)
// ---------------------------------------------------------------------------

export interface RemoteWsMethodMap {
  "watch.setDirs": {
    params: { dirs: string[] };
    result: { count: number };
  };
  "lsp.listStatus": {
    params: Record<string, never> | undefined;
    result: LspServerStatus[];
  };
  "lsp.ensureStarted": {
    params: { serverId: string };
    result: LspServerStatus;
  };
  "lsp.request": {
    params: { serverId: string; method: string; params?: unknown };
    result: unknown;
  };
  "lsp.notify": {
    params: { serverId: string; method: string; params?: unknown };
    result: { ok: true };
  };
  "lsp.restart": {
    params: { serverId: string };
    result: LspServerStatus;
  };
  "lsp.stop": {
    params: { serverId: string };
    result: { ok: true };
  };
  "lsp.getLogs": {
    params: { serverId?: string } | undefined;
    result: LspLogEntry[];
  };
  "lsp.clearLogs": {
    params: { serverId?: string } | undefined;
    result: { ok: true };
  };
  "terminal.create": {
    params: TerminalCreateOptions | undefined;
    result: TerminalSessionInfo;
  };
  "terminal.list": {
    params: Record<string, never> | undefined;
    result: TerminalSessionInfo[];
  };
  "terminal.write": {
    params: { sessionId: string; data: string };
    result: { ok: true };
  };
  "terminal.resize": {
    params: { sessionId: string; cols: number; rows: number };
    result: { ok: true };
  };
  "terminal.ack": {
    params: { sessionId: string; bytes: number };
    result: { ok: true };
  };
  "terminal.kill": {
    params: { sessionId: string };
    result: { ok: true };
  };
  "terminal.killAll": {
    params: Record<string, never> | undefined;
    result: { ok: true };
  };
}

export type RemoteWsMethod = keyof RemoteWsMethodMap;

export interface RemoteWsEventMap {
  "ws:hello": {
    clientId: string;
    virtualRoot: string;
    virtualUriPrefix: string;
    capabilities: TransportCapabilities;
  };
  "workspace:changed": WorkspaceChangeEvent;
  "workspace:git-changed": { ts: number };
  "lsp:status": LspServerStatus;
  "lsp:notification": LspNotificationEvent;
  "lsp:log": LspLogEntry;
  "orca:turn-update": OrcaTurnUpdateEvent;
  "orca:card-created": OrcaNotistCardRecord;
  "terminal:data": TerminalDataEvent;
  "terminal:exit": TerminalExitEvent;
  "terminal:host-status": TerminalHostStatusEvent;
}

export type RemoteWsEventName = keyof RemoteWsEventMap;

export interface WsRequestFrame<M extends RemoteWsMethod = RemoteWsMethod> {
  type: "req";
  id: string;
  method: M;
  params?: RemoteWsMethodMap[M]["params"];
}

export interface WsResponseError {
  code: string;
  message: string;
  statusCode?: number;
  data?: unknown;
}

export interface WsResponseFrame<TResult = unknown> {
  type: "res";
  id: string;
  ok: boolean;
  result?: TResult;
  error?: WsResponseError;
}

export interface WsEventFrame<E extends RemoteWsEventName = RemoteWsEventName> {
  type: "event";
  event: E;
  payload: RemoteWsEventMap[E];
}

export interface WsPingFrame {
  type: "ping";
  ts?: number;
}

export interface WsPongFrame {
  type: "pong";
  ts: number;
}

export type ClientToServerWsFrame = WsRequestFrame | WsPingFrame | WsPongFrame;

export type ServerToClientWsFrame =
  WsResponseFrame | WsEventFrame | WsPingFrame | WsPongFrame;
