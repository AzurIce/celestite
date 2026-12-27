import {
  spawn,
  type ChildProcess,
  type ChildProcessWithoutNullStreams,
} from "node:child_process";
import { access, constants } from "node:fs/promises";
import { basename, delimiter, isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  DEFAULT_WORKSPACE_SETTINGS,
  type WorkspaceSettings,
} from "../shared/ipc";
import {
  findMatchingLspServer,
  resolveLspServerConfigs,
  type LspDiagnostic,
  type LspFileEvent,
  type LspLogEntry,
  type LspLogLevel,
  type LspNotificationEvent,
  type LspServerCapabilities,
  type LspServerConfig,
  type LspServerInfo,
  type LspServerState,
  type LspServerStatus,
} from "../shared/lsp";

const HEADER_SEPARATOR = Buffer.from("\r\n\r\n", "ascii");
const MAX_BUFFER_BYTES = 128 * 1024 * 1024;
const INIT_TIMEOUT_MS = 20_000;
const REQUEST_TIMEOUT_MS = 15_000;
const SHUTDOWN_TIMEOUT_MS = 1_500;
const CRASH_WINDOW_MS = 60_000;
const MAX_CRASHES_IN_WINDOW = 3;
const MAX_LOG_ENTRIES = 600;
const DIRENV_TIMEOUT_MS = 60_000;
const DIRENV_MAX_STDOUT_BYTES = 4 * 1024 * 1024;
const DIRENV_PROGRESS_THROTTLE_MS = 250;
const DIRENV_PROGRESS_MAX_CHARS = 72;

export interface JsonRpcMessage {
  jsonrpc?: string;
  id?: number | string | null;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: {
    code: number;
    message: string;
    data?: unknown;
  };
}

/**
 * Stateful LSP JSON-RPC 2.0 stdio stream framer (`Content-Length: N\r\n\r\n`).
 * Operates strictly on byte lengths so multi-byte UTF-8 payloads (CJK, emoji)
 * never misalign across arbitrary stdout chunk boundaries.
 */
export class JsonRpcFramer {
  private buffer: Buffer = Buffer.alloc(0);

  static encode(payload: unknown): Buffer {
    const body = Buffer.from(JSON.stringify(payload), "utf8");
    const header = Buffer.from(
      `Content-Length: ${body.length}\r\n\r\n`,
      "ascii",
    );
    return Buffer.concat([header, body]);
  }

  push(chunk: Buffer): JsonRpcMessage[] {
    this.buffer =
      this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);

    if (this.buffer.length > MAX_BUFFER_BYTES) {
      this.buffer = Buffer.alloc(0);
      throw new Error("LSP stdio buffer exceeded maximum size");
    }

    const messages: JsonRpcMessage[] = [];
    while (true) {
      const headerEnd = this.buffer.indexOf(HEADER_SEPARATOR);
      if (headerEnd === -1) break;

      const headerText = this.buffer.subarray(0, headerEnd).toString("ascii");
      const contentLength = parseContentLength(headerText);
      const bodyStart = headerEnd + HEADER_SEPARATOR.length;

      if (contentLength === null || contentLength < 0) {
        // Skip malformed header block cleanly
        this.buffer = this.buffer.subarray(bodyStart);
        continue;
      }

      const bodyEnd = bodyStart + contentLength;
      if (this.buffer.length < bodyEnd) break;

      const bodyText = this.buffer
        .subarray(bodyStart, bodyEnd)
        .toString("utf8");
      this.buffer = this.buffer.subarray(bodyEnd);

      try {
        const parsed = JSON.parse(bodyText) as JsonRpcMessage;
        if (parsed && typeof parsed === "object") {
          messages.push(parsed);
        }
      } catch {
        // Ignore malformed JSON frame
      }
    }

    return messages;
  }
}

function parseContentLength(headerBlock: string): number | null {
  const lines = headerBlock.split(/\r?\n/);
  for (const line of lines) {
    const idx = line.indexOf(":");
    if (idx === -1) continue;
    const key = line.slice(0, idx).trim().toLowerCase();
    if (key === "content-length") {
      const parsed = Number.parseInt(line.slice(idx + 1).trim(), 10);
      return Number.isFinite(parsed) ? parsed : null;
    }
  }
  return null;
}

interface PendingRequest {
  method: string;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface LspServerProcessHooks {
  onNotification: (method: string, params: unknown) => void;
  onStderr: (line: string) => void;
  onExit: (
    code: number | null,
    signal: NodeJS.Signals | null,
    stderr: string,
  ) => void;
  onSpawnError: (err: NodeJS.ErrnoException) => void;
}

class LspServerProcess {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly framer = new JsonRpcFramer();
  private readonly pending = new Map<number, PendingRequest>();
  private readonly stderrChunks: string[] = [];
  private stderrLineBuffer = "";
  private nextId = 1;
  private closed = false;

