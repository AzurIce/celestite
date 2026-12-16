import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { ipcMain, type WebContents } from "electron";
import { IPC_CHANNELS } from "../shared/ipc";
import type {
  TerminalCreateOptions,
  TerminalDataEvent,
  TerminalExitEvent,
  TerminalHostStatusEvent,
  TerminalSessionInfo,
} from "../shared/terminal";

const HOST_READY_TIMEOUT_MS = 5_000;
const REQUEST_TIMEOUT_MS = 10_000;

const ELECTRON_INTERNAL_ENV_KEYS = new Set([
  "ELECTRON_RUN_AS_NODE",
  "ELECTRON_RENDERER_URL",
  "ELECTRON_NO_ATTACH_CONSOLE",
  "ELECTRON_ENABLE_LOGGING",
  "ELECTRON_ENABLE_STACK_DUMPING",
  "ELECTRON_FORCE_WINDOW_MENU_BAR",
  "CHROME_DESKTOP",
]);

type SidecarEvent =
  | { event: "ready"; version: string }
  | { event: "created"; reqId: string; sessionId: string; pid?: number | null }
  | { event: "data"; sessionId: string; dataB64: string; bytes: number }
  | {
      event: "exit";
      sessionId: string;
      exitCode?: number | null;
      signal?: string | null;
    }
  | { event: "killed"; reqId: string; sessionId: string }
  | {
      event: "error";
      reqId?: string | null;
      sessionId?: string | null;
      message: string;
    };

interface PendingRequest {
  resolve: (value: SidecarEvent) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface ManagedSession {
  info: TerminalSessionInfo;
  webContents: WebContents;
  webContentsId: number;
  decoder: StringDecoder;
}

export function getPtyHostBinaryName(
  platform: NodeJS.Platform = process.platform,
): string {
  return platform === "win32" ? "celestite-pty-host.exe" : "celestite-pty-host";
}

export function resolvePtyHostBinaryCandidates(options?: {
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  mainDir?: string;
  resourcesPath?: string;
  platform?: NodeJS.Platform;
}): string[] {
  const env = options?.env ?? process.env;
  const cwd = options?.cwd ?? process.cwd();
  const mainDir = options?.mainDir ?? import.meta.dirname;
  const resourcesPath = options?.resourcesPath ?? process.resourcesPath;
  const binName = getPtyHostBinaryName(options?.platform ?? process.platform);

  const candidates: string[] = [];
  const pushUnique = (p: string | undefined) => {
    if (!p) return;
    const normalized = resolve(p);
    if (!candidates.includes(normalized)) {
      candidates.push(normalized);
    }
  };

  if (env.CELESTITE_PTY_HOST_BIN?.trim()) {
    pushUnique(env.CELESTITE_PTY_HOST_BIN.trim());
  }

  if (resourcesPath) {
    pushUnique(join(resourcesPath, "bin", binName));
  }

  // Built output alongside Electron main bundle
  pushUnique(join(mainDir, "../bin", binName));
  pushUnique(join(cwd, "out", "bin", binName));

  // Cargo target directory (respects CARGO_TARGET_DIR from .envrc)
  if (env.CARGO_TARGET_DIR?.trim()) {
    pushUnique(join(env.CARGO_TARGET_DIR.trim(), "release", binName));
    pushUnique(join(env.CARGO_TARGET_DIR.trim(), "debug", binName));
  }

  pushUnique(join(cwd, "target", "release", binName));
  pushUnique(join(cwd, "target", "debug", binName));
  pushUnique(join(homedir(), ".cache", "celestite-target", "release", binName));
  pushUnique(join(homedir(), ".cache", "celestite-target", "debug", binName));

  return candidates;
}

export function findPtyHostBinary(options?: {
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  mainDir?: string;
  resourcesPath?: string;
  platform?: NodeJS.Platform;
}): string | null {
  for (const candidate of resolvePtyHostBinaryCandidates(options)) {
    try {
      if (existsSync(candidate) && statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      // Skip inaccessible candidate
    }
  }
  return null;
}

export function resolveDefaultShell(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): { shell: string; args: string[] } {
  if (platform === "win32") {
    const shell = env.COMSPEC?.trim() || "powershell.exe";
    return { shell, args: [] };
  }

  const fromEnv = env.SHELL?.trim();
  if (fromEnv && existsSync(fromEnv)) {
    return {
      shell: fromEnv,
      args: platform === "darwin" ? ["-l"] : [],
    };
  }

  for (const candidate of ["/bin/zsh", "/bin/bash", "/bin/sh"]) {
    if (existsSync(candidate)) {
      return {
        shell: candidate,
        args: platform === "darwin" ? ["-l"] : [],
      };
    }
  }

  return { shell: "/bin/sh", args: [] };
}

export function buildTerminalEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  appVersion = "0.1.0",
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    if (ELECTRON_INTERNAL_ENV_KEYS.has(key)) continue;
    result[key] = value;
  }
  result.TERM = "xterm-256color";
  result.COLORTERM = "truecolor";
  result.TERM_PROGRAM = "Celestite";
  result.TERM_PROGRAM_VERSION = appVersion;
  return result;
}

