import {
  REMOTE_WS_PATH,
  type ClientToServerWsFrame,
  type RemoteWsEventMap,
  type RemoteWsEventName,
  type RemoteWsMethod,
  type RemoteWsMethodMap,
  type ServerToClientWsFrame,
  type WsResponseError,
} from "../../../shared/remoteProtocol";
import type { TransportConnectionState } from "../../../shared/remoteVault";

export class WsRpcClientError extends Error {
  readonly code: string;
  readonly statusCode?: number;
  readonly data?: unknown;

  constructor(err: WsResponseError) {
    super(err.message);
    this.name = "WsRpcClientError";
    this.code = err.code;
    this.statusCode = err.statusCode;
    this.data = err.data;
  }
}

export interface RemoteWsClientOptions {
  /** Base HTTP(S) origin (e.g. "http://100.94.77.25:4711"), or "" for same-origin */
  baseUrl?: string;
  /** Stable client identifier sent as query param */
  clientId: string;
  /** Custom WebSocket constructor (for testing) */
  WebSocketImpl?: typeof WebSocket;
  /** Initial reconnect delay in ms (default 800) */
  reconnectBaseDelayMs?: number;
  /** Maximum reconnect backoff delay in ms (default 20000) */
  reconnectMaxDelayMs?: number;
  /** Default RPC request timeout in ms (default 30000) */
  requestTimeoutMs?: number;
  /** Explicit location origin fallback (for non-DOM tests) */
  locationOrigin?: string;
  onConnectionStateChange?: (state: TransportConnectionState) => void;
  onHello?: (hello: RemoteWsEventMap["ws:hello"], isReconnect: boolean) => void;
  onEvent?: <E extends RemoteWsEventName>(
    event: E,
    payload: RemoteWsEventMap[E],
  ) => void;
}

interface PendingRpcRequest {
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
  timer: ReturnType<typeof setTimeout>;
}

const DEFAULT_RECONNECT_BASE_MS = 800;
const DEFAULT_RECONNECT_MAX_MS = 20_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

/**
 * Resolves an HTTP(S) base URL (or same-origin "") into a WebSocket URL
 * pointing at `/api/ws?clientId=...`.
 */
export function buildRemoteWsUrl(
  baseUrl: string,
  clientId: string,
  locationOrigin?: string,
): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, "");
  let origin = trimmed;
  if (!origin) {
    if (locationOrigin) {
      origin = locationOrigin.trim().replace(/\/+$/, "");
    } else if (typeof window !== "undefined" && window.location?.origin) {
      origin = window.location.origin;
    } else {
      origin = "http://127.0.0.1";
    }
  }

  let wsOrigin: string;
  if (origin.startsWith("https://")) {
    wsOrigin = `wss://${origin.slice("https://".length)}`;
  } else if (origin.startsWith("http://")) {
    wsOrigin = `ws://${origin.slice("http://".length)}`;
  } else if (origin.startsWith("wss://") || origin.startsWith("ws://")) {
    wsOrigin = origin;
  } else {
    wsOrigin = `ws://${origin}`;
  }

  return `${wsOrigin}${REMOTE_WS_PATH}?clientId=${encodeURIComponent(clientId)}`;
}

export class RemoteWsClient {
  private readonly baseUrl: string;
  private readonly clientId: string;
  private readonly WebSocketCtor?: typeof WebSocket;
  private readonly reconnectBaseDelayMs: number;
  private readonly reconnectMaxDelayMs: number;
  private readonly requestTimeoutMs: number;
  private readonly locationOrigin?: string;
  private readonly onConnectionStateChange?: (
    state: TransportConnectionState,
  ) => void;
  private readonly onHello?: (
    hello: RemoteWsEventMap["ws:hello"],
    isReconnect: boolean,
  ) => void;
  private readonly onEvent?: <E extends RemoteWsEventName>(
    event: E,
    payload: RemoteWsEventMap[E],
  ) => void;