  constructor(
    private readonly config: LspServerConfig,
    resolvedCommand: string,
    private readonly rootPath: string,
    env: NodeJS.ProcessEnv,
    private readonly hooks: LspServerProcessHooks,
  ) {
    this.child = spawn(resolvedCommand, config.args, {
      cwd: rootPath,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });

    this.child.stdout.on("data", (chunk: Buffer) => {
      try {
        const messages = this.framer.push(chunk);
        for (const msg of messages) {
          this.handleMessage(msg);
        }
      } catch (err) {
        console.error(`[LSP:${this.config.id}] Framing error:`, err);
      }
    });

    this.child.stderr.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      if (!text) return;
      this.stderrChunks.push(text);
      if (this.stderrChunks.length > 24) {
        this.stderrChunks.shift();
      }
      this.stderrLineBuffer += text;
      const lines = this.stderrLineBuffer.split(/\r?\n/);
      this.stderrLineBuffer = lines.pop() ?? "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (trimmed) {
          this.hooks.onStderr(trimmed);
        }
      }
    });

    this.child.stdin.on("error", () => {
      // Broken pipe errors are handled via process exit
    });

    this.child.on("error", (err: NodeJS.ErrnoException) => {
      this.closed = true;
      this.rejectAllPending(err);
      this.hooks.onSpawnError(err);
    });

    this.child.on("exit", (code, signal) => {
      this.closed = true;
      if (this.stderrLineBuffer.trim()) {
        this.hooks.onStderr(this.stderrLineBuffer.trim());
        this.stderrLineBuffer = "";
      }
      const stderr = this.getRecentStderr();
      this.rejectAllPending(
        new Error(
          `LSP server "${this.config.id}" exited (${signal ?? code ?? "unknown"})`,
        ),
      );
      this.hooks.onExit(code, signal, stderr);
    });
  }

  getRecentStderr(): string {
    return this.stderrChunks.join("").trim().slice(-600);
  }

  getPid(): number | undefined {
    return this.child.pid;
  }

  private rejectAllPending(err: Error): void {
    for (const req of this.pending.values()) {
      clearTimeout(req.timer);
      req.reject(err);
    }
    this.pending.clear();
  }

  private writeRaw(payload: unknown): void {
    if (this.closed || !this.child.stdin.writable) {
      throw new Error(`LSP server "${this.config.id}" stdin is not writable`);
    }
    this.child.stdin.write(JsonRpcFramer.encode(payload));
  }

  request(
    method: string,
    params?: unknown,
    timeoutMs = REQUEST_TIMEOUT_MS,
  ): Promise<unknown> {
    if (this.closed) {
      return Promise.reject(
        new Error(`LSP server "${this.config.id}" is closed`),
      );
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(
          new Error(`LSP request "${method}" to "${this.config.id}" timed out`),
        );
      }, timeoutMs);

      this.pending.set(id, { method, resolve, reject, timer });

      try {
        this.writeRaw({
          jsonrpc: "2.0",
          id,
          method,
          ...(params !== undefined ? { params } : {}),
        });
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  notify(method: string, params?: unknown): void {
    if (this.closed || !this.child.stdin.writable) return;
    try {
      this.writeRaw({
        jsonrpc: "2.0",
        method,
        ...(params !== undefined ? { params } : {}),
      });
    } catch {
      // Ignore write failures during teardown
    }
  }

  private respond(id: number | string | null, result: unknown): void {
    if (this.closed || !this.child.stdin.writable) return;
    try {
      this.writeRaw({
        jsonrpc: "2.0",
        id,
        result,
      });
    } catch {
      // Ignore write failures during teardown
    }
  }

  private handleMessage(msg: JsonRpcMessage): void {
    // Response to one of our outgoing requests
    if (msg.id !== undefined && msg.id !== null && msg.method === undefined) {
      const numericId = typeof msg.id === "number" ? msg.id : Number(msg.id);
      const entry = this.pending.get(numericId);
      if (!entry) return;
      this.pending.delete(numericId);
      clearTimeout(entry.timer);
      if (msg.error) {
        entry.reject(
          new Error(
            `LSP ${entry.method} failed (${msg.error.code}): ${msg.error.message}`,
          ),
        );
      } else {
        entry.resolve(msg.result);
      }
      return;
    }

    // Server -> Client request (has both `id` and `method`)
    if (msg.method !== undefined && msg.id !== undefined) {
      this.handleServerRequest(msg.id, msg.method, msg.params);
      return;
    }

    // Server -> Client notification
    if (msg.method !== undefined) {
      this.hooks.onNotification(msg.method, msg.params);
    }
  }

  private handleServerRequest(
    id: number | string | null,
    method: string,
    params: unknown,
  ): void {
    switch (method) {
      case "workspace/configuration": {
        const items =
          params &&
          typeof params === "object" &&
          Array.isArray((params as { items?: unknown[] }).items)
            ? (params as { items: unknown[] }).items
            : [];
        this.respond(
          id,
          items.map(() => ({})),
        );
        return;
      }
      case "workspace/workspaceFolders": {
        this.respond(id, [
          {
            uri: pathToFileURL(this.rootPath).href,
            name: basename(this.rootPath) || this.rootPath,
          },
        ]);
        return;
      }
      case "workspace/semanticTokens/refresh":
        this.respond(id, null);
        this.hooks.onNotification(method, params);
        return;
      case "window/workDoneProgress/create":
      case "client/registerCapability":
      case "client/unregisterCapability":
      case "workspace/inlayHint/refresh":
      case "workspace/codeLens/refresh": {
        this.respond(id, null);
        return;
      }
      default: {
        this.respond(id, null);
      }
    }
  }

  async stop(): Promise<void> {
    if (this.closed) return;
    try {
      await this.request("shutdown", null, SHUTDOWN_TIMEOUT_MS);
      this.notify("exit");
    } catch {
      // Fall through to process termination
    }

    if (this.closed) return;

    await new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(killTimer);
        clearTimeout(forceTimer);
        resolve();
      };

      this.child.once("exit", finish);

      const killTimer = setTimeout(() => {
        if (!this.closed) {
          try {
            this.child.kill("SIGTERM");
          } catch {
            finish();
          }
        }
      }, 250);

      const forceTimer = setTimeout(() => {
        if (!this.closed) {
          try {
            this.child.kill("SIGKILL");
          } catch {
            // Ignore
          }
        }
        finish();
      }, 1_200);
    });
  }

  forceKill(): void {
    if (this.closed) return;
    try {
      this.child.kill("SIGTERM");
    } catch {
      // Ignore
    }
  }
}

interface ManagedServerEntry {
  config: LspServerConfig;
  state: LspServerState;
  resolvedCommand?: string;
  pid?: number;
  serverInfo?: LspServerInfo;
  positionEncoding?: string;
  positionEncodingExplicit?: boolean;
  initDurationMs?: number;
  capabilities?: LspServerCapabilities;
  message?: string;
  process: LspServerProcess | null;
  startingPromise: Promise<LspServerStatus> | null;
  crashTimestamps: number[];
  stopping: boolean;
}

export interface LspManagerEmitter {
  onNotification: (event: LspNotificationEvent) => void;
  onStatusChanged: (status: LspServerStatus) => void;
  onLog: (entry: LspLogEntry) => void;
}

const FORWARDED_NOTIFICATIONS = new Set([
  "workspace/semanticTokens/refresh",
  "textDocument/publishDiagnostics",
  "window/showMessage",
  "window/logMessage",
  "$/progress",
]);

function sameConfigForProcess(a: LspServerConfig, b: LspServerConfig): boolean {
  if (a.command !== b.command) return false;
  if (a.args.length !== b.args.length) return false;
  for (let i = 0; i < a.args.length; i++) {
    if (a.args[i] !== b.args[i]) return false;
  }
  return (
    JSON.stringify(a.initializationOptions ?? null) ===
    JSON.stringify(b.initializationOptions ?? null)
  );
}

