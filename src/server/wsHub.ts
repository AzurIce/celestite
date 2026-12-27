import { createHash, randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import type { LspManager } from "../core/lsp";
import {
  rewriteClientToHostLspPayload,
  rewriteHostToClientLspPayload,
  VIRTUAL_VAULT_PATH_PREFIX,
  VIRTUAL_VAULT_URI_PREFIX,
} from "../core/lspUriRewrite";
import {
  ForbiddenPathError,
  ReadOnlyWorkspaceError,
} from "../core/pathSecurity";
import type { TerminalManager, TerminalSessionSink } from "../core/terminal";
import { resolveInsideRoot } from "../core/workspaceCore";
import type { TransportCapabilities } from "../shared/capabilities";
import type { WorkspaceChangeEvent } from "../shared/ipc";
import type {
  LspLogEntry,
  LspNotificationEvent,
  LspServerStatus,
} from "../shared/lsp";
import type { OrcaNotistCardRecord, OrcaTurnUpdateEvent } from "../shared/orca";
import type {
  RemoteWsEventMap,
  RemoteWsEventName,
  ServerToClientWsFrame,
  WsResponseError,
} from "../shared/remoteProtocol";
import type {
  TerminalCreateOptions,
  TerminalSessionInfo,
} from "../shared/terminal";
import type { ServerAuthManager } from "./auth";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const MAX_WS_MESSAGE_BYTES = 16 * 1024 * 1024;
const DEFAULT_HEARTBEAT_MS = 25_000;

const OPCODE_CONTINUATION = 0x0;
const OPCODE_TEXT = 0x1;
const OPCODE_BINARY = 0x2;
const OPCODE_CLOSE = 0x8;
const OPCODE_PING = 0x9;
const OPCODE_PONG = 0xa;

export const READ_ONLY_WS_LSP_METHODS = new Set([
  "notist/evaluateDocument",
  "notist/renderDocument",
  "notist/inspectDocument",
  "notist/readPackageAsset",
  "notist/readVirtualDocument",
  "notist/evalWidgets",
  "notist/editorDecor",
  "textDocument/documentSymbol",
  "workspace/symbol",
  "textDocument/definition",
  "textDocument/hover",
  "textDocument/references",
]);

class WsRpcError extends Error {
  readonly code: string;
  readonly statusCode: number;
  readonly data?: unknown;

  constructor(code: string, message: string, statusCode = 400, data?: unknown) {
    super(message);
    this.name = "WsRpcError";
    this.code = code;
    this.statusCode = statusCode;
    this.data = data;
  }
}

function encodeWsFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length;
  let header: Buffer;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return len === 0 ? header : Buffer.concat([header, payload]);
}

function httpStatusText(code: number): string {
  switch (code) {
    case 400:
      return "Bad Request";
    case 401:
      return "Unauthorized";
    case 403:
      return "Forbidden";
    case 404:
      return "Not Found";
    default:
      return "Error";
  }
}

function rejectUpgrade(
  socket: Duplex,
  statusCode: number,
  message: string,
): void {
  const body = JSON.stringify({ error: message });
  const response =
    `HTTP/1.1 ${statusCode} ${httpStatusText(statusCode)}\r\n` +
    `Content-Type: application/json; charset=utf-8\r\n` +
    `Content-Length: ${Buffer.byteLength(body)}\r\n` +
    `Connection: close\r\n\r\n` +
    body;
  try {
    socket.write(response);
  } catch {
    // ignore
  }
  try {
    socket.destroy();
  } catch {
    // ignore
  }
}

function sanitizeIncomingAssetBaseUrls(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeIncomingAssetBaseUrls(item));
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (k === "assetBaseUrl" && typeof v === "string") {
        const trimmed = v.trim();
        out[k] =
          trimmed.startsWith("/") ||
          trimmed.startsWith("http://") ||
          trimmed.startsWith("https://")
            ? trimmed
            : "/api/files/";
      } else {
        out[k] = sanitizeIncomingAssetBaseUrls(v);
      }
    }
    return out;
  }
  return value;
}

