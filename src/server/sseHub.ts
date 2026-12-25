import type { IncomingMessage, ServerResponse } from "node:http";
import type { WorkspaceChangeEvent } from "../shared/ipc";
import type { LspNotificationEvent, LspServerStatus } from "../shared/lsp";
import type { OrcaNotistCardRecord, OrcaTurnUpdateEvent } from "../shared/orca";

export interface SseHubOptions {
  /** Called whenever the union of all connected clients' watched dirs changes */
  onMergedWatchedDirsChanged?: (mergedDirs: string[]) => void | Promise<void>;
  /** Heartbeat interval in milliseconds (default: 25_000) */
  heartbeatMs?: number;
}

interface SseConnection {
  clientId: string;
  res: ServerResponse;
}

/**
 * Manages SSE event streaming (`GET /api/events`) and multi-client watched
 * directory merging so concurrent browser tabs/devices never overwrite each
 * other's watched directory sets.
 */
export class SseHub {
  private readonly connections = new Set<SseConnection>();
  private readonly watchedDirsByClient = new Map<string, Set<string>>();
  private readonly onMergedWatchedDirsChanged?: (
    mergedDirs: string[],
  ) => void | Promise<void>;
  private readonly heartbeatTimer: ReturnType<typeof setInterval>;

  constructor(options: SseHubOptions = {}) {
    this.onMergedWatchedDirsChanged = options.onMergedWatchedDirsChanged;
    const heartbeatMs = options.heartbeatMs ?? 25_000;
    this.heartbeatTimer = setInterval(() => {
      this.sendHeartbeat();
    }, heartbeatMs);
    this.heartbeatTimer.unref?.();
  }

  getConnectionCount(): number {
    return this.connections.size;
  }

  getMergedWatchedDirs(): string[] {
    const union = new Set<string>();
    for (const dirs of this.watchedDirsByClient.values()) {
      for (const dir of dirs) {
        union.add(dir);
      }
    }
    return Array.from(union).sort();
  }

  async setClientWatchedDirs(
    clientId: string,
    dirs: readonly string[],
  ): Promise<string[]> {
    const cleanId = clientId.trim() || "default";
    const normalized = new Set<string>();
    for (const dir of dirs) {
      if (typeof dir !== "string") continue;
      const clean = dir
        .trim()
        .replace(/\\/g, "/")
        .replace(/^\/+|\/+$/g, "");
      if (clean && !clean.includes("\0")) {
        normalized.add(clean);
      }
    }
    if (normalized.size === 0) {
      this.watchedDirsByClient.delete(cleanId);
    } else {
      this.watchedDirsByClient.set(cleanId, normalized);
    }
    const merged = this.getMergedWatchedDirs();
    await this.onMergedWatchedDirsChanged?.(merged);
    return merged;
  }

  async removeClientWatchedDirs(clientId: string): Promise<string[]> {
    if (!this.watchedDirsByClient.delete(clientId)) {
      return this.getMergedWatchedDirs();
    }
    const merged = this.getMergedWatchedDirs();
    await this.onMergedWatchedDirsChanged?.(merged);
    return merged;
  }

  handleConnection(
    req: IncomingMessage,
    res: ServerResponse,
    clientId: string,
  ): void {
    const cleanId = clientId.trim() || `anon-${Date.now()}`;
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    res.write(`: connected clientId=${cleanId}\n\n`);

    const conn: SseConnection = { clientId: cleanId, res };
    this.connections.add(conn);

    const cleanup = () => {
      if (!this.connections.delete(conn)) return;
      // Only drop watched dirs for this clientId when no active SSE stream remains for it
      const hasOtherStream = Array.from(this.connections).some(
        (c) => c.clientId === cleanId,
      );
      if (!hasOtherStream) {
        void this.removeClientWatchedDirs(cleanId);
      }
    };

    req.on("close", cleanup);
    res.on("close", cleanup);
    res.on("error", cleanup);
  }

  broadcast(eventName: string, data: unknown): void {
    const payload = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const conn of Array.from(this.connections)) {
      try {
        conn.res.write(payload);
      } catch {
        this.connections.delete(conn);
      }
    }
  }

  broadcastWorkspaceChanged(event: WorkspaceChangeEvent): void {
    this.broadcast("workspace:changed", event);
  }

  broadcastGitChanged(): void {
    this.broadcast("git:changed", { ts: Date.now() });
  }

  broadcastLspStatus(status: LspServerStatus): void {
    this.broadcast("lsp:status", status);
  }

  broadcastLspNotification(event: LspNotificationEvent): void {
    this.broadcast("lsp:notification", event);
  }

  broadcastOrcaTurnUpdate(event: OrcaTurnUpdateEvent): void {
    this.broadcast("orca:turn-update", event);
  }

  broadcastOrcaCardCreated(card: OrcaNotistCardRecord): void {
    this.broadcast("orca:card-created", card);
  }

  private sendHeartbeat(): void {
    if (this.connections.size === 0) return;
    const frame = `: heartbeat ${Date.now()}\n\n`;
    for (const conn of Array.from(this.connections)) {
      try {
        conn.res.write(frame);
      } catch {
        this.connections.delete(conn);
      }
    }
  }

  dispose(): void {
    clearInterval(this.heartbeatTimer);
    for (const conn of Array.from(this.connections)) {
      try {
        conn.res.end();
      } catch {
        // ignore
      }
    }
    this.connections.clear();
    this.watchedDirsByClient.clear();
  }
}