async function isExecutableFile(filePath: string): Promise<boolean> {
  try {
    await access(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function resolveCommandPath(
  command: string,
  envPath: string | undefined,
): Promise<string | null> {
  if (!command) return null;
  if (isAbsolute(command) || command.includes("/") || command.includes("\\")) {
    return (await isExecutableFile(command)) ? command : null;
  }
  if (!envPath) return null;
  const dirs = envPath.split(delimiter).filter(Boolean);
  for (const dir of dirs) {
    const candidate = join(dir, command);
    if (await isExecutableFile(candidate)) {
      return candidate;
    }
  }
  return null;
}

function summarizeUri(uri: unknown, rootPath: string | null): string {
  if (typeof uri !== "string") return "";
  if (rootPath) {
    const rootPrefix = `${pathToFileURL(rootPath).href}/`;
    if (uri.startsWith(rootPrefix)) {
      try {
        return decodeURIComponent(uri.slice(rootPrefix.length));
      } catch {
        return uri.slice(rootPrefix.length);
      }
    }
  }
  return uri;
}

function summarizeCapabilities(caps?: LspServerCapabilities): string {
  if (!caps) return "none";
  const parts: string[] = [];
  if (caps.hoverProvider) parts.push("hover");
  if (caps.completionProvider) {
    const triggers = caps.completionProvider.triggerCharacters;
    parts.push(
      triggers?.length ? `completion[${triggers.join("")}]` : "completion",
    );
  }
  if (caps.definitionProvider) parts.push("definition");
  if (caps.documentSymbolProvider) parts.push("symbols");
  const notistExp = (
    caps.experimental as {
      notist?: Record<string, unknown>;
    } | null
  )?.notist;
  if (notistExp && typeof notistExp === "object") {
    if (notistExp.editorDecor) parts.push("notist/editorDecor");
    if (notistExp.evalWidgets) parts.push("notist/evalWidgets");
    if (notistExp.evalWidgetsIr) parts.push("notist/evalWidgets(ir)");
    if (notistExp.evaluateDocument) parts.push("notist/evaluateDocument");
    if (notistExp.renderDocument) parts.push("notist/renderDocument");
    if (notistExp.readPackageAsset) parts.push("notist/readPackageAsset");
    if (notistExp.readVirtualDocument) parts.push("notist/readVirtualDocument");
    if (notistExp.inspectDocument) parts.push("notist/inspectDocument");
  }
  const sync =
    typeof caps.textDocumentSync === "number"
      ? caps.textDocumentSync
      : caps.textDocumentSync?.change;
  if (sync !== undefined) {
    parts.push(`sync=${sync === 2 ? "inc" : sync === 1 ? "full" : "none"}`);
  }
  const enc =
    typeof caps.positionEncoding === "string" && caps.positionEncoding
      ? caps.positionEncoding
      : "utf-16";
  parts.push(`enc=${enc}`);
  return parts.join(", ") || "basic";
}

function summarizeRpcParams(
  method: string,
  params: unknown,
  rootPath: string | null,
): string {
  if (!params || typeof params !== "object") return method;
  const rec = params as Record<string, unknown>;
  if (method === "workspace/symbol") {
    const query = typeof rec.query === "string" ? rec.query : "";
    return `${method} "${query}"`;
  }
  if (method === "notist/readPackageAsset") {
    const assetPath = typeof rec.assetPath === "string" ? rec.assetPath : "";
    return assetPath ? `${method} ${assetPath}` : method;
  }
  const td = rec.textDocument as { uri?: string; version?: number } | undefined;
  const pos = rec.position as { line?: number; character?: number } | undefined;
  const rawUri = td?.uri ?? (typeof rec.uri === "string" ? rec.uri : undefined);
  const target = rawUri ? summarizeUri(rawUri, rootPath) : "";
  if (target && pos && typeof pos.line === "number") {
    const suffix =
      method === "textDocument/rename" && typeof rec.newName === "string"
        ? ` -> "${rec.newName}"`
        : "";
    return `${method} ${target}:${pos.line + 1}:${(pos.character ?? 0) + 1}${suffix}`;
  }
  if (target) {
    return td?.version !== undefined
      ? `${method} ${target} (v${td.version})`
      : `${method} ${target}`;
  }
  return method;
}

function summarizeRpcResult(method: string, result: unknown): string {
  if (result === null || result === undefined) return "null";
  if (method === "textDocument/completion") {
    const items = Array.isArray(result)
      ? result
      : (result as { items?: unknown[] })?.items;
    return `${Array.isArray(items) ? items.length : 0} items`;
  }
  if (method === "textDocument/hover") {
    return "hit";
  }
  if (method === "textDocument/definition") {
    if (Array.isArray(result)) return `${result.length} target(s)`;
    return "1 target";
  }
  if (method === "textDocument/references") {
    return `${Array.isArray(result) ? result.length : 0} refs`;
  }
  if (method === "textDocument/documentSymbol") {
    return `${Array.isArray(result) ? result.length : 0} symbols`;
  }
  if (method === "workspace/symbol") {
    return `${Array.isArray(result) ? result.length : 0} symbols`;
  }
  if (method === "textDocument/signatureHelp") {
    const sigs = (result as { signatures?: unknown[] })?.signatures;
    return `${Array.isArray(sigs) ? sigs.length : 0} sig(s)`;
  }
  if (method === "textDocument/codeAction") {
    return `${Array.isArray(result) ? result.length : 0} actions`;
  }
  if (method === "textDocument/prepareRename") {
    const placeholder = (result as { placeholder?: string })?.placeholder;
    return placeholder ? `ok ("${placeholder}")` : "ok";
  }
  if (method === "textDocument/rename") {
    const changes = (result as { changes?: Record<string, unknown[]> })
      ?.changes;
    const files = changes ? Object.keys(changes).length : 0;
    return `${files} file(s)`;
  }
  if (method === "textDocument/semanticTokens/full") {
    const data = (result as { data?: unknown[] })?.data;
    return `${Array.isArray(data) ? Math.floor(data.length / 5) : 0} tokens`;
  }
  if (method === "notist/evalWidgets") {
    const rec = result as { widgets?: unknown[]; components?: unknown[] };
    const w = Array.isArray(rec.widgets) ? rec.widgets.length : 0;
    const c = Array.isArray(rec.components) ? rec.components.length : 0;
    return `${w} widgets, ${c} components`;
  }
  if (method === "notist/evaluateDocument") {
    const rec = result as {
      ir?: unknown;
      manifest?: { components?: unknown[] };
      error?: string | null;
    };
    if (rec.error && !rec.ir) return "error";
    const c = Array.isArray(rec.manifest?.components)
      ? rec.manifest.components.length
      : 0;
    return rec.ir ? `wire IR, ${c} components` : "empty";
  }
  if (method === "notist/renderDocument") {
    const rec = result as {
      html?: string | null;
      components?: unknown[];
      error?: string | null;
    };
    if (rec.error && !rec.html) return "error";
    const c = Array.isArray(rec.components) ? rec.components.length : 0;
    const bytes = typeof rec.html === "string" ? rec.html.length : 0;
    return `${bytes} chars, ${c} components`;
  }
  if (method === "notist/readPackageAsset") {
    const rec = result as { mimeType?: string; content?: string };
    const mime = rec.mimeType || "asset";
    const len = typeof rec.content === "string" ? rec.content.length : 0;
    return `${mime} (${len} b64)`;
  }
  if (method === "notist/readVirtualDocument") {
    const rec = result as { text?: string };
    const len = typeof rec.text === "string" ? rec.text.length : 0;
    return `${len} chars (read-only)`;
  }
  if (method === "notist/editorDecor") {
    const rec = result as { decors?: unknown[] };
    return `${Array.isArray(rec.decors) ? rec.decors.length : 0} decors`;
  }
  if (method === "notist/inspectDocument") {
    const rec = result as Record<string, unknown>;
    const stages = ["ast", "lowered", "evaluated"].filter(
      (k) => rec[k] !== undefined && rec[k] !== null,
    );
    return stages.length > 0 ? `stages: ${stages.join(",")}` : "ok";
  }
  return "ok";
}

const ANSI_CSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const ANSI_OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/g;

/**
 * Sanitizes a raw stderr line emitted by `direnv` / `nix-direnv` / `nix` into
 * a concise, single-line status message safe for the StatusBar.
 */
export function sanitizeDirenvProgressLine(
  rawLine: string,
  maxLen = DIRENV_PROGRESS_MAX_CHARS,
): string | null {
  if (!rawLine) return null;
  const segments = rawLine.split("\r");
  let chosen = "";
  for (let i = segments.length - 1; i >= 0; i--) {
    const candidate = segments[i]
      .replace(ANSI_OSC_RE, "")
      .replace(ANSI_CSI_RE, "")
      .replace(CONTROL_CHAR_RE, " ")
      .replace(/\s+/g, " ")
      .trim();
    if (candidate) {
      chosen = candidate;
      break;
    }
  }
  if (!chosen) return null;

  // Strip noisy direnv prefix while keeping meaningful activity text
  const withoutPrefix = chosen.replace(/^(?:nix-direnv|direnv):\s*/i, "");
  // Skip the huge final env diff summary line (`direnv: export +PATH +...`)
  if (/^export\s+[+-~]/.test(withoutPrefix)) {
    return null;
  }

  const text = withoutPrefix || chosen;
  if (text.length <= maxLen) return text;
  return `${text.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

export interface ResolveVaultEnvOptions {
  timeoutMs?: number;
  throttleMs?: number;
  onProgress?: (message: string) => void;
  accessFn?: (filePath: string) => Promise<void>;
  spawnFn?: (
    command: string,
    args: readonly string[],
    options: {
      cwd: string;
      env: NodeJS.ProcessEnv;
      stdio: ["ignore", "pipe", "pipe"];
      windowsHide: boolean;
    },
  ) => ChildProcess;
}

export async function resolveVaultEnv(
  rootPath: string,
  useDirenv: boolean,
  onLog: (level: LspLogLevel, message: string) => void,
  options: ResolveVaultEnvOptions = {},
): Promise<NodeJS.ProcessEnv> {
  const baseEnv: NodeJS.ProcessEnv = { ...process.env };
  if (!useDirenv) {
    onLog("info", "direnv disabled in settings; using inherited process.env");
    return baseEnv;
  }

  const accessFn = options.accessFn ?? ((p: string) => access(p));
  const envrcPath = join(rootPath, ".envrc");
  try {
    await accessFn(envrcPath);
  } catch {
    onLog("info", "No .envrc in vault root; using inherited process.env");
    return baseEnv;
  }

  const onProgress = options.onProgress;
  const throttleMs = options.throttleMs ?? DIRENV_PROGRESS_THROTTLE_MS;
  const timeoutMs = options.timeoutMs ?? DIRENV_TIMEOUT_MS;
  const spawnFn =
    options.spawnFn ??
    ((cmd, args, opts) => spawn(cmd, args, opts) as ChildProcess);

  onProgress?.("Loading direnv environment…");

  const startedAt = Date.now();
  try {
    const stdout = await new Promise<string>((resolve, reject) => {
      const child = spawnFn("direnv", ["export", "json"], {
        cwd: rootPath,
        env: baseEnv,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });

      const stdoutChunks: Buffer[] = [];
      let stdoutBytes = 0;
      let stderrBuf = "";
      let lastStderrLine = "";
      let settled = false;

      let lastProgressAt = 0;
      let pendingProgress: string | null = null;
      let progressTimer: ReturnType<typeof setTimeout> | null = null;
      let killTimer: ReturnType<typeof setTimeout> | null = null;

      const clearTimers = () => {
        clearTimeout(timeoutTimer);
        if (progressTimer !== null) {
          clearTimeout(progressTimer);
          progressTimer = null;
        }
        if (killTimer !== null) {
          clearTimeout(killTimer);
          killTimer = null;
        }
      };

      const finish = (err?: Error, out = "") => {
        if (settled) return;
        settled = true;
        clearTimers();
        if (err) reject(err);
        else resolve(out);
      };

      const emitProgress = (line: string) => {
        if (!onProgress || settled) return;
        const now = Date.now();
        const elapsed = now - lastProgressAt;
        if (lastProgressAt === 0 || elapsed >= throttleMs) {
          lastProgressAt = now;
          pendingProgress = null;
          if (progressTimer !== null) {
            clearTimeout(progressTimer);
            progressTimer = null;
          }
          onProgress(line);
        } else {
          pendingProgress = line;
          if (progressTimer === null) {
            progressTimer = setTimeout(() => {
              progressTimer = null;
              if (settled || !pendingProgress) return;
              const nextLine = pendingProgress;
              pendingProgress = null;
              lastProgressAt = Date.now();
              onProgress(nextLine);
            }, throttleMs - elapsed);
          }
        }
      };

      const handleStderrLine = (raw: string) => {
        const sanitized = sanitizeDirenvProgressLine(raw);
        if (!sanitized) return;
        lastStderrLine = sanitized;
        emitProgress(sanitized);
      };

      const timeoutTimer = setTimeout(() => {
        try {
          child.kill("SIGTERM");
        } catch {
          // Ignore kill failure
        }
        killTimer = setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {
            // Ignore kill failure
          }
        }, 1_000);
        finish(new Error(`direnv export json timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      child.stdout?.on("data", (chunk: Buffer) => {
        stdoutBytes += chunk.length;
        if (stdoutBytes > DIRENV_MAX_STDOUT_BYTES) {
          try {
            child.kill("SIGTERM");
          } catch {
            // Ignore
          }
          finish(new Error("direnv stdout exceeded maximum buffer size"));
          return;
        }
        stdoutChunks.push(chunk);
      });

      child.stderr?.on("data", (chunk: Buffer) => {
        const text = chunk.toString("utf8");
        if (!text) return;
        stderrBuf += text;
        const parts = stderrBuf.split(/\r?\n|\r/);
        stderrBuf = parts.pop() ?? "";
        for (const part of parts) {
          handleStderrLine(part);
        }
      });

      child.on("error", (err) => {
        finish(err instanceof Error ? err : new Error(String(err)));
      });

      child.on("close", (code, signal) => {
        if (stderrBuf.trim()) {
          handleStderrLine(stderrBuf);
          stderrBuf = "";
        }
        if (code === 0) {
          finish(undefined, Buffer.concat(stdoutChunks).toString("utf8"));
        } else {
          const detail = lastStderrLine ? `: ${lastStderrLine}` : "";
          finish(
            new Error(
              `direnv exited with ${signal ?? code ?? "unknown"}${detail}`,
            ),
          );
        }
      });
    });

    const trimmed = stdout.trim();
    if (!trimmed) {
      onLog(
        "info",
        `direnv export json: no env diff (${Date.now() - startedAt}ms)`,
      );
      return baseEnv;
    }
    const parsed = JSON.parse(trimmed) as Record<string, string | null>;
    if (!parsed || typeof parsed !== "object") return baseEnv;
    let applied = 0;
    for (const [key, val] of Object.entries(parsed)) {
      if (val === null) {
        delete baseEnv[key];
      } else if (typeof val === "string") {
        baseEnv[key] = val;
      }
      applied += 1;
    }
    onLog(
      "info",
      `direnv export json loaded ${applied} env entries (${Date.now() - startedAt}ms)`,
    );
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    onLog(
      "warn",
      `direnv export json failed (${Date.now() - startedAt}ms), falling back to process.env: ${reason}`,
    );
  }
  return baseEnv;
}