function sanitizeLspStatusForRemote(status: LspServerStatus): LspServerStatus {
  return {
    serverId: status.serverId,
    name: status.name,
    state: status.state,
    command: status.serverId,
    ...(status.serverInfo ? { serverInfo: status.serverInfo } : {}),
    ...(status.positionEncoding
      ? { positionEncoding: status.positionEncoding }
      : {}),
    ...(status.positionEncodingExplicit !== undefined
      ? { positionEncodingExplicit: status.positionEncodingExplicit }
      : {}),
    ...(status.initDurationMs !== undefined
      ? { initDurationMs: status.initDurationMs }
      : {}),
    ...(status.capabilities ? { capabilities: status.capabilities } : {}),
    ...(status.message ? { message: status.message } : {}),
  };
}

function extractDocumentUriFromParams(params: unknown): string | null {
  if (!params || typeof params !== "object") return null;
  const rec = params as Record<string, unknown>;
  const td = rec.textDocument;
  if (td && typeof td === "object") {
    const uri = (td as Record<string, unknown>).uri;
    if (typeof uri === "string" && uri) return uri;
  }
  if (typeof rec.uri === "string" && rec.uri) {
    return rec.uri;
  }
  return null;
}

class WsClientConnection {
  readonly id: string;
  readonly clientId: string;
  readonly watchKey: string;
  readonly terminalClientId: string;
  readonly socket: Duplex;
  closed = false;
  lastActivityAt = Date.now();

  private rxBuffer: Buffer = Buffer.alloc(0);
  private fragmentedOpcode: number | null = null;
  private fragmentedChunks: Buffer[] = [];
  private fragmentedLength = 0;