function clampDim(val: number | undefined, fallback: number): number {
  if (typeof val !== "number" || !Number.isFinite(val)) return fallback;
  return Math.max(2, Math.min(1000, Math.round(val)));
}

function resolveInitialCwd(
  requestedCwd: string | undefined,
  workspaceRoot: string | null,
): string {
  const tryDir = (dir: string | undefined | null): string | null => {
    if (!dir) return null;
    const trimmed = dir.trim();
    if (!trimmed) return null;
    const candidate = isAbsolute(trimmed)
      ? trimmed
      : workspaceRoot
        ? resolve(workspaceRoot, trimmed)
        : null;
    if (!candidate) return null;
    try {
      if (existsSync(candidate) && statSync(candidate).isDirectory()) {
        return candidate;
      }
    } catch {
      return null;
    }
    return null;
  };

  return (
    tryDir(requestedCwd) ??
    tryDir(workspaceRoot) ??
    tryDir(homedir()) ??
    process.cwd()
  );
}

export class TerminalManager {
  private readonly getWorkspaceRoot: () => string | null;
  private readonly appVersion: string;
  private host: ChildProcessWithoutNullStreams | null = null;
  private hostReadyPromise: Promise<void> | null = null;
  private hostReadyResolve: (() => void) | null = null;
  private hostReadyReject: ((err: Error) => void) | null = null;
  private stdoutBuffer = "";
  private stderrTail = "";
  private readonly pendingRequests = new Map<string, PendingRequest>();
  private readonly sessions = new Map<string, ManagedSession>();
  private readonly watchedWebContents = new Set<number>();
  private disposing = false;

  constructor(getWorkspaceRoot: () => string | null, appVersion = "0.1.0") {
    this.getWorkspaceRoot = getWorkspaceRoot;
    this.appVersion = appVersion;
  }

  private watchWebContents(wc: WebContents): void {
    const id = wc.id;
    if (this.watchedWebContents.has(id)) return;
    this.watchedWebContents.add(id);

    const cleanup = () => {
      void this.killAll(id);
    };

    wc.once("destroyed", () => {
      this.watchedWebContents.delete(id);
      cleanup();
    });
    wc.on("render-process-gone", cleanup);
    wc.on("did-start-navigation", (_event, _url, _isInPlace, isMainFrame) => {
      if (isMainFrame) {
        cleanup();
      }
    });
  }