export interface LspManagerDeps {
  resolveVaultEnv?: (
    rootPath: string,
    useDirenv: boolean,
    onLog: (level: LspLogLevel, message: string) => void,
    onProgress: (message: string) => void,
  ) => Promise<NodeJS.ProcessEnv>;
  resolveCommandPath?: (
    command: string,
    envPath: string | undefined,
  ) => Promise<string | null>;
  /** Force-disable direnv resolution regardless of vault settings */
  disableDirenv?: boolean;
  /** Explicit path/command override for the built-in `notist` LSP server */
  notistBin?: string;
  /** Optional allowlist of LSP server IDs (e.g. `["notist"]` for headless reader) */
  allowedServerIds?: readonly string[];
}

export class LspManager {
  private rootPath: string | null = null;
  private settings: WorkspaceSettings = { ...DEFAULT_WORKSPACE_SETTINGS };
  private servers = new Map<string, ManagedServerEntry>();
  private diagnosticsMirror = new Map<string, Map<string, LspDiagnostic[]>>();
  private workspaceEpoch = 0;
  private envCache: {
    key: string;
    promise: Promise<NodeJS.ProcessEnv>;
    listeners: Set<(message: string) => void>;
    latestProgress?: string;
    settled: boolean;
  } | null = null;
  private logs: LspLogEntry[] = [];
  private nextLogId = 1;
  private emitter: LspManagerEmitter;
  private readonly resolveEnvFn: NonNullable<LspManagerDeps["resolveVaultEnv"]>;
  private readonly resolveCommandFn: NonNullable<
    LspManagerDeps["resolveCommandPath"]
  >;
  private readonly disableDirenv: boolean;
  private readonly notistBin: string | null;
  private readonly allowedServerIds: Set<string> | null;