  constructor(
    socket: Duplex,
    clientId: string,
    private readonly onTextMessage: (text: string) => void,
    private readonly onClosed: () => void,
  ) {
    this.id = randomUUID();
    this.clientId = clientId;
    this.watchKey = `ws:${this.id}`;
    this.terminalClientId = `ws:${this.id}`;
    this.socket = socket;

    if ("setNoDelay" in socket && typeof socket.setNoDelay === "function") {
      try {
        (
          socket as unknown as { setNoDelay: (noDelay?: boolean) => void }
        ).setNoDelay(true);
      } catch {
        // ignore
      }
    }

    socket.on("data", (chunk: Buffer | string) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      this.pushBytes(buf);
    });
    socket.on("close", () => this.markClosed());
    socket.on("end", () => this.markClosed());
    socket.on("error", () => this.markClosed());
  }

  pushBytes(chunk: Buffer): void {
    if (this.closed || chunk.length === 0) return;
    this.lastActivityAt = Date.now();
    this.rxBuffer =
      this.rxBuffer.length === 0
        ? chunk
        : Buffer.concat([this.rxBuffer, chunk]);
    this.drainFrames();
  }

  private drainFrames(): void {
    while (!this.closed && this.rxBuffer.length >= 2) {
      const b0 = this.rxBuffer[0]!;
      const b1 = this.rxBuffer[1]!;
      const fin = (b0 & 0x80) !== 0;
      const rsv = b0 & 0x70;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (rsv !== 0) {
        this.closeWithCode(1002, "Unsupported RSV bits");
        return;
      }
      if (!masked) {
        // RFC 6455 §5.1: client-to-server frames MUST be masked
        this.closeWithCode(1002, "Client frames must be masked");
        return;
      }

      if (payloadLen === 126) {
        if (this.rxBuffer.length < 4) return;
        payloadLen = this.rxBuffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (this.rxBuffer.length < 10) return;
        const bigLen = this.rxBuffer.readBigUInt64BE(2);
        if (bigLen > BigInt(MAX_WS_MESSAGE_BYTES)) {
          this.closeWithCode(1009, "Message too large");
          return;
        }
        payloadLen = Number(bigLen);
        offset = 10;
      }

      if (payloadLen > MAX_WS_MESSAGE_BYTES) {
        this.closeWithCode(1009, "Message too large");
        return;
      }

      const frameTotalLen = offset + 4 + payloadLen;
      if (this.rxBuffer.length < frameTotalLen) {
        return;
      }

      const maskKey = this.rxBuffer.subarray(offset, offset + 4);
      const maskedPayload = this.rxBuffer.subarray(
        offset + 4,
        offset + 4 + payloadLen,
      );
      this.rxBuffer = this.rxBuffer.subarray(frameTotalLen);

      const payload = Buffer.allocUnsafe(payloadLen);
      for (let i = 0; i < payloadLen; i++) {
        payload[i] = maskedPayload[i]! ^ maskKey[i & 3]!;
      }

      // Control frames (0x8..0xF) must not be fragmented
      if ((opcode & 0x08) !== 0) {
        if (!fin || payloadLen > 125) {
          this.closeWithCode(1002, "Invalid control frame");
          return;
        }
        if (opcode === OPCODE_CLOSE) {
          this.sendRawFrame(OPCODE_CLOSE, payload.subarray(0, 2));
          this.destroySocket();
          return;
        }
        if (opcode === OPCODE_PING) {
          this.sendRawFrame(OPCODE_PONG, payload);
          continue;
        }
        if (opcode === OPCODE_PONG) {
          this.lastActivityAt = Date.now();
          continue;
        }
        continue;
      }

      // Data frames
      if (opcode === OPCODE_CONTINUATION) {
        if (this.fragmentedOpcode === null) {
          this.closeWithCode(1002, "Unexpected continuation frame");
          return;
        }
        this.fragmentedLength += payload.length;
        if (this.fragmentedLength > MAX_WS_MESSAGE_BYTES) {
          this.closeWithCode(1009, "Message too large");
          return;
        }
        this.fragmentedChunks.push(payload);
        if (fin) {
          const assembled = Buffer.concat(this.fragmentedChunks);
          const origOpcode = this.fragmentedOpcode;
          this.fragmentedOpcode = null;
          this.fragmentedChunks = [];
          this.fragmentedLength = 0;
          this.dispatchDataFrame(origOpcode, assembled);
        }
      } else if (opcode === OPCODE_TEXT || opcode === OPCODE_BINARY) {
        if (this.fragmentedOpcode !== null) {
          this.closeWithCode(1002, "Interleaved data frame");
          return;
        }
        if (fin) {
          this.dispatchDataFrame(opcode, payload);
        } else {
          this.fragmentedOpcode = opcode;
          this.fragmentedChunks = [payload];
          this.fragmentedLength = payload.length;
        }
      } else {
        this.closeWithCode(1003, "Unsupported opcode");
        return;
      }
    }
  }

  private dispatchDataFrame(opcode: number, payload: Buffer): void {
    if (opcode !== OPCODE_TEXT) {
      this.closeWithCode(1003, "Only UTF-8 JSON text frames are supported");
      return;
    }
    this.onTextMessage(payload.toString("utf8"));
  }

  sendJson(frame: ServerToClientWsFrame): void {
    if (this.closed) return;
    const text = JSON.stringify(frame);
    this.sendRawFrame(OPCODE_TEXT, Buffer.from(text, "utf8"));
  }

  sendProtocolPing(): void {
    if (this.closed) return;
    this.sendRawFrame(OPCODE_PING, Buffer.alloc(0));
  }

  private sendRawFrame(opcode: number, payload: Buffer): void {
    if (this.closed) return;
    try {
      this.socket.write(encodeWsFrame(opcode, payload));
    } catch {
      this.markClosed();
    }
  }

  closeWithCode(code = 1000, reason = ""): void {
    if (this.closed) return;
    const reasonBuf = Buffer.from(reason.slice(0, 120), "utf8");
    const payload = Buffer.allocUnsafe(2 + reasonBuf.length);
    payload.writeUInt16BE(code, 0);
    reasonBuf.copy(payload, 2);
    this.sendRawFrame(OPCODE_CLOSE, payload);
    this.destroySocket();
  }

  private destroySocket(): void {
    this.markClosed();
    try {
      this.socket.end();
    } catch {
      // ignore
    }
    try {
      this.socket.destroy();
    } catch {
      // ignore
    }
  }

  private markClosed(): void {
    if (this.closed) return;
    this.closed = true;
    this.rxBuffer = Buffer.alloc(0);
    this.fragmentedChunks = [];
    this.onClosed();
  }
}

export interface WsHubOptions {
  auth: ServerAuthManager;
  rootRealPath: string;
  readOnly: boolean;
  capabilities: TransportCapabilities;
  lspManager: LspManager;
  terminalManager?: TerminalManager;
  setClientWatchedDirs: (
    clientId: string,
    dirs: readonly string[],
  ) => Promise<string[]>;
  removeClientWatchedDirs: (clientId: string) => Promise<string[]>;
  heartbeatMs?: number;
}