  private sendToHost(payload: Record<string, unknown>): void {
    if (!this.host || !this.host.stdin.writable) {
      throw new Error("PTY host process is not running");
    }
    this.host.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  private sendHostStatus(
    wc: WebContents | null,
    status: TerminalHostStatusEvent,
  ): void {
    if (wc && !wc.isDestroyed()) {
      wc.send(IPC_CHANNELS.TERMINAL_HOST_STATUS, status);
      return;
    }
    const notified = new Set<number>();
    for (const session of this.sessions.values()) {
      if (notified.has(session.webContentsId)) continue;
      notified.add(session.webContentsId);
      if (!session.webContents.isDestroyed()) {
        session.webContents.send(IPC_CHANNELS.TERMINAL_HOST_STATUS, status);
      }
    }
  }

  private ensureHostStarted(requester?: WebContents): Promise<void> {
    if (this.host && this.hostReadyPromise) {
      return this.hostReadyPromise;
    }

    const binPath = findPtyHostBinary();
    if (!binPath) {
      const err = new Error(
        "PTY sidecar binary (celestite-pty-host) not found. Run `bun run build:pty-host` first.",
      );
      this.sendHostStatus(requester ?? null, {
        state: "error",
        message: err.message,
      });
      return Promise.reject(err);
    }

    this.sendHostStatus(requester ?? null, { state: "starting" });
    this.stdoutBuffer = "";
    this.stderrTail = "";

    const child = spawn(binPath, [], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    this.host = child;

    const readyPromise = new Promise<void>((resolveReady, rejectReady) => {
      this.hostReadyResolve = resolveReady;
      this.hostReadyReject = rejectReady;

      const timer = setTimeout(() => {
        if (this.hostReadyReject) {
          const reject = this.hostReadyReject;
          this.hostReadyResolve = null;
          this.hostReadyReject = null;
          reject(
            new Error(
              `PTY host timed out waiting for ready handshake (${HOST_READY_TIMEOUT_MS}ms)`,
            ),
          );
          try {
            child.kill();
          } catch {
            // Ignore
          }
        }
      }, HOST_READY_TIMEOUT_MS);

      const origResolve = resolveReady;
      const origReject = rejectReady;
      this.hostReadyResolve = () => {
        clearTimeout(timer);
        this.hostReadyResolve = null;
        this.hostReadyReject = null;
        this.sendHostStatus(requester ?? null, { state: "ready" });
        origResolve();
      };
      this.hostReadyReject = (err: Error) => {
        clearTimeout(timer);
        this.hostReadyResolve = null;
        this.hostReadyReject = null;
        this.sendHostStatus(requester ?? null, {
          state: "error",
          message: err.message,
        });
        origReject(err);
      };
    });

    this.hostReadyPromise = readyPromise;

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      this.handleHostStdout(chunk);
    });

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-2048);
    });

    child.on("error", (err) => {
      this.handleHostClosed(`Failed to start PTY host: ${err.message}`);
    });

    child.on("exit", (code, signal) => {
      if (this.host !== child) return;
      const detail = this.stderrTail.trim()
        ? `: ${this.stderrTail.trim()}`
        : "";
      this.handleHostClosed(
        `PTY host exited (${signal ?? code ?? "unknown"})${detail}`,
      );
    });

    return readyPromise;
  }

  private handleHostStdout(chunk: string): void {
    this.stdoutBuffer += chunk;
    let newlineIdx = this.stdoutBuffer.indexOf("\n");
    while (newlineIdx !== -1) {
      const line = this.stdoutBuffer.slice(0, newlineIdx).trim();
      this.stdoutBuffer = this.stdoutBuffer.slice(newlineIdx + 1);
      if (line.length > 0) {
        this.handleHostLine(line);
      }
      newlineIdx = this.stdoutBuffer.indexOf("\n");
    }
  }

  private handleHostLine(line: string): void {
    let msg: SidecarEvent;
    try {
      msg = JSON.parse(line) as SidecarEvent;
    } catch {
      return;
    }

    switch (msg.event) {
      case "ready": {
        this.hostReadyResolve?.();
        break;
      }
      case "created":
      case "killed": {
        const pending = this.pendingRequests.get(msg.reqId);
        if (pending) {
          clearTimeout(pending.timer);
          this.pendingRequests.delete(msg.reqId);
          pending.resolve(msg);
        }
        break;
      }
      case "error": {
        if (msg.reqId) {
          const pending = this.pendingRequests.get(msg.reqId);
          if (pending) {
            clearTimeout(pending.timer);
            this.pendingRequests.delete(msg.reqId);
            pending.reject(new Error(msg.message));
          }
        }
        break;
      }
      case "data": {
        const session = this.sessions.get(msg.sessionId);
        if (!session || session.webContents.isDestroyed()) {
          return;
        }
        const rawBuf = Buffer.from(msg.dataB64, "base64");
        const decoded = session.decoder.write(rawBuf);
        if (decoded.length > 0) {
          const payload: TerminalDataEvent = {
            sessionId: msg.sessionId,
            data: decoded,
            bytes: msg.bytes,
          };
          session.webContents.send(IPC_CHANNELS.TERMINAL_DATA, payload);
        } else if (msg.bytes > 0) {
          // Incomplete multi-byte UTF-8 sequence buffered in StringDecoder;
          // still ack bytes to sidecar so flow control never stalls.
          this.ack(session.webContentsId, msg.sessionId, msg.bytes);
        }
        break;
      }
      case "exit": {
        const session = this.sessions.get(msg.sessionId);
        if (!session) return;
        const trailing = session.decoder.end();
        if (trailing.length > 0 && !session.webContents.isDestroyed()) {
          session.webContents.send(IPC_CHANNELS.TERMINAL_DATA, {
            sessionId: msg.sessionId,
            data: trailing,
            bytes: 0,
          } satisfies TerminalDataEvent);
        }
        session.info = {
          ...session.info,
          status: "exited",
          exitCode: msg.exitCode ?? null,
          signal: msg.signal ?? null,
        };
        this.sessions.delete(msg.sessionId);
        if (!session.webContents.isDestroyed()) {
          const exitEvent: TerminalExitEvent = {
            sessionId: msg.sessionId,
            exitCode: msg.exitCode ?? null,
            signal: msg.signal ?? null,
          };
          session.webContents.send(IPC_CHANNELS.TERMINAL_EXIT, exitEvent);
        }
        break;
      }
    }
  }

  private handleHostClosed(reason: string): void {
    const err = new Error(reason);
    this.host = null;
    this.hostReadyPromise = null;

    if (this.hostReadyReject) {
      const reject = this.hostReadyReject;
      this.hostReadyResolve = null;
      this.hostReadyReject = null;
      reject(err);
    }

    for (const [, pending] of this.pendingRequests) {
      clearTimeout(pending.timer);
      pending.reject(err);
    }
    this.pendingRequests.clear();

    if (!this.disposing && this.sessions.size > 0) {
      this.sendHostStatus(null, { state: "error", message: reason });
    }

    for (const [sessionId, session] of this.sessions) {
      if (!session.webContents.isDestroyed()) {
        session.webContents.send(IPC_CHANNELS.TERMINAL_EXIT, {
          sessionId,
          exitCode: null,
          signal: "SIGKILL",
        } satisfies TerminalExitEvent);
      }
    }
    this.sessions.clear();
  }

  private requestHost(
    reqId: string,
    payload: Record<string, unknown>,
  ): Promise<SidecarEvent> {
    return new Promise<SidecarEvent>((resolveReq, rejectReq) => {
      const timer = setTimeout(() => {
        this.pendingRequests.delete(reqId);
        rejectReq(
          new Error(`PTY host request timed out (${REQUEST_TIMEOUT_MS}ms)`),
        );
      }, REQUEST_TIMEOUT_MS);

      this.pendingRequests.set(reqId, {
        resolve: resolveReq,
        reject: rejectReq,
        timer,
      });

      try {
        this.sendToHost(payload);
      } catch (err) {
        clearTimeout(timer);
        this.pendingRequests.delete(reqId);
        rejectReq(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  async create(
    webContents: WebContents,
    options: TerminalCreateOptions = {},
  ): Promise<TerminalSessionInfo> {
    this.watchWebContents(webContents);
    await this.ensureHostStarted(webContents);

    const resolved = options.shell?.trim()
      ? { shell: options.shell.trim(), args: [] as string[] }
      : resolveDefaultShell();
    const cwd = resolveInitialCwd(options.cwd, this.getWorkspaceRoot());
    const cols = clampDim(options.cols, 80);
    const rows = clampDim(options.rows, 24);
    const sessionId = `term-${randomUUID()}`;
    const reqId = randomUUID();
    const title = options.title?.trim() || basename(resolved.shell) || "shell";

    const info: TerminalSessionInfo = {
      id: sessionId,
      title,
      shell: resolved.shell,
      cwd,
      cols,
      rows,
      status: "starting",
      createdAt: Date.now(),
    };

    const session: ManagedSession = {
      info,
      webContents,
      webContentsId: webContents.id,
      decoder: new StringDecoder("utf8"),
    };
    // Register before sending create so early PTY output is never dropped.
    this.sessions.set(sessionId, session);

    try {
      const reply = await this.requestHost(reqId, {
        op: "create",
        reqId,
        sessionId,
        shell: resolved.shell,
        args: resolved.args,
        cwd,
        cols,
        rows,
        env: buildTerminalEnv(process.env, this.appVersion),
      });

      const pid =
        reply.event === "created" && typeof reply.pid === "number"
          ? reply.pid
          : undefined;
      session.info = {
        ...session.info,
        pid,
        status: "running",
      };
      return { ...session.info };
    } catch (err) {
      this.sessions.delete(sessionId);
      throw err;
    }
  }

  list(webContentsId: number): TerminalSessionInfo[] {
    const list: TerminalSessionInfo[] = [];
    for (const session of this.sessions.values()) {
      if (session.webContentsId === webContentsId) {
        list.push({ ...session.info });
      }
    }
    return list;
  }

  write(webContentsId: number, sessionId: string, data: string): void {
    const session = this.sessions.get(sessionId);
    if (!session || session.webContentsId !== webContentsId) return;
    if (!data) return;
    try {
      this.sendToHost({
        op: "write",
        sessionId,
        dataB64: Buffer.from(data, "utf8").toString("base64"),
      });
    } catch {
      // Host may have already exited
    }
  }

  resize(
    webContentsId: number,
    sessionId: string,
    cols: number,
    rows: number,
  ): void {
    const session = this.sessions.get(sessionId);
    if (!session || session.webContentsId !== webContentsId) return;
    const clampedCols = clampDim(cols, session.info.cols);
    const clampedRows = clampDim(rows, session.info.rows);
    if (
      clampedCols === session.info.cols &&
      clampedRows === session.info.rows
    ) {
      return;
    }
    session.info.cols = clampedCols;
    session.info.rows = clampedRows;
    try {
      this.sendToHost({
        op: "resize",
        sessionId,
        cols: clampedCols,
        rows: clampedRows,
      });
    } catch {
      // Ignore if host exited
    }
  }

  ack(webContentsId: number, sessionId: string, bytes: number): void {
    if (!Number.isFinite(bytes) || bytes <= 0) return;
    const session = this.sessions.get(sessionId);
    if (!session || session.webContentsId !== webContentsId) return;
    try {
      this.sendToHost({
        op: "ack",
        sessionId,
        bytes: Math.floor(bytes),
      });
    } catch {
      // Ignore if host exited
    }
  }

  async kill(webContentsId: number, sessionId: string): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session || session.webContentsId !== webContentsId) return;
    this.sessions.delete(sessionId);

    if (!this.host) return;
    const reqId = randomUUID();
    try {
      await this.requestHost(reqId, {
        op: "kill",
        reqId,
        sessionId,
      });
    } catch {
      // Session already gone or host exited
    }
  }

  async killAll(webContentsId: number): Promise<void> {
    const ids: string[] = [];
    for (const [id, session] of this.sessions) {
      if (session.webContentsId === webContentsId) {
        ids.push(id);
      }
    }
    await Promise.all(ids.map((id) => this.kill(webContentsId, id)));
  }

  dispose(): void {
    this.disposing = true;
    const child = this.host;
    this.host = null;
    this.hostReadyPromise = null;
    this.sessions.clear();

    for (const [, pending] of this.pendingRequests) {
      clearTimeout(pending.timer);
      pending.reject(new Error("TerminalManager disposed"));
    }
    this.pendingRequests.clear();

    if (child) {
      try {
        if (child.stdin.writable) {
          child.stdin.write(`${JSON.stringify({ op: "shutdown" })}\n`);
          child.stdin.end();
        }
      } catch {
        // Ignore
      }
      const killTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // Ignore
        }
      }, 400);
      killTimer.unref();
    }
  }
}