  constructor(emitter?: Partial<LspManagerEmitter>, deps?: LspManagerDeps) {
    this.emitter = {
      onNotification: emitter?.onNotification ?? (() => {}),
      onStatusChanged: emitter?.onStatusChanged ?? (() => {}),
      onLog: emitter?.onLog ?? (() => {}),
    };
    this.resolveEnvFn =
      deps?.resolveVaultEnv ??
      ((rootPath, useDirenv, onLog, onProgress) =>
        resolveVaultEnv(rootPath, useDirenv, onLog, { onProgress }));
    this.resolveCommandFn = deps?.resolveCommandPath ?? resolveCommandPath;
    this.disableDirenv =
      deps?.disableDirenv ?? process.env.CELESTITE_LSP_USE_DIRENV === "0";
    this.notistBin = deps?.notistBin?.trim() || null;
    this.allowedServerIds = deps?.allowedServerIds
      ? new Set(deps.allowedServerIds)
      : null;
  }

  setEmitter(emitter: LspManagerEmitter): void {
    this.emitter = emitter;
  }

  private log(serverId: string, level: LspLogLevel, message: string): void {
    const entry: LspLogEntry = {
      id: this.nextLogId++,
      timestamp: Date.now(),
      serverId,
      level,
      message,
    };
    this.logs.push(entry);
    if (this.logs.length > MAX_LOG_ENTRIES) {
      this.logs.splice(0, this.logs.length - MAX_LOG_ENTRIES);
    }
    this.emitter.onLog(entry);
  }

  getLogs(serverId?: string): LspLogEntry[] {
    if (!serverId) return [...this.logs];
    return this.logs.filter(
      (entry) => entry.serverId === serverId || entry.serverId === "system",
    );
  }

  clearLogs(serverId?: string): void {
    if (!serverId) {
      this.logs = [];
      return;
    }
    this.logs = this.logs.filter((entry) => entry.serverId !== serverId);
  }

  private clearRuntimeMeta(entry: ManagedServerEntry): void {
    entry.resolvedCommand = undefined;
    entry.pid = undefined;
    entry.serverInfo = undefined;
    entry.positionEncoding = undefined;
    entry.positionEncodingExplicit = undefined;
    entry.initDurationMs = undefined;
    entry.capabilities = undefined;
  }

  private toStatus(entry: ManagedServerEntry): LspServerStatus {
    return {
      serverId: entry.config.id,
      name: entry.config.name,
      state: entry.state,
      command: entry.config.command,
      args: [...entry.config.args],
      ...(entry.resolvedCommand
        ? { resolvedCommand: entry.resolvedCommand }
        : {}),
      ...(entry.pid !== undefined ? { pid: entry.pid } : {}),
      ...(entry.serverInfo ? { serverInfo: entry.serverInfo } : {}),
      ...(entry.positionEncoding
        ? { positionEncoding: entry.positionEncoding }
        : {}),
      ...(entry.positionEncodingExplicit !== undefined
        ? { positionEncodingExplicit: entry.positionEncodingExplicit }
        : {}),
      ...(entry.initDurationMs !== undefined
        ? { initDurationMs: entry.initDurationMs }
        : {}),
      ...(entry.capabilities ? { capabilities: entry.capabilities } : {}),
      ...(entry.message ? { message: entry.message } : {}),
    };
  }

  private emitStatus(entry: ManagedServerEntry): void {
    this.emitter.onStatusChanged(this.toStatus(entry));
  }

  private syncEntriesFromSettings(): void {
    const allConfigs = resolveLspServerConfigs(this.settings.lspServers).map(
      (config) =>
        config.id === "notist" && this.notistBin
          ? { ...config, command: this.notistBin }
          : config,
    );
    const configs = this.allowedServerIds
      ? allConfigs.filter((c) => this.allowedServerIds!.has(c.id))
      : allConfigs;
    const activeIds = new Set(configs.map((c) => c.id));

    for (const [id, entry] of Array.from(this.servers.entries())) {
      if (!activeIds.has(id)) {
        void this.stopEntry(entry);
        this.servers.delete(id);
      }
    }

    for (const config of configs) {
      const existing = this.servers.get(config.id);
      if (!existing) {
        this.servers.set(config.id, {
          config,
          state: "idle",
          process: null,
          startingPromise: null,
          crashTimestamps: [],
          stopping: false,
        });
        continue;
      }

      const needsStop =
        !config.enabled || !sameConfigForProcess(existing.config, config);
      existing.config = config;
      if (needsStop) {
        existing.crashTimestamps = [];
        void this.stopEntry(existing);
      }
    }
  }

  async setWorkspace(
    rootPath: string,
    settings: WorkspaceSettings,
  ): Promise<void> {
    this.workspaceEpoch += 1;
    this.rootPath = rootPath;
    this.settings = settings;
    this.envCache = null;

    await this.stopAllServers();
    this.servers.clear();
    this.diagnosticsMirror.clear();
    this.syncEntriesFromSettings();
    this.log("system", "info", `Workspace switched to ${rootPath}`);
    for (const entry of this.servers.values()) {
      this.emitStatus(entry);
    }
  }

  async clearWorkspace(): Promise<void> {
    this.workspaceEpoch += 1;
    this.rootPath = null;
    this.envCache = null;
    await this.stopAllServers();
    this.servers.clear();
    this.diagnosticsMirror.clear();
  }