/**
 * Bidirectional multiplexed WebSocket hub mounted on `/api/ws`.
 *
 * - Enforces full HTTP authentication on upgrade handshake
 * - Rewrites all LSP JSON-RPC params/results/notifications through `lspUriRewrite`
 * - Tracks per-connection watched directories, open LSP documents, and terminal sessions
 * - Cleans up all per-connection resources gracefully on disconnect
 */
export class WsHub {
  private readonly auth: ServerAuthManager;
  private readonly rootRealPath: string;
  private readonly readOnly: boolean;
  private readonly capabilities: TransportCapabilities;
  private readonly lspManager: LspManager;
  private readonly terminalManager?: TerminalManager;
  private readonly setClientWatchedDirsFn: WsHubOptions["setClientWatchedDirs"];
  private readonly removeClientWatchedDirsFn: WsHubOptions["removeClientWatchedDirs"];

  private readonly connections = new Set<WsClientConnection>();
  /** conn.id -> serverId -> Set<hostFileUri> */
  private readonly openDocsByConn = new Map<string, Map<string, Set<string>>>();
  /** `${serverId}\0${hostFileUri}` -> open connection count */
  private readonly docRefCounts = new Map<string, number>();
  private readonly heartbeatTimer: ReturnType<typeof setInterval>;

  constructor(options: WsHubOptions) {
    this.auth = options.auth;
    this.rootRealPath = options.rootRealPath;
    this.readOnly = options.readOnly;
    this.capabilities = options.capabilities;
    this.lspManager = options.lspManager;
    this.terminalManager = options.terminalManager;
    this.setClientWatchedDirsFn = options.setClientWatchedDirs;
    this.removeClientWatchedDirsFn = options.removeClientWatchedDirs;

    const heartbeatMs = options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;
    this.heartbeatTimer = setInterval(() => {
      for (const conn of Array.from(this.connections)) {
        conn.sendProtocolPing();
      }
    }, heartbeatMs);
    this.heartbeatTimer.unref?.();
  }

  getConnectionCount(): number {
    return this.connections.size;
  }

  getTrackedOpenDocumentCount(): number {
    return this.docRefCounts.size;
  }

  async handleUpgrade(
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
  ): Promise<void> {
    const url = new URL(
      req.url ?? "/",
      `http://${req.headers.host ?? "localhost"}`,
    );
    if (url.pathname !== "/api/ws") {
      rejectUpgrade(socket, 404, "WebSocket route not found");
      return;
    }

    const upgradeHdr = req.headers.upgrade;
    const wsKey = req.headers["sec-websocket-key"];
    if (
      typeof upgradeHdr !== "string" ||
      upgradeHdr.toLowerCase() !== "websocket" ||
      typeof wsKey !== "string" ||
      !wsKey.trim()
    ) {
      rejectUpgrade(socket, 400, "Invalid WebSocket upgrade headers");
      return;
    }

    const authCheck = await this.auth.authenticate(req);
    if (!authCheck.authenticated) {
      rejectUpgrade(
        socket,
        authCheck.statusCode ?? 401,
        authCheck.error ?? "Unauthorized",
      );
      return;
    }

    const acceptKey = createHash("sha1")
      .update(`${wsKey.trim()}${WS_GUID}`)
      .digest("base64");

    const responseHeaders =
      "HTTP/1.1 101 Switching Protocols\r\n" +
      "Upgrade: websocket\r\n" +
      "Connection: Upgrade\r\n" +
      `Sec-WebSocket-Accept: ${acceptKey}\r\n\r\n`;

    try {
      socket.write(responseHeaders);
    } catch {
      try {
        socket.destroy();
      } catch {
        // ignore
      }
      return;
    }

    const clientId =
      url.searchParams.get("clientId")?.trim() || `ws-${randomUUID()}`;

    const conn = new WsClientConnection(
      socket,
      clientId,
      (text) => {
        void this.handleClientMessage(conn, text);
      },
      () => {
        void this.handleClientDisconnect(conn);
      },
    );
    this.connections.add(conn);

    conn.sendJson({
      type: "event",
      event: "ws:hello",
      payload: {
        clientId: conn.clientId,
        virtualRoot: VIRTUAL_VAULT_PATH_PREFIX,
        virtualUriPrefix: VIRTUAL_VAULT_URI_PREFIX,
        capabilities: this.capabilities,
      },
    });

    if (head && head.length > 0) {
      conn.pushBytes(head);
    }
  }