  private ws: WebSocket | null = null;
  private state: TransportConnectionState = "disconnected";
  private disposed = false;
  private everConnected = false;
  private reconnectAttempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reqSeq = 1;
  private readonly pending = new Map<string, PendingRpcRequest>();
  private openWaiters: Array<{
    resolve: () => void;
    reject: (err: Error) => void;
  }> = [];

  constructor(options: RemoteWsClientOptions) {
    this.baseUrl = options.baseUrl ?? "";
    this.clientId = options.clientId;
    this.WebSocketCtor =
      options.WebSocketImpl ??
      (typeof WebSocket !== "undefined" ? WebSocket : undefined);
    this.reconnectBaseDelayMs =
      options.reconnectBaseDelayMs ?? DEFAULT_RECONNECT_BASE_MS;
    this.reconnectMaxDelayMs =
      options.reconnectMaxDelayMs ?? DEFAULT_RECONNECT_MAX_MS;
    this.requestTimeoutMs =
      options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.locationOrigin = options.locationOrigin;
    this.onConnectionStateChange = options.onConnectionStateChange;
    this.onHello = options.onHello;
    this.onEvent = options.onEvent;
  }

  get isSupported(): boolean {
    return Boolean(this.WebSocketCtor);
  }

  get connectionState(): TransportConnectionState {
    return this.state;
  }

  get isConnected(): boolean {
    return (
      this.ws !== null && this.ws.readyState === 1 && this.state === "connected"
    );
  }

  private setState(next: TransportConnectionState): void {
    if (this.state === next) return;
    this.state = next;
    this.onConnectionStateChange?.(next);
  }

  private resolveOpenWaiters(): void {
    const waiters = this.openWaiters.splice(0);
    for (const waiter of waiters) {
      waiter.resolve();
    }
  }

  private rejectOpenWaiters(err: Error): void {
    const waiters = this.openWaiters.splice(0);
    for (const waiter of waiters) {
      waiter.reject(err);
    }
  }

  private rejectAllPending(reason: Error): void {
    for (const [id, item] of Array.from(this.pending.entries())) {
      clearTimeout(item.timer);
      this.pending.delete(id);
      item.reject(reason);
    }
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private scheduleReconnect(): void {
    if (this.disposed || !this.WebSocketCtor || this.reconnectTimer !== null) {
      return;
    }
    const delayMs = Math.min(
      this.reconnectMaxDelayMs,
      Math.round(
        this.reconnectBaseDelayMs * Math.pow(2, this.reconnectAttempt),
      ),
    );
    this.reconnectAttempt += 1;
    this.setState(this.everConnected ? "reconnecting" : "connecting");
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delayMs);
  }

  connect(): void {
    if (this.disposed || !this.WebSocketCtor) return;
    if (this.ws && (this.ws.readyState === 0 || this.ws.readyState === 1)) {
      return;
    }
    this.clearReconnectTimer();

    const url = buildRemoteWsUrl(
      this.baseUrl,
      this.clientId,
      this.locationOrigin,
    );
    this.setState(this.everConnected ? "reconnecting" : "connecting");

    let socket: WebSocket;
    try {
      socket = new this.WebSocketCtor(url);
    } catch (err) {
      const error =
        err instanceof Error ? err : new Error("Failed to open WebSocket");
      this.rejectOpenWaiters(error);
      this.scheduleReconnect();
      return;
    }

    this.ws = socket;

    const handleOpen = () => {
      if (this.ws !== socket || this.disposed) return;
      this.reconnectAttempt = 0;
      this.setState("connected");
      this.resolveOpenWaiters();
    };

    const handleMessage = (event: MessageEvent) => {
      if (this.ws !== socket || this.disposed) return;
      const raw = typeof event.data === "string" ? event.data : "";
      if (!raw) return;
      this.handleFrameText(raw);
    };

    const handleCloseOrError = () => {
      if (this.ws !== socket) return;
      this.ws = null;
      const err = new Error("Remote WebSocket connection closed");
      this.rejectOpenWaiters(err);
      this.rejectAllPending(err);
      if (this.disposed) {
        this.setState("disconnected");
        return;
      }
      this.scheduleReconnect();
    };

    socket.addEventListener("open", handleOpen);
    socket.addEventListener("message", handleMessage as EventListener);
    socket.addEventListener("close", handleCloseOrError);
    socket.addEventListener("error", handleCloseOrError);
  }