  updateSettings(settings: WorkspaceSettings): void {
    const direnvChanged = this.settings.lspUseDirenv !== settings.lspUseDirenv;
    this.settings = settings;
    if (direnvChanged) {
      this.envCache = null;
    }
    this.syncEntriesFromSettings();
    for (const entry of this.servers.values()) {
      this.emitStatus(entry);
    }
  }

  listStatus(): LspServerStatus[] {
    if (this.servers.size === 0) {
      this.syncEntriesFromSettings();
    }
    return Array.from(this.servers.values()).map((entry) =>
      this.toStatus(entry),
    );
  }

  getServerStatus(serverId: string): LspServerStatus | undefined {
    const entry = this.servers.get(serverId);
    return entry ? this.toStatus(entry) : undefined;
  }

  getRootPath(): string | null {
    return this.rootPath;
  }

  getServerConfigForPath(relPath: string): LspServerConfig | null {
    const matched = findMatchingLspServer(relPath, this.settings.lspServers);
    if (!matched) return null;
    if (this.allowedServerIds && !this.allowedServerIds.has(matched.id)) {
      return null;
    }
    if (matched.id === "notist" && this.notistBin) {
      return { ...matched, command: this.notistBin };
    }
    return matched;
  }

  recordDiagnostics(
    serverId: string,
    uri: string,
    diagnostics: LspDiagnostic[],
  ): void {
    let byUri = this.diagnosticsMirror.get(serverId);
    if (!byUri) {
      byUri = new Map();
      this.diagnosticsMirror.set(serverId, byUri);
    }
    if (diagnostics.length === 0) {
      byUri.delete(uri);
    } else {
      byUri.set(uri, diagnostics);
    }
  }

  getDiagnostics(options?: {
    serverId?: string;
    uri?: string;
  }): Array<{ serverId: string; uri: string; diagnostics: LspDiagnostic[] }> {
    const out: Array<{
      serverId: string;
      uri: string;
      diagnostics: LspDiagnostic[];
    }> = [];
    for (const [serverId, byUri] of this.diagnosticsMirror.entries()) {
      if (options?.serverId && options.serverId !== serverId) continue;
      for (const [uri, diagnostics] of byUri.entries()) {
        if (options?.uri && options.uri !== uri) continue;
        if (diagnostics.length > 0) {
          out.push({ serverId, uri, diagnostics: [...diagnostics] });
        }
      }
    }
    return out;
  }

  getDiagnosticsSummary(): {
    errors: number;
    warnings: number;
    infos: number;
    hints: number;
    filesWithDiagnostics: number;
  } {
    let errors = 0;
    let warnings = 0;
    let infos = 0;
    let hints = 0;
    const files = new Set<string>();
    for (const byUri of this.diagnosticsMirror.values()) {
      for (const [uri, list] of byUri.entries()) {
        if (list.length === 0) continue;
        files.add(uri);
        for (const d of list) {
          const sev = d.severity ?? 1;
          if (sev === 1) errors += 1;
          else if (sev === 2) warnings += 1;
          else if (sev === 3) infos += 1;
          else hints += 1;
        }
      }
    }
    return {
      errors,
      warnings,
      infos,
      hints,
      filesWithDiagnostics: files.size,
    };
  }

  async resolveWorkspaceTool(command: string) {
    const cwd = this.rootPath;
    const epoch = this.workspaceEpoch;
    if (!cwd) throw new Error("Open a workspace to preview slides.");
    const env = await this.getEnvForRoot(cwd, "system", () => {});
    const targetCmd =
      command === "notist" && this.notistBin ? this.notistBin : command;
    const executable = await this.resolveCommandFn(targetCmd, env.PATH);
    if (epoch !== this.workspaceEpoch) throw new Error("Workspace changed.");
    if (!executable)
      throw new Error(targetCmd + " was not found on the workspace PATH.");
    return { cwd, env, executable };
  }

  private getEnvForRoot(
    rootPath: string,
    serverId: string,
    onProgress: (message: string) => void,
  ): Promise<NodeJS.ProcessEnv> {
    const effectiveUseDirenv =
      !this.disableDirenv && this.settings.lspUseDirenv;
    const key = `${rootPath}::${effectiveUseDirenv ? "1" : "0"}`;
    if (this.envCache && this.envCache.key === key) {
      if (!this.envCache.settled) {
        if (this.envCache.latestProgress) {
          onProgress(this.envCache.latestProgress);
        }
        this.envCache.listeners.add(onProgress);
      }
      return this.envCache.promise;
    }

    const listeners = new Set<(message: string) => void>([onProgress]);
    const cacheEntry: NonNullable<LspManager["envCache"]> = {
      key,
      promise: Promise.resolve({ ...process.env }),
      listeners,
      settled: false,
    };

    const promise = this.resolveEnvFn(
      rootPath,
      effectiveUseDirenv,
      (level, message) => this.log(serverId, level, message),
      (message) => {
        if (cacheEntry.settled) return;
        cacheEntry.latestProgress = message;
        for (const listener of cacheEntry.listeners) {
          listener(message);
        }
      },
    ).finally(() => {
      cacheEntry.settled = true;
      cacheEntry.listeners.clear();
      cacheEntry.latestProgress = undefined;
    });

    cacheEntry.promise = promise;
    this.envCache = cacheEntry;
    return promise;
  }