  private async handleClientDisconnect(
    conn: WsClientConnection,
  ): Promise<void> {
    if (!this.connections.delete(conn)) return;

    // 1. Release this connection's watched directories
    await this.removeClientWatchedDirsFn(conn.watchKey).catch(() => undefined);

    // 2. Clean up any open LSP documents owned by this connection
    const connServers = this.openDocsByConn.get(conn.id);
    if (connServers) {
      this.openDocsByConn.delete(conn.id);
      for (const [serverId, uris] of connServers) {
        for (const hostUri of uris) {
          const refKey = `${serverId}\0${hostUri}`;
          const nextCount = (this.docRefCounts.get(refKey) ?? 1) - 1;
          if (nextCount <= 0) {
            this.docRefCounts.delete(refKey);
            await this.lspManager
              .notify(serverId, "textDocument/didClose", {
                textDocument: { uri: hostUri },
              })
              .catch(() => undefined);
          } else {
            this.docRefCounts.set(refKey, nextCount);
          }
        }
      }
    }

    // 3. Kill any PTY sessions owned by this connection
    if (this.terminalManager) {
      await this.terminalManager
        .killAll(conn.terminalClientId)
        .catch(() => undefined);
    }
  }

  private createTerminalSink(conn: WsClientConnection): TerminalSessionSink {
    return {
      clientId: conn.terminalClientId,
      isAlive: () => !conn.closed,
      sendData: (event) => {
        conn.sendJson({
          type: "event",
          event: "terminal:data",
          payload: event,
        });
      },
      sendExit: (event) => {
        conn.sendJson({
          type: "event",
          event: "terminal:exit",
          payload: event,
        });
      },
      sendHostStatus: (status) => {
        conn.sendJson({
          type: "event",
          event: "terminal:host-status",
          payload: status,
        });
      },
    };
  }

  private sanitizeTerminalSessionInfo(
    info: TerminalSessionInfo,
  ): TerminalSessionInfo {
    return rewriteHostToClientLspPayload(info, this.rootRealPath);
  }

  private trackDocumentOpen(
    conn: WsClientConnection,
    serverId: string,
    hostUri: string,
  ): void {
    let connServers = this.openDocsByConn.get(conn.id);
    if (!connServers) {
      connServers = new Map();
      this.openDocsByConn.set(conn.id, connServers);
    }
    let uris = connServers.get(serverId);
    if (!uris) {
      uris = new Set();
      connServers.set(serverId, uris);
    }
    if (!uris.has(hostUri)) {
      uris.add(hostUri);
      const refKey = `${serverId}\0${hostUri}`;
      this.docRefCounts.set(refKey, (this.docRefCounts.get(refKey) ?? 0) + 1);
    }
  }

  /**
   * Removes `(serverId, hostUri)` from this connection's open-doc table.
   * Returns true if `didClose` should be forwarded to the underlying LSP server
   * (i.e. no other connected client still holds this document open).
   */
  private trackDocumentClose(
    conn: WsClientConnection,
    serverId: string,
    hostUri: string,
  ): boolean {
    const connServers = this.openDocsByConn.get(conn.id);
    const uris = connServers?.get(serverId);
    if (!uris || !uris.delete(hostUri)) {
      const refKey = `${serverId}\0${hostUri}`;
      return (this.docRefCounts.get(refKey) ?? 0) === 0;
    }
    if (uris.size === 0) {
      connServers?.delete(serverId);
    }
    const refKey = `${serverId}\0${hostUri}`;
    const nextCount = (this.docRefCounts.get(refKey) ?? 1) - 1;
    if (nextCount <= 0) {
      this.docRefCounts.delete(refKey);
      return true;
    }
    this.docRefCounts.set(refKey, nextCount);
    return false;
  }

  private async handleClientMessage(
    conn: WsClientConnection,
    rawText: string,
  ): Promise<void> {
    let frame: Record<string, unknown>;
    try {
      const parsed = JSON.parse(rawText);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return;
      }
      frame = parsed as Record<string, unknown>;
    } catch {
      return;
    }