export function registerTerminalIpc(manager: TerminalManager): void {
  ipcMain.handle(
    IPC_CHANNELS.TERMINAL_CREATE,
    (event, options?: TerminalCreateOptions) =>
      manager.create(event.sender, options),
  );

  ipcMain.handle(IPC_CHANNELS.TERMINAL_LIST, (event) =>
    manager.list(event.sender.id),
  );

  ipcMain.on(
    IPC_CHANNELS.TERMINAL_WRITE,
    (event, sessionId: string, data: string) => {
      if (typeof sessionId === "string" && typeof data === "string") {
        manager.write(event.sender.id, sessionId, data);
      }
    },
  );

  ipcMain.on(
    IPC_CHANNELS.TERMINAL_RESIZE,
    (event, sessionId: string, cols: number, rows: number) => {
      if (typeof sessionId === "string") {
        manager.resize(event.sender.id, sessionId, cols, rows);
      }
    },
  );

  ipcMain.on(
    IPC_CHANNELS.TERMINAL_ACK,
    (event, sessionId: string, bytes: number) => {
      if (typeof sessionId === "string") {
        manager.ack(event.sender.id, sessionId, bytes);
      }
    },
  );

  ipcMain.handle(IPC_CHANNELS.TERMINAL_KILL, (event, sessionId: string) =>
    typeof sessionId === "string"
      ? manager.kill(event.sender.id, sessionId)
      : undefined,
  );

  ipcMain.handle(IPC_CHANNELS.TERMINAL_KILL_ALL, (event) =>
    manager.killAll(event.sender.id),
  );
}