  async ensureStarted(serverId: string): Promise<LspServerStatus> {
    if (this.servers.size === 0) {
      this.syncEntriesFromSettings();
    }
    const entry = this.servers.get(serverId);
    if (!entry) {
      return {
        serverId,
        name: serverId,
        state: "unavailable",
        command: "",
        message: `Unknown LSP server "${serverId}"`,
      };
    }
    if (!this.rootPath) {
      return this.toStatus(entry);
    }
    if (!entry.config.enabled) {
      return {
        ...this.toStatus(entry),
        state: "idle",
        message: "Disabled in settings",
      };
    }
    if (entry.state === "ready" && entry.process) {
      return this.toStatus(entry);
    }
    if (entry.startingPromise) {
      return entry.startingPromise;
    }
    if (entry.state === "unavailable") {
      return this.toStatus(entry);
    }

    const now = Date.now();
    entry.crashTimestamps = entry.crashTimestamps.filter(
      (ts) => now - ts < CRASH_WINDOW_MS,
    );
    if (entry.crashTimestamps.length >= MAX_CRASHES_IN_WINDOW) {
      entry.state = "error";
      entry.message =
        entry.message ||
        `Crashed ${MAX_CRASHES_IN_WINDOW} times recently; click to restart`;
      this.emitStatus(entry);
      return this.toStatus(entry);
    }

    const startEpoch = this.workspaceEpoch;
    const rootPath = this.rootPath;

    const startTask = (async (): Promise<LspServerStatus> => {
      const setStartupStage = (message: string) => {
        if (this.workspaceEpoch !== startEpoch || entry.state !== "starting") {
          return;
        }
        if (entry.message === message) return;
        entry.message = message;
        this.emitStatus(entry);
      };

      entry.state = "starting";
      entry.message = undefined;
      this.clearRuntimeMeta(entry);
      this.emitStatus(entry);

      const env = await this.getEnvForRoot(rootPath, serverId, (msg) => {
        setStartupStage(msg);
      });
      if (this.workspaceEpoch !== startEpoch || !entry.config.enabled) {
        entry.state = "idle";
        entry.message = undefined;
        this.emitStatus(entry);
        return this.toStatus(entry);
      }

      setStartupStage(`Resolving ${entry.config.command}…`);
      const resolvedBin = await this.resolveCommandFn(
        entry.config.command,
        env.PATH,
      );
      if (this.workspaceEpoch !== startEpoch || !entry.config.enabled) {
        entry.state = "idle";
        entry.message = undefined;
        this.emitStatus(entry);
        return this.toStatus(entry);
      }
      if (!resolvedBin) {
        let hint = `Command "${entry.config.command}" not found in PATH`;
        if (entry.config.command === "notist") {
          for (const relCandidate of [
            "target/release/notist",
            "target/debug/notist",
          ]) {
            const localBin = join(rootPath, relCandidate);
            if (await isExecutableFile(localBin)) {
              hint += ` (found local build at ${localBin} — configure it in Settings → Language Servers)`;
              break;
            }
          }
        }
        entry.state = "unavailable";
        entry.message = hint;
        this.clearRuntimeMeta(entry);
        this.log(serverId, "warn", hint);
        this.emitStatus(entry);
        return this.toStatus(entry);
      }

      setStartupStage(`Starting ${entry.config.command}…`);
      this.log(
        serverId,
        "info",
        `Spawning ${resolvedBin}${entry.config.args.length ? ` ${entry.config.args.join(" ")}` : ""} (cwd: ${rootPath})`,
      );

      let spawnErr: NodeJS.ErrnoException | null = null;
      const proc = new LspServerProcess(
        entry.config,
        resolvedBin,
        rootPath,
        env,
        {
          onNotification: (method, params) => {
            if (this.workspaceEpoch !== startEpoch) return;
            if (method === "textDocument/publishDiagnostics") {
              const diagParams = params as
                { uri?: string; diagnostics?: LspDiagnostic[] } | undefined;
              const diagnostics = Array.isArray(diagParams?.diagnostics)
                ? diagParams.diagnostics
                : [];
              if (typeof diagParams?.uri === "string" && diagParams.uri) {
                this.recordDiagnostics(serverId, diagParams.uri, diagnostics);
              }
              this.log(
                serverId,
                "rpc",
                `← publishDiagnostics ${summarizeUri(diagParams?.uri, rootPath)} (${diagnostics.length})`,
              );
            } else if (
              method === "window/logMessage" ||
              method === "window/showMessage"
            ) {
              const msgParams = params as
                { type?: number; message?: string } | undefined;
              if (msgParams?.message) {
                const lvl: LspLogLevel =
                  msgParams.type === 1
                    ? "error"
                    : msgParams.type === 2
                      ? "warn"
                      : "info";
                this.log(serverId, lvl, `[server] ${msgParams.message}`);
              }
            }
            if (FORWARDED_NOTIFICATIONS.has(method)) {
              this.emitter.onNotification({ serverId, method, params });
            }
          },
          onStderr: (line) => {
            if (this.workspaceEpoch !== startEpoch) return;
            this.log(serverId, "stderr", line);
          },
          onSpawnError: (err) => {
            spawnErr = err;
            if (entry.process === proc) {
              entry.process = null;
            }
            if (err.code === "ENOENT") {
              entry.state = "unavailable";
              entry.message = `Command "${entry.config.command}" not found in PATH`;
            } else {
              entry.state = "error";
              entry.message = err.message;
            }
            this.clearRuntimeMeta(entry);
            this.log(serverId, "error", `Spawn failed: ${entry.message}`);
            this.emitStatus(entry);
          },
          onExit: (code, signal, stderr) => {
            if (entry.process === proc) {
              entry.process = null;
            }
            if (entry.stopping || this.workspaceEpoch !== startEpoch) {
              this.log(serverId, "info", `Stopped (${signal ?? code ?? "0"})`);
              return;
            }
            if (spawnErr) return;

            entry.crashTimestamps.push(Date.now());
            this.clearRuntimeMeta(entry);
            this.diagnosticsMirror.delete(serverId);
            entry.state = "error";
            const detail = stderr
              ? stderr.split(/\r?\n/).slice(-2).join(" | ")
              : `exited with ${signal ?? code ?? "unknown"}`;
            entry.message = detail;
            this.log(
              serverId,
              "error",
              `Process exited unexpectedly: ${detail}`,
            );
            this.emitStatus(entry);
          },
        },
      );

      entry.process = proc;
      entry.resolvedCommand = resolvedBin;
      entry.pid = proc.getPid();

      try {
        setStartupStage("Initializing LSP…");
        const rootUri = pathToFileURL(rootPath).href;
        const initStartedAt = Date.now();
        const initResult = (await proc.request(
          "initialize",
          {
            processId: process.pid,
            clientInfo: {
              name: "Celestite",
              version: "0.1.0",
            },
            rootPath,
            rootUri,
            workspaceFolders: [
              {
                uri: rootUri,
                name: basename(rootPath) || rootPath,
              },
            ],
            ...(entry.config.initializationOptions
              ? { initializationOptions: entry.config.initializationOptions }
              : {}),
            capabilities: {
              general: {
                positionEncodings: ["utf-16"],
              },
              window: {
                workDoneProgress: true,
              },
              workspace: {
                semanticTokens: { refreshSupport: true },
                workspaceFolders: true,
                configuration: true,
                symbol: {
                  dynamicRegistration: false,
                },
                didChangeWatchedFiles: {
                  dynamicRegistration: false,
                },
              },
              textDocument: {
                synchronization: {
                  dynamicRegistration: false,
                  willSave: false,
                  willSaveWaitUntil: false,
                  didSave: true,
                },
                hover: {
                  dynamicRegistration: false,
                  contentFormat: ["markdown", "plaintext"],
                },
                completion: {
                  dynamicRegistration: false,
                  completionItem: {
                    snippetSupport: false,
                    commitCharactersSupport: true,
                    documentationFormat: ["markdown", "plaintext"],
                    deprecatedSupport: true,
                    insertReplaceSupport: true,
                  },
                },
                signatureHelp: {
                  dynamicRegistration: false,
                  signatureInformation: {
                    documentationFormat: ["markdown", "plaintext"],
                    parameterInformation: {
                      labelOffsetSupport: true,
                    },
                    activeParameterSupport: true,
                  },
                },
                definition: {
                  dynamicRegistration: false,
                  linkSupport: true,
                },
                references: {
                  dynamicRegistration: false,
                },
                documentSymbol: {
                  dynamicRegistration: false,
                  hierarchicalDocumentSymbolSupport: true,
                },
                codeAction: {
                  dynamicRegistration: false,
                  codeActionLiteralSupport: {
                    codeActionKind: {
                      valueSet: ["quickfix", "refactor", "source"],
                    },
                  },
                  isPreferredSupport: true,
                },
                rename: {
                  dynamicRegistration: false,
                  prepareSupport: true,
                },
                semanticTokens: {
                  dynamicRegistration: false,
                  requests: {
                    full: true,
                    range: false,
                  },
                  tokenTypes: [
                    "namespace",
                    "type",
                    "class",
                    "enum",
                    "interface",
                    "struct",
                    "typeParameter",
                    "parameter",
                    "variable",
                    "property",
                    "enumMember",
                    "function",
                    "method",
                    "macro",
                    "keyword",
                    "modifier",
                    "comment",
                    "string",
                    "number",
                    "regexp",
                    "operator",
                    "path",
                  ],
                  tokenModifiers: [
                    "declaration",
                    "definition",
                    "readonly",
                    "static",
                    "deprecated",
                    "defaultLibrary",
                  ],
                  formats: ["relative"],
                },
                publishDiagnostics: {
                  relatedInformation: true,
                  versionSupport: true,
                },
              },
            },
          },
          INIT_TIMEOUT_MS,
        )) as {
          capabilities?: LspServerCapabilities;
          serverInfo?: { name?: unknown; version?: unknown };
        } | null;

        if (this.workspaceEpoch !== startEpoch || entry.process !== proc) {
          void proc.stop();
          return this.toStatus(entry);
        }

        proc.notify("initialized", {});
        const caps = initResult?.capabilities ?? {};
        const rawServerInfo = initResult?.serverInfo;
        const serverInfo: LspServerInfo | undefined =
          rawServerInfo &&
          typeof rawServerInfo.name === "string" &&
          rawServerInfo.name
            ? {
                name: rawServerInfo.name,
                ...(typeof rawServerInfo.version === "string" &&
                rawServerInfo.version
                  ? { version: rawServerInfo.version }
                  : {}),
              }
            : undefined;
        const explicitEncoding =
          typeof caps.positionEncoding === "string" &&
          caps.positionEncoding.trim().length > 0
            ? caps.positionEncoding.trim()
            : undefined;

        entry.capabilities = caps;
        entry.serverInfo = serverInfo;
        entry.positionEncoding = explicitEncoding ?? "utf-16";
        entry.positionEncodingExplicit = Boolean(explicitEncoding);
        entry.initDurationMs = Date.now() - initStartedAt;
        entry.state = "ready";
        entry.message = undefined;
        this.log(
          serverId,
          "info",
          `Ready (${summarizeCapabilities(entry.capabilities)})`,
        );
        this.emitStatus(entry);
        return this.toStatus(entry);
      } catch (err) {
        if (entry.process === proc) {
          entry.process = null;
        }
        void proc.stop();
        const isMissingBinary =
          spawnErr !== null &&
          (spawnErr as NodeJS.ErrnoException).code === "ENOENT";
        if (!isMissingBinary) {
          entry.state = "error";
          this.clearRuntimeMeta(entry);
          entry.message =
            err instanceof Error ? err.message : "Failed to initialize LSP";
          this.log(serverId, "error", `Initialize failed: ${entry.message}`);
          this.emitStatus(entry);
        }
        return this.toStatus(entry);
      }
    })().finally(() => {
      if (entry.startingPromise === startTask) {
        entry.startingPromise = null;
      }
    });

    entry.startingPromise = startTask;
    return startTask;
  }