    if (frame.type === "ping") {
      conn.sendJson({ type: "pong", ts: Date.now() });
      return;
    }
    if (frame.type === "pong") {
      conn.lastActivityAt = Date.now();
      return;
    }

    if (frame.type !== "req") {
      return;
    }

    const id = typeof frame.id === "string" ? frame.id : String(frame.id ?? "");
    const method = typeof frame.method === "string" ? frame.method : "";
    const params =
      frame.params && typeof frame.params === "object"
        ? (frame.params as Record<string, unknown>)
        : {};

    if (!id || !method) {
      if (id) {
        conn.sendJson({
          type: "res",
          id,
          ok: false,
          error: {
            code: "bad_request",
            statusCode: 400,
            message: "Missing request id or method",
          },
        });
      }
      return;
    }

    try {
      const result = await this.dispatchRequest(conn, method, params);
      conn.sendJson({
        type: "res",
        id,
        ok: true,
        result,
      });
    } catch (err) {
      conn.sendJson({
        type: "res",
        id,
        ok: false,
        error: this.formatError(err),
      });
    }
  }

  private formatError(err: unknown): WsResponseError {
    if (err instanceof WsRpcError) {
      return {
        code: err.code,
        statusCode: err.statusCode,
        message: err.message,
        ...(err.data !== undefined ? { data: err.data } : {}),
      };
    }
    if (err instanceof ForbiddenPathError) {
      return {
        code: "forbidden",
        statusCode: 403,
        message: err.message,
      };
    }
    if (err instanceof ReadOnlyWorkspaceError) {
      return {
        code: "read_only",
        statusCode: 403,
        message: err.message,
      };
    }
    const rawMsg = err instanceof Error ? err.message : String(err);
    const safeMsg = rewriteHostToClientLspPayload(rawMsg, this.rootRealPath);
    return {
      code: "internal_error",
      statusCode: 500,
      message: safeMsg,
    };
  }

  private requireTerminal(): TerminalManager {
    if (!this.terminalManager || !this.capabilities.terminal) {
      throw new WsRpcError(
        "terminal_disabled",
        "Terminal is disabled or unavailable on this server",
        403,
      );
    }
    return this.terminalManager;
  }

  private async dispatchRequest(
    conn: WsClientConnection,
    method: string,
    params: Record<string, unknown>,
  ): Promise<unknown> {
    switch (method) {
      case "watch.setDirs": {
        const dirs = Array.isArray(params.dirs)
          ? params.dirs.filter((d): d is string => typeof d === "string")
          : [];
        const merged = await this.setClientWatchedDirsFn(conn.watchKey, dirs);
        return { count: merged.length };
      }

      case "lsp.listStatus": {
        return this.lspManager.listStatus().map(sanitizeLspStatusForRemote);
      }

      case "lsp.ensureStarted": {
        const serverId =
          typeof params.serverId === "string" ? params.serverId.trim() : "";
        if (!serverId) {
          throw new WsRpcError("bad_request", "Missing serverId", 400);
        }
        const status = await this.lspManager.ensureStarted(serverId);
        return sanitizeLspStatusForRemote(status);
      }

      case "lsp.request": {
        const serverId =
          typeof params.serverId === "string" ? params.serverId.trim() : "";
        const lspMethod =
          typeof params.method === "string" ? params.method.trim() : "";
        if (!serverId || !lspMethod) {
          throw new WsRpcError(
            "bad_request",
            "Missing serverId or method",
            400,
          );
        }
        if (this.readOnly && !READ_ONLY_WS_LSP_METHODS.has(lspMethod)) {
          throw new WsRpcError(
            "read_only",
            `LSP method "${lspMethod}" is not permitted in read-only mode`,
            403,
          );
        }
        const rewrittenParams = rewriteClientToHostLspPayload(
          sanitizeIncomingAssetBaseUrls(params.params),
          this.rootRealPath,
          { blockSensitivePaths: true },
        );
        const result = await this.lspManager.request(
          serverId,
          lspMethod,
          rewrittenParams,
        );
        return rewriteHostToClientLspPayload(result, this.rootRealPath);
      }

      case "lsp.notify": {
        if (this.readOnly) {
          throw new WsRpcError(
            "read_only",
            "lsp.notify is not permitted in read-only mode",
            403,
          );
        }
        const serverId =
          typeof params.serverId === "string" ? params.serverId.trim() : "";
        const lspMethod =
          typeof params.method === "string" ? params.method.trim() : "";
        if (!serverId || !lspMethod) {
          throw new WsRpcError(
            "bad_request",
            "Missing serverId or method",
            400,
          );
        }
        const rewrittenParams = rewriteClientToHostLspPayload(
          params.params,
          this.rootRealPath,
          { blockSensitivePaths: true },
        );

        const docUri = extractDocumentUriFromParams(rewrittenParams);
        if (lspMethod === "textDocument/didOpen" && docUri) {
          this.trackDocumentOpen(conn, serverId, docUri);
          await this.lspManager.notify(serverId, lspMethod, rewrittenParams);
        } else if (lspMethod === "textDocument/didClose" && docUri) {
          const shouldCloseOnServer = this.trackDocumentClose(
            conn,
            serverId,
            docUri,
          );
          if (shouldCloseOnServer) {
            await this.lspManager.notify(serverId, lspMethod, rewrittenParams);
          }
        } else {
          await this.lspManager.notify(serverId, lspMethod, rewrittenParams);
        }
        return { ok: true };
      }

      case "lsp.restart": {
        if (this.readOnly) {
          throw new WsRpcError(
            "read_only",
            "lsp.restart is not permitted in read-only mode",
            403,
          );
        }
        const serverId =
          typeof params.serverId === "string" ? params.serverId.trim() : "";
        if (!serverId) {
          throw new WsRpcError("bad_request", "Missing serverId", 400);
        }
        const status = await this.lspManager.restart(serverId);
        return sanitizeLspStatusForRemote(status);
      }

      case "lsp.stop": {
        if (this.readOnly) {
          throw new WsRpcError(
            "read_only",
            "lsp.stop is not permitted in read-only mode",
            403,
          );
        }
        const serverId =
          typeof params.serverId === "string" ? params.serverId.trim() : "";
        if (!serverId) {
          throw new WsRpcError("bad_request", "Missing serverId", 400);
        }
        await this.lspManager.stop(serverId);
        return { ok: true };
      }

      case "lsp.getLogs": {
        const serverId =
          typeof params.serverId === "string" && params.serverId.trim()
            ? params.serverId.trim()
            : undefined;
        const logs = this.lspManager.getLogs(serverId);
        return rewriteHostToClientLspPayload(logs, this.rootRealPath);
      }

      case "lsp.clearLogs": {
        if (this.readOnly) {
          throw new WsRpcError(
            "read_only",
            "lsp.clearLogs is not permitted in read-only mode",
            403,
          );
        }
        const serverId =
          typeof params.serverId === "string" && params.serverId.trim()
            ? params.serverId.trim()
            : undefined;
        this.lspManager.clearLogs(serverId);
        return { ok: true };
      }

      case "terminal.create": {
        const terminal = this.requireTerminal();
        const opts: TerminalCreateOptions = {
          ...(typeof params.cols === "number" ? { cols: params.cols } : {}),
          ...(typeof params.rows === "number" ? { rows: params.rows } : {}),
          ...(typeof params.title === "string" ? { title: params.title } : {}),
          ...(typeof params.shell === "string" ? { shell: params.shell } : {}),
        };
        if (typeof params.cwd === "string" && params.cwd.trim()) {
          const rawCwd = params.cwd.trim();
          if (
            rawCwd === VIRTUAL_VAULT_PATH_PREFIX ||
            rawCwd === VIRTUAL_VAULT_URI_PREFIX ||
            rawCwd === "."
          ) {
            opts.cwd = this.rootRealPath;
          } else if (rawCwd.startsWith(`${VIRTUAL_VAULT_PATH_PREFIX}/`)) {
            const rel = rawCwd.slice(`${VIRTUAL_VAULT_PATH_PREFIX}/`.length);
            opts.cwd = await resolveInsideRoot(this.rootRealPath, rel, true);
          } else if (!rawCwd.startsWith("/")) {
            opts.cwd = await resolveInsideRoot(this.rootRealPath, rawCwd, true);
          } else {
            throw new ForbiddenPathError(
              "Absolute terminal cwd outside vault is forbidden",
            );
          }
        }
        const info = await terminal.create(this.createTerminalSink(conn), opts);
        return this.sanitizeTerminalSessionInfo(info);
      }

      case "terminal.list": {
        const terminal = this.requireTerminal();
        return terminal
          .list(conn.terminalClientId)
          .map((info) => this.sanitizeTerminalSessionInfo(info));
      }

      case "terminal.write": {
        const terminal = this.requireTerminal();
        const sessionId =
          typeof params.sessionId === "string" ? params.sessionId : "";
        const data = typeof params.data === "string" ? params.data : "";
        if (!sessionId) {
          throw new WsRpcError("bad_request", "Missing sessionId", 400);
        }
        terminal.write(conn.terminalClientId, sessionId, data);
        return { ok: true };
      }

      case "terminal.resize": {
        const terminal = this.requireTerminal();
        const sessionId =
          typeof params.sessionId === "string" ? params.sessionId : "";
        const cols = typeof params.cols === "number" ? params.cols : 80;
        const rows = typeof params.rows === "number" ? params.rows : 24;
        if (!sessionId) {
          throw new WsRpcError("bad_request", "Missing sessionId", 400);
        }
        terminal.resize(conn.terminalClientId, sessionId, cols, rows);
        return { ok: true };
      }

      case "terminal.ack": {
        const terminal = this.requireTerminal();
        const sessionId =
          typeof params.sessionId === "string" ? params.sessionId : "";
        const bytes = typeof params.bytes === "number" ? params.bytes : 0;
        if (!sessionId) {
          throw new WsRpcError("bad_request", "Missing sessionId", 400);
        }
        terminal.ack(conn.terminalClientId, sessionId, bytes);
        return { ok: true };
      }

      case "terminal.kill": {
        const terminal = this.requireTerminal();
        const sessionId =
          typeof params.sessionId === "string" ? params.sessionId : "";
        if (!sessionId) {
          throw new WsRpcError("bad_request", "Missing sessionId", 400);
        }
        await terminal.kill(conn.terminalClientId, sessionId);
        return { ok: true };
      }

      case "terminal.killAll": {
        const terminal = this.requireTerminal();
        await terminal.killAll(conn.terminalClientId);
        return { ok: true };
      }

      default:
        throw new WsRpcError(
          "method_not_found",
          `Unknown WS method: ${method}`,
          404,
        );
    }
  }

  broadcast<E extends RemoteWsEventName>(
    event: E,
    payload: RemoteWsEventMap[E],
  ): void {
    if (this.connections.size === 0) return;
    const frame: ServerToClientWsFrame = { type: "event", event, payload };
    for (const conn of Array.from(this.connections)) {
      conn.sendJson(frame);
    }
  }

  broadcastWorkspaceChanged(event: WorkspaceChangeEvent): void {
    this.broadcast("workspace:changed", event);
  }

  broadcastGitChanged(): void {
    this.broadcast("workspace:git-changed", { ts: Date.now() });
  }

  broadcastLspStatus(status: LspServerStatus): void {
    this.broadcast("lsp:status", sanitizeLspStatusForRemote(status));
  }

  broadcastLspNotification(event: LspNotificationEvent): void {
    this.broadcast("lsp:notification", {
      serverId: event.serverId,
      method: event.method,
      params: rewriteHostToClientLspPayload(event.params, this.rootRealPath),
    });
  }

  broadcastLspLog(entry: LspLogEntry): void {
    this.broadcast(
      "lsp:log",
      rewriteHostToClientLspPayload(entry, this.rootRealPath),
    );
  }

  broadcastOrcaTurnUpdate(event: OrcaTurnUpdateEvent): void {
    this.broadcast("orca:turn-update", event);
  }

  broadcastOrcaCardCreated(card: OrcaNotistCardRecord): void {
    this.broadcast("orca:card-created", card);
  }

  dispose(): void {
    clearInterval(this.heartbeatTimer);
    for (const conn of Array.from(this.connections)) {
      conn.closeWithCode(1001, "Server shutting down");
    }
    this.connections.clear();
    this.openDocsByConn.clear();
    this.docRefCounts.clear();
  }
}