  private sendFrame(frame: ClientToServerWsFrame): void {
    if (!this.ws || this.ws.readyState !== 1) {
      throw new Error("Remote WebSocket is not connected");
    }
    this.ws.send(JSON.stringify(frame));
  }

  private handleFrameText(raw: string): void {
    let frame: ServerToClientWsFrame;
    try {
      frame = JSON.parse(raw) as ServerToClientWsFrame;
    } catch {
      return;
    }
    if (!frame || typeof frame !== "object") return;

    if (frame.type === "ping") {
      try {
        this.sendFrame({ type: "pong", ts: Date.now() });
      } catch {
        // ignore
      }
      return;
    }

    if (frame.type === "pong") {
      return;
    }

    if (frame.type === "res") {
      const pending = this.pending.get(frame.id);
      if (!pending) return;
      clearTimeout(pending.timer);
      this.pending.delete(frame.id);
      if (frame.ok) {
        pending.resolve(frame.result);
      } else {
        pending.reject(
          new WsRpcClientError(
            frame.error ?? {
              code: "rpc_error",
              message: "Remote RPC request failed",
            },
          ),
        );
      }
      return;
    }

    if (frame.type === "event") {
      if (frame.event === "ws:hello") {
        const isReconnect = this.everConnected;
        this.everConnected = true;
        this.reconnectAttempt = 0;
        this.setState("connected");
        this.resolveOpenWaiters();
        this.onHello?.(
          frame.payload as RemoteWsEventMap["ws:hello"],
          isReconnect,
        );
      }
      this.onEvent?.(
        frame.event,
        frame.payload as RemoteWsEventMap[typeof frame.event],
      );
    }
  }

  private waitForOpen(timeoutMs: number): Promise<void> {
    if (this.disposed) {
      return Promise.reject(new Error("Remote WebSocket client is disposed"));
    }
    if (this.ws && this.ws.readyState === 1) {
      return Promise.resolve();
    }
    this.connect();
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.openWaiters.indexOf(entry);
        if (idx >= 0) this.openWaiters.splice(idx, 1);
        reject(new Error("Timed out connecting to remote WebSocket"));
      }, timeoutMs);
      const entry = {
        resolve: () => {
          clearTimeout(timer);
          resolve();
        },
        reject: (err: Error) => {
          clearTimeout(timer);
          reject(err);
        },
      };
      this.openWaiters.push(entry);
    });
  }

  async request<M extends RemoteWsMethod>(
    method: M,
    params?: RemoteWsMethodMap[M]["params"],
    timeoutMs = this.requestTimeoutMs,
  ): Promise<RemoteWsMethodMap[M]["result"]> {
    if (!this.WebSocketCtor) {
      throw new Error("WebSocket is not available in this runtime");
    }
    await this.waitForOpen(timeoutMs);
    if (!this.ws || this.ws.readyState !== 1) {
      throw new Error("Remote WebSocket is not connected");
    }

    const id = `r${this.reqSeq++}`;
    return new Promise<RemoteWsMethodMap[M]["result"]>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`WS RPC request "${method}" timed out`));
      }, timeoutMs);

      this.pending.set(id, {
        resolve: (val) => resolve(val as RemoteWsMethodMap[M]["result"]),
        reject,
        timer,
      });

      try {
        this.sendFrame({
          type: "req",
          id,
          method,
          ...(params !== undefined ? { params } : {}),
        });
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  disconnect(): void {
    this.clearReconnectTimer();
    const socket = this.ws;
    this.ws = null;
    if (socket) {
      try {
        socket.close(1000, "Client disconnect");
      } catch {
        // ignore
      }
    }
    const err = new Error("Remote WebSocket disconnected");
    this.rejectOpenWaiters(err);
    this.rejectAllPending(err);
    this.setState("disconnected");
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.disconnect();
  }
}