  async request(
    serverId: string,
    method: string,
    params?: unknown,
  ): Promise<unknown> {
    const status = await this.ensureStarted(serverId);
    if (status.state !== "ready") {
      throw new Error(
        status.message || `LSP server "${serverId}" is ${status.state}`,
      );
    }
    const entry = this.servers.get(serverId);
    if (!entry?.process) {
      throw new Error(`LSP server "${serverId}" process is not running`);
    }
    const label = summarizeRpcParams(method, params, this.rootPath);
    const startedAt = Date.now();
    try {
      const result = await entry.process.request(method, params);
      if (
        method !== "notist/editorDecor" &&
        method !== "textDocument/semanticTokens/full"
      ) {
        this.log(
          serverId,
          "rpc",
          `→ ${label} ⇒ ${summarizeRpcResult(method, result)} (${Date.now() - startedAt}ms)`,
        );
      }
      return result;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.log(
        serverId,
        "error",
        `→ ${label} ✕ ${msg} (${Date.now() - startedAt}ms)`,
      );
      throw err;
    }
  }

  async notify(
    serverId: string,
    method: string,
    params?: unknown,
  ): Promise<void> {
    const entry = this.servers.get(serverId);
    if (!entry) return;
    if (entry.state !== "ready" || !entry.process) {
      if (method === "textDocument/didOpen") {
        const status = await this.ensureStarted(serverId);
        if (status.state !== "ready") return;
      } else {
        return;
      }
    }
    if (method !== "workspace/didChangeWatchedFiles") {
      this.log(
        serverId,
        "rpc",
        `→ ${summarizeRpcParams(method, params, this.rootPath)}`,
      );
    }
    entry.process?.notify(method, params);
  }

  async restart(serverId: string): Promise<LspServerStatus> {
    this.envCache = null;
    const entry = this.servers.get(serverId);
    if (!entry) {
      return this.ensureStarted(serverId);
    }
    entry.crashTimestamps = [];
    await this.stopEntry(entry);
    entry.state = "idle";
    entry.message = undefined;
    this.emitStatus(entry);
    return this.ensureStarted(serverId);
  }

  async stop(serverId: string): Promise<void> {
    const entry = this.servers.get(serverId);
    if (!entry) return;
    await this.stopEntry(entry);
  }

  notifyWatchedFilesChanged(changes: LspFileEvent[]): void {
    if (!this.rootPath || changes.length === 0) return;
    for (const entry of this.servers.values()) {
      if (entry.state === "ready" && entry.process) {
        entry.process.notify("workspace/didChangeWatchedFiles", { changes });
      }
    }
  }

  notifyWorkspaceFilesChanged(absPaths?: string[]): void {
    if (!this.rootPath) return;
    const changes: LspFileEvent[] =
      absPaths && absPaths.length > 0
        ? absPaths.map((p) => ({ uri: pathToFileURL(p).href, type: 2 }))
        : [{ uri: pathToFileURL(this.rootPath).href, type: 2 }];
    this.notifyWatchedFilesChanged(changes);
  }

  private async stopEntry(entry: ManagedServerEntry): Promise<void> {
    const proc = entry.process;
    entry.process = null;
    this.clearRuntimeMeta(entry);
    this.diagnosticsMirror.delete(entry.config.id);
    entry.stopping = true;
    try {
      if (proc) {
        await proc.stop();
      }
    } finally {
      entry.stopping = false;
      entry.state = "idle";
      entry.message = undefined;
      this.emitStatus(entry);
    }
  }

  async stopAllServers(): Promise<void> {
    const entries = Array.from(this.servers.values());
    await Promise.all(entries.map((entry) => this.stopEntry(entry)));
  }

  dispose(): void {
    this.workspaceEpoch += 1;
    for (const entry of this.servers.values()) {
      entry.stopping = true;
      entry.process?.forceKill();
      entry.process = null;
    }
    this.servers.clear();
    this.diagnosticsMirror.clear();
  }
}
