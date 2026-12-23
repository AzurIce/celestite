import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import {
  access,
  constants,
  mkdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import {
  basename,
  delimiter,
  dirname,
  isAbsolute,
  join,
  resolve,
} from "node:path";
import { BrowserWindow, ipcMain } from "electron";
import {
  IPC_CHANNELS,
  type OrcaBotResolution,
  type OrcaBotSummary,
  type OrcaChatMessage,
  type OrcaMcpRegistrationResult,
  type OrcaReadSessionResult,
  type OrcaSendOptions,
  type OrcaSendResult,
  type OrcaSessionRecord,
  type OrcaStatusResult,
  type OrcaToolActivity,
  type OrcaTurnUpdateEvent,
} from "../shared/ipc";

const SESSION_PREFIX = "orca_session_id:";
const STRUCTURED_HANDLE_PREFIX = "structured-agent-session-";
const DEFAULT_CLI_TIMEOUT_MS = 30_000;
const AGENT_WAIT_TIMEOUT_SECS = 600;
const AGENT_WAIT_PROC_TIMEOUT_MS = (AGENT_WAIT_TIMEOUT_SECS + 15) * 1000;
const POLL_INTERVAL_MS = 900;
const MAX_FALLBACK_POLL_MS = 120_000;
const DEFAULT_READ_LIMIT = 100;
export const CELESTITE_MCP_TOOL_NAME = "celestite";
const DEFAULT_BOT_NAME = "Life";

export type OrcaBridgeErrorKind =
  "offline" | "chat_unavailable" | "cli_error" | "parse_error";

export class OrcaBridgeError extends Error {
  readonly kind: OrcaBridgeErrorKind;
  readonly code?: string;

  constructor(kind: OrcaBridgeErrorKind, message: string, code?: string) {
    super(message);
    this.name = "OrcaBridgeError";
    this.kind = kind;
    this.code = code;
  }
}

export interface CliExecResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
}

export type CliRunner = (
  command: string,
  args: readonly string[],
  options?: { timeoutMs?: number; detached?: boolean },
) => Promise<CliExecResult>;

export interface OrcaBridgeDeps {
  runCli?: CliRunner;
  resolveCliCommand?: () => Promise<string | null>;
  sessionsFilePath?: string;
  bridgeCommand?: string;
  pollIntervalMs?: number;
  waitTimeoutSecs?: number;
  onTurnUpdate?: (event: OrcaTurnUpdateEvent) => void;
}

function getNestedValue(obj: unknown, path: readonly string[]): unknown {
  let cur: unknown = obj;
  for (const key of path) {
    if (!cur || typeof cur !== "object" || Array.isArray(cur)) return undefined;
    cur = (cur as Record<string, unknown>)[key];
  }
  return cur;
}

function getNestedString(
  obj: unknown,
  path: readonly string[],
): string | undefined {
  const val = getNestedValue(obj, path);
  if (typeof val !== "string") return undefined;
  const trimmed = val.trim();
  return trimmed ? trimmed : undefined;
}

export function normalizeOrcaSessionId(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith(SESSION_PREFIX)) {
    return trimmed.slice(SESSION_PREFIX.length).trim();
  }
  if (trimmed.startsWith(STRUCTURED_HANDLE_PREFIX)) {
    return trimmed.slice(STRUCTURED_HANDLE_PREFIX.length).trim();
  }
  return trimmed;
}

const CHAT_UNAVAILABLE_PATTERNS = [
  "agent_unknown",
  "session_unknown",
  "chat_unknown",
  "no agent ",
  "not_found",
  "not found",
  "chat_not_found",
  "session_not_found",
  "agent_not_found",
  "unknown session",
  "unknown chat",
  "invalid session",
  "no such session",
  "no such chat",
  "chat_closed",
  "session_closed",
  "chat is closed",
  "chat closed",
  "closed chat",
  "take no mail",
  "takes no mail",
  "does not exist",
  "archived",
  "gone",
] as const;

export function isOrcaChatUnavailableError(
  code: string,
  message: string,
): boolean {
  const haystack = `${code.toLowerCase()} ${message.toLowerCase()}`;
  return CHAT_UNAVAILABLE_PATTERNS.some((pattern) =>
    haystack.includes(pattern),
  );
}

function formatCmdLabel(args: readonly string[]): string {
  if (args.length >= 2) return `${args[0]} ${args[1]}`;
  return args[0] ?? "";
}

export function parseOrcaCliJsonResponse(
  stdout: string,
  stderr: string,
  exitCode: number | null,
  cmdLabel: string,
  options?: { allowNonZeroJson?: boolean },
): Record<string, unknown> {
  const trimmedOut = stdout.trim();
  const trimmedErr = stderr.trim();

  if (trimmedOut) {
    try {
      const parsed = JSON.parse(trimmedOut) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const rec = parsed as Record<string, unknown>;
        if (rec.ok === false) {
          const errCode = getNestedString(rec, ["error", "code"]) ?? "";
          const errMsg =
            getNestedString(rec, ["error", "message"]) ??
            (typeof rec.error === "string" ? rec.error.trim() : "") ??
            trimmedOut;
          let detail = errCode ? `${errCode}: ${errMsg}` : errMsg;
          if (trimmedErr && !detail.includes(trimmedErr)) {
            detail = `${detail} (stderr: ${trimmedErr})`;
          }
          if (isOrcaChatUnavailableError(errCode, errMsg)) {
            throw new OrcaBridgeError(
              "chat_unavailable",
              detail,
              errCode || undefined,
            );
          }
          throw new OrcaBridgeError(
            "cli_error",
            `'${cmdLabel}' failed: ${detail}`,
            errCode || undefined,
          );
        }
        if (exitCode !== 0 && !options?.allowNonZeroJson) {
          const detail = trimmedErr || trimmedOut;
          if (isOrcaChatUnavailableError("", detail)) {
            throw new OrcaBridgeError("chat_unavailable", detail);
          }
          throw new OrcaBridgeError(
            "cli_error",
            `'${cmdLabel}' exited with ${exitCode ?? "unknown"}: ${detail}`,
          );
        }
        return rec;
      }
    } catch (err) {
      if (err instanceof OrcaBridgeError) throw err;
    }
  }

  if (exitCode !== 0) {
    const combined =
      trimmedErr && trimmedOut
        ? `${trimmedErr} | ${trimmedOut}`
        : trimmedErr || trimmedOut || "no output";
    if (isOrcaChatUnavailableError("", combined)) {
      throw new OrcaBridgeError("chat_unavailable", combined);
    }
    throw new OrcaBridgeError(
      "cli_error",
      `'${cmdLabel}' exited with ${exitCode ?? "unknown"}: ${combined}`,
    );
  }

  throw new OrcaBridgeError(
    "parse_error",
    `Expected JSON stdout from '${cmdLabel}', got: ${trimmedOut.slice(0, 200)}`,
  );
}

export interface ParsedBotToolsInfo {
  agent?: string;
  workspace?: string;
  ownTools: Array<{ name: string; detail?: string; remote?: boolean }>;
  problems?: Record<string, unknown>;
}

export function extractBotTargetFromToolsResponse(
  val: unknown,
): ParsedBotToolsInfo {
  const agent =
    getNestedString(val, ["result", "agent"]) ??
    getNestedString(val, ["agent"]);
  const workspace =
    getNestedString(val, ["result", "hostMcpWorkspaceKey"]) ??
    getNestedString(val, ["result", "workspaceKey"]) ??
    getNestedString(val, ["result", "worktreeId"]) ??
    getNestedString(val, ["hostMcpWorkspaceKey"]);

  const rawOwn =
    getNestedValue(val, ["result", "own"]) ??
    getNestedValue(val, ["result", "tools"]) ??
    getNestedValue(val, ["own"]);

  const ownTools: Array<{ name: string; detail?: string; remote?: boolean }> =
    [];
  if (Array.isArray(rawOwn)) {
    for (const item of rawOwn) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      const name = typeof rec.name === "string" ? rec.name.trim() : "";
      if (!name) continue;
      const detail =
        typeof rec.detail === "string"
          ? rec.detail.trim()
          : typeof rec.command === "string"
            ? rec.command.trim()
            : typeof rec.url === "string"
              ? rec.url.trim()
              : typeof rec.target === "string"
                ? rec.target.trim()
                : undefined;
      ownTools.push({
        name,
        ...(detail ? { detail } : {}),
        ...(typeof rec.remote === "boolean" ? { remote: rec.remote } : {}),
      });
    }
  } else if (rawOwn && typeof rawOwn === "object") {
    for (const [name, item] of Object.entries(
      rawOwn as Record<string, unknown>,
    )) {
      if (!name.trim()) continue;
      const detail =
        typeof item === "string"
          ? item.trim()
          : item && typeof item === "object"
            ? (getNestedString(item, ["detail"]) ??
              getNestedString(item, ["command"]) ??
              getNestedString(item, ["url"]))
            : undefined;
      ownTools.push({
        name: name.trim(),
        ...(detail ? { detail } : {}),
      });
    }
  }

  const rawProblems = getNestedValue(val, ["result", "problems"]);
  const problems =
    rawProblems &&
    typeof rawProblems === "object" &&
    !Array.isArray(rawProblems)
      ? (rawProblems as Record<string, unknown>)
      : undefined;

  return { agent, workspace, ownTools, problems };
}

export function extractBotsFromBotListResponse(val: unknown): OrcaBotSummary[] {
  const rawBots =
    getNestedValue(val, ["result", "bots"]) ?? getNestedValue(val, ["bots"]);
  if (!Array.isArray(rawBots)) return [];

  const bots: OrcaBotSummary[] = [];
  for (const item of rawBots) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const name =
      (typeof rec.name === "string" && rec.name.trim()) ||
      (typeof rec.id === "string" && rec.id.trim()) ||
      "";
    if (!name) continue;
    bots.push({
      name,
      ...(typeof rec.id === "string" && rec.id.trim()
        ? { id: rec.id.trim() }
        : {}),
      ...(typeof rec.agent === "string" && rec.agent.trim()
        ? { agent: rec.agent.trim() }
        : {}),
      ...(typeof rec.host === "string" && rec.host.trim()
        ? { host: rec.host.trim() }
        : {}),
      ...(typeof rec.online === "boolean" ? { online: rec.online } : {}),
    });
  }
  return bots;
}

export function extractBotWorkspaceFromWorktreePsResponse(
  val: unknown,
  botName: string,
): string | undefined {
  const rawWorktrees =
    getNestedValue(val, ["result", "worktrees"]) ??
    getNestedValue(val, ["worktrees"]);
  if (!Array.isArray(rawWorktrees)) return undefined;

  for (const wt of rawWorktrees) {
    if (!wt || typeof wt !== "object") continue;
    const rec = wt as Record<string, unknown>;
    const displayName =
      typeof rec.displayName === "string" ? rec.displayName.trim() : "";
    if (displayName !== botName) continue;
    const candidate =
      getNestedString(rec, ["address", "worktree"]) ??
      getNestedString(rec, ["id"]);
    if (candidate && candidate.startsWith("folder:")) {
      return candidate;
    }
  }
  return undefined;
}

export function extractSessionIdFromLaunchResponse(val: unknown): string {
  const outcomeKind =
    getNestedString(val, ["result", "outcome", "kind"]) ??
    getNestedString(val, ["result", "launch", "outcome", "kind"]);
  if (outcomeKind === "terminal") {
    const detail =
      getNestedString(val, ["result", "receipt", "detail"]) ??
      getNestedString(val, ["result", "launch", "receipt", "detail"]) ??
      "agent launch fell back to a terminal";
    throw new OrcaBridgeError(
      "cli_error",
      `Agent launch created a terminal instead of a structured chat: ${detail}`,
    );
  }

  const directPaths: readonly (readonly string[])[] = [
    ["result", "outcome", "sessionId"],
    ["result", "outcome", "session_id"],
    ["result", "outcome", "orcaSessionId"],
    ["result", "launch", "outcome", "sessionId"],
    ["result", "launch", "outcome", "session_id"],
    ["result", "launch", "outcome", "orcaSessionId"],
    ["result", "sessionId"],
    ["result", "session_id"],
    ["result", "orcaSessionId"],
    ["result", "chatId"],
    ["result", "chat_id"],
    ["sessionId"],
    ["chatId"],
  ];

  for (const path of directPaths) {
    const raw = getNestedString(val, path);
    if (raw) {
      const normalized = normalizeOrcaSessionId(raw);
      if (normalized) return normalized;
    }
  }

  const handlePaths: readonly (readonly string[])[] = [
    ["result", "outcome", "handle"],
    ["result", "outcome", "tabId"],
    ["result", "launch", "outcome", "handle"],
  ];

  for (const path of handlePaths) {
    const raw = getNestedString(val, path);
    if (!raw) continue;
    if (
      raw.startsWith(STRUCTURED_HANDLE_PREFIX) ||
      raw.startsWith(SESSION_PREFIX)
    ) {
      const normalized = normalizeOrcaSessionId(raw);
      if (normalized) return normalized;
    }
  }

  throw new OrcaBridgeError(
    "parse_error",
    `Could not extract session ID from agent launch response`,
  );
}

export function extractSendResultFromResponse(
  sessionId: string,
  val: unknown,
): OrcaSendResult {
  const requestId =
    getNestedString(val, ["result", "requestId"]) ??
    getNestedString(val, ["result", "request_id"]) ??
    getNestedString(val, ["result", "receipt", "requestId"]) ??
    getNestedString(val, ["requestId"]) ??
    getNestedString(val, ["request_id"]);
  const rawQueued = getNestedValue(val, ["result", "queued"]);
  const state =
    getNestedString(val, ["result", "state"]) ??
    getNestedString(val, ["result", "status"]);
  return {
    sessionId,
    ...(requestId ? { requestId } : {}),
    ...(typeof rawQueued === "boolean" ? { queued: rawQueued } : {}),
    ...(state ? { state } : {}),
  };
}

function extractEntryText(entry: Record<string, unknown>): string {
  for (const field of ["text", "body", "message", "content"]) {
    const val = entry[field];
    if (typeof val === "string") return val;
    if (Array.isArray(val)) {
      const parts: string[] = [];
      for (const block of val) {
        if (typeof block === "string") {
          parts.push(block);
        } else if (block && typeof block === "object") {
          const bRec = block as Record<string, unknown>;
          if (typeof bRec.text === "string") {
            parts.push(bRec.text);
          }
        }
      }
      if (parts.length > 0) return parts.join("\n");
    }
  }
  return "";
}

const ORCA_AGENT_MAIL_BOX_HEADER_RE = /^─{3,}\s*From:\s/i;
const ORCA_AGENT_MAIL_ASCII_HEADER_RE = /^-{3,}\s*From:\s/i;
const ORCA_INTERNAL_PREFIX_RE =
  /^\[(?:Agent mail(?:[\].:\s]|$)|Orca:|System:)/i;

export function isInternalOrcaMessage(
  role: "user" | "assistant" | "system",
  text: string,
): boolean {
  const trimmed = text.trim();
  if (!trimmed) return true;

  if (role === "assistant") {
    return trimmed === "NO_REPLY";
  }

  if (ORCA_AGENT_MAIL_BOX_HEADER_RE.test(trimmed)) {
    return true;
  }

  if (
    ORCA_AGENT_MAIL_ASCII_HEADER_RE.test(trimmed) &&
    (/\[Agent mail\b/i.test(trimmed) ||
      /\[Payload:/i.test(trimmed) ||
      /\[Reply:/i.test(trimmed))
  ) {
    return true;
  }

  if (ORCA_INTERNAL_PREFIX_RE.test(trimmed)) {
    return true;
  }

  return false;
}

export function parseAgentReadResponse(
  sessionId: string,
  val: unknown,
): OrcaReadSessionResult {
  const resultObj =
    (getNestedValue(val, ["result"]) as Record<string, unknown> | undefined) ??
    (val && typeof val === "object" ? (val as Record<string, unknown>) : {});

  const state =
    (typeof resultObj.state === "string" && resultObj.state.trim()) ||
    (typeof resultObj.status === "string" && resultObj.status.trim()) ||
    "idle";
  const limited = Boolean(resultObj.limited);
  const working = isWorkingAgentState(state);

  const rawEntries = Array.isArray(resultObj.entries)
    ? resultObj.entries
    : Array.isArray(resultObj.messages)
      ? resultObj.messages
      : [];

  const messages: OrcaChatMessage[] = [];
  let turnTools: OrcaToolActivity[] = [];

  for (let i = 0; i < rawEntries.length; i++) {
    const raw = rawEntries[i];
    if (!raw || typeof raw !== "object") continue;
    const rec = raw as Record<string, unknown>;
    const kind =
      typeof rec.kind === "string"
        ? rec.kind.toLowerCase()
        : typeof rec.type === "string"
          ? rec.type.toLowerCase()
          : "";
    const roleField =
      typeof rec.role === "string" ? rec.role.toLowerCase() : "";

    if (kind === "tool" || kind === "tool_call" || kind === "tool_use") {
      const toolName =
        (typeof rec.name === "string" && rec.name.trim()) ||
        (typeof rec.tool === "string" && rec.tool.trim()) ||
        "tool";
      const toolState =
        (typeof rec.state === "string" && rec.state.trim()) ||
        (typeof rec.status === "string" && rec.status.trim()) ||
        "running";
      const detail =
        (typeof rec.detail === "string" && rec.detail.trim()) ||
        (typeof rec.summary === "string" && rec.summary.trim()) ||
        undefined;
      turnTools.push({
        name: toolName,
        state: toolState,
        ...(detail ? { detail } : {}),
      });
      continue;
    }

    if (kind === "thinking" || kind === "thought" || kind === "reasoning") {
      continue;
    }

    let role: "user" | "assistant" | "system" | null = null;
    if (roleField === "user" || kind === "user" || kind === "human") {
      role = "user";
    } else if (
      roleField === "assistant" ||
      kind === "assistant" ||
      kind === "agent" ||
      kind === "reply" ||
      kind === "message" ||
      kind === "text"
    ) {
      role = "assistant";
    } else if (roleField === "system" || kind === "system") {
      role = "system";
    }

    if (!role) continue;
    if (role === "user") {
      // Every user turn or internal agent-mail wakeup starts a fresh tool cycle.
      turnTools = [];
    }

    const text = extractEntryText(rec).trim();
    if (!text || isInternalOrcaMessage(role, text)) continue;

    const id =
      (typeof rec.id === "string" && rec.id.trim()) ||
      `${sessionId}:${i}:${role}`;
    const timestamp =
      typeof rec.timestamp === "number"
        ? rec.timestamp
        : typeof rec.createdAt === "number"
          ? rec.createdAt
          : undefined;

    messages.push({
      id,
      role,
      text,
      ...(timestamp !== undefined ? { timestamp } : {}),
      ...(kind ? { rawKind: kind } : {}),
    });
  }

  return {
    sessionId,
    state,
    messages,
    activeTools: working ? turnTools.slice(-8) : [],
    limited,
  };
}

export function isWorkingAgentState(state: string): boolean {
  const lower = state.toLowerCase();
  return (
    lower === "working" ||
    lower === "running" ||
    lower === "busy" ||
    lower === "queued" ||
    lower === "starting" ||
    lower === "thinking"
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

export async function resolveExecutableInPath(
  command: string,
  envPath: string | undefined = process.env.PATH,
): Promise<string | null> {
  if (!command) return null;
  if (isAbsolute(command) || command.includes("/") || command.includes("\\")) {
    return (await isExecutableFile(command)) ? command : null;
  }
  if (!envPath) return null;
  for (const dir of envPath.split(delimiter).filter(Boolean)) {
    const candidate = join(dir, command);
    if (await isExecutableFile(candidate)) {
      return candidate;
    }
  }
  return null;
}

export async function resolveOrcaCliCommand(
  env: NodeJS.ProcessEnv = process.env,
  resolver: (
    command: string,
    envPath?: string,
  ) => Promise<string | null> = resolveExecutableInPath,
): Promise<string | null> {
  const explicit = env.ORCA_CLI_COMMAND?.trim();
  if (explicit) {
    return explicit;
  }
  for (const candidate of ["orca-ide", "orca"]) {
    const found = await resolver(candidate, env.PATH);
    if (found) return found;
  }
  return null;
}

export function resolveMcpBridgeScriptPath(): string {
  const candidates = [
    join(import.meta.dirname, "../bin/celestite-mcp-bridge.mjs"),
    resolve(process.cwd(), "out/bin/celestite-mcp-bridge.mjs"),
    resolve(process.cwd(), "scripts/celestite-mcp-bridge.mjs"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return candidates[candidates.length - 1]!;
}

export function formatMcpBridgeCommand(scriptPath: string): string {
  const quoted = /\s/.test(scriptPath) ? `"${scriptPath}"` : scriptPath;
  return `node ${quoted}`;
}

export function defaultRunCli(
  command: string,
  args: readonly string[],
  options?: { timeoutMs?: number; detached?: boolean },
): Promise<CliExecResult> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(command, [...args], {
      stdio: options?.detached ? "ignore" : ["ignore", "pipe", "pipe"],
      detached: Boolean(options?.detached),
      windowsHide: true,
    });

    if (options?.detached) {
      child.unref();
      resolvePromise({ stdout: "", stderr: "", exitCode: 0 });
      return;
    }

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let settled = false;

    const timeoutMs = options?.timeoutMs ?? DEFAULT_CLI_TIMEOUT_MS;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill("SIGTERM");
      } catch {
        // Ignore kill failures
      }
      rejectPromise(
        new OrcaBridgeError(
          "cli_error",
          `Command timed out after ${Math.round(timeoutMs / 1000)}s: ${command} ${formatCmdLabel(args)}`,
        ),
      );
    }, timeoutMs);

    child.stdout?.on("data", (chunk: Buffer) => {
      stdoutChunks.push(chunk);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderrChunks.push(chunk);
    });

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rejectPromise(
        new OrcaBridgeError(
          "cli_error",
          `Failed to spawn '${command}': ${err.message}`,
        ),
      );
    });

    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise({
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        exitCode: code,
      });
    });
  });
}

interface PersistedOrcaSessionsFile {
  version: 1;
  sessions: OrcaSessionRecord[];
}

interface ActivePollHandle {
  cancelled: boolean;
  timer: ReturnType<typeof setTimeout> | null;
}

export class OrcaBridgeService {
  private readonly runCli: CliRunner;
  private readonly resolveCliFn: () => Promise<string | null>;
  private readonly sessionsFilePathOverride?: string;
  private readonly bridgeCommandOverride?: string;
  private readonly pollIntervalMs: number;
  private readonly waitTimeoutSecs: number;
  private onTurnUpdate: (event: OrcaTurnUpdateEvent) => void;
  private cachedCliCommand: string | null | undefined = undefined;
  private sessionWriteQueue: Promise<void> = Promise.resolve();
  private activePolls = new Map<string, ActivePollHandle>();

  constructor(deps: OrcaBridgeDeps = {}) {
    this.runCli = deps.runCli ?? defaultRunCli;
    this.resolveCliFn =
      deps.resolveCliCommand ?? (() => resolveOrcaCliCommand());
    this.sessionsFilePathOverride = deps.sessionsFilePath;
    this.bridgeCommandOverride = deps.bridgeCommand;
    this.pollIntervalMs = deps.pollIntervalMs ?? POLL_INTERVAL_MS;
    this.waitTimeoutSecs = deps.waitTimeoutSecs ?? AGENT_WAIT_TIMEOUT_SECS;
    this.onTurnUpdate = deps.onTurnUpdate ?? (() => {});
  }

  setTurnUpdateEmitter(listener: (event: OrcaTurnUpdateEvent) => void): void {
    this.onTurnUpdate = listener;
  }

  private getSessionsFilePath(): string {
    if (this.sessionsFilePathOverride) return this.sessionsFilePathOverride;
    return join(homedir(), ".config", "celestite", "orca-sessions.json");
  }

  getBridgeCommand(): string {
    if (this.bridgeCommandOverride) return this.bridgeCommandOverride;
    return formatMcpBridgeCommand(resolveMcpBridgeScriptPath());
  }

  private async getCliCommand(forceRefresh = false): Promise<string | null> {
    if (!forceRefresh && this.cachedCliCommand !== undefined) {
      return this.cachedCliCommand;
    }
    this.cachedCliCommand = await this.resolveCliFn();
    return this.cachedCliCommand;
  }

  private async runJson(
    args: readonly string[],
    options?: { timeoutMs?: number; allowNonZeroJson?: boolean },
  ): Promise<{ json: Record<string, unknown>; exitCode: number | null }> {
    const cli = await this.getCliCommand();
    if (!cli) {
      throw new OrcaBridgeError(
        "offline",
        "Orca CLI (`orca-ide` / `orca`) not found in PATH",
      );
    }
    const label = formatCmdLabel(args);
    const res = await this.runCli(cli, args, {
      timeoutMs: options?.timeoutMs ?? DEFAULT_CLI_TIMEOUT_MS,
    });
    const json = parseOrcaCliJsonResponse(
      res.stdout,
      res.stderr,
      res.exitCode,
      label,
      { allowNonZeroJson: options?.allowNonZeroJson },
    );
    return { json, exitCode: res.exitCode };
  }

  async getStatus(): Promise<OrcaStatusResult> {
    const cli = await this.getCliCommand(true);
    if (!cli) {
      return {
        available: false,
        running: false,
        cliCommand: null,
        bots: [],
        defaultBot: DEFAULT_BOT_NAME,
        error: "Orca CLI (orca-ide / orca) not found in PATH",
      };
    }

    try {
      const { json } = await this.runJson(["status", "--json"], {
        timeoutMs: 8_000,
      });
      const resultObj =
        (getNestedValue(json, ["result"]) as
          Record<string, unknown> | undefined) ?? json;
      const running =
        resultObj.running !== false &&
        resultObj.connected !== false &&
        resultObj.status !== "stopped" &&
        resultObj.status !== "offline";
      if (!running) {
        return {
          available: true,
          running: false,
          cliCommand: cli,
          bots: [],
          defaultBot: DEFAULT_BOT_NAME,
          error: "Orca is not running",
        };
      }
    } catch (err) {
      return {
        available: true,
        running: false,
        cliCommand: cli,
        bots: [],
        defaultBot: DEFAULT_BOT_NAME,
        error: err instanceof Error ? err.message : String(err),
      };
    }

    let bots: OrcaBotSummary[] = [];
    try {
      const { json } = await this.runJson(["bot", "list", "--json"], {
        timeoutMs: 10_000,
      });
      bots = extractBotsFromBotListResponse(json);
    } catch {
      // Keep running=true even if bot list failed transiently
    }

    const lifeBot = bots.find(
      (b) => b.name.toLowerCase() === DEFAULT_BOT_NAME.toLowerCase(),
    );
    const defaultBot = lifeBot?.name ?? bots[0]?.name ?? DEFAULT_BOT_NAME;

    return {
      available: true,
      running: true,
      cliCommand: cli,
      bots,
      defaultBot,
    };
  }

  async openApp(): Promise<{ ok: boolean; error?: string }> {
    const cli = await this.getCliCommand(true);
    if (!cli) {
      return {
        ok: false,
        error: "Orca CLI (orca-ide / orca) not found in PATH",
      };
    }
    try {
      await this.runCli(cli, ["open"], { detached: true });
      return { ok: true };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async resolveBot(botName: string): Promise<OrcaBotResolution> {
    const cleanBot = botName.trim() || DEFAULT_BOT_NAME;
    const { json: toolsVal } = await this.runJson([
      "bot",
      "tools",
      "--bot",
      cleanBot,
      "--json",
    ]);
    const parsed = extractBotTargetFromToolsResponse(toolsVal);
    let { agent, workspace } = parsed;

    if (!agent) {
      const { json: listVal } = await this.runJson(["bot", "list", "--json"]);
      const bots = extractBotsFromBotListResponse(listVal);
      const match = bots.find((b) => b.name === cleanBot || b.id === cleanBot);
      agent = match?.agent;
    }

    if (!workspace) {
      const { json: psVal } = await this.runJson(["worktree", "ps", "--json"]);
      workspace = extractBotWorkspaceFromWorktreePsResponse(psVal, cleanBot);
    }

    if (!agent) {
      throw new OrcaBridgeError(
        "parse_error",
        `Could not resolve backing agent for Orca Bot '${cleanBot}'`,
      );
    }
    if (!workspace) {
      throw new OrcaBridgeError(
        "parse_error",
        `Could not resolve folder workspace for Orca Bot '${cleanBot}'`,
      );
    }

    const existingTool = parsed.ownTools.find(
      (t) => t.name === CELESTITE_MCP_TOOL_NAME,
    );
    const expectedCmd = this.getBridgeCommand();
    const mcpMatchesCurrentBridge = Boolean(
      existingTool &&
      existingTool.detail &&
      (existingTool.detail === expectedCmd ||
        existingTool.detail.includes("celestite-mcp-bridge.mjs")),
    );

    return {
      botName: cleanBot,
      agent,
      workspace,
      mcpRegistered: Boolean(existingTool),
      ...(existingTool?.detail ? { mcpDetail: existingTool.detail } : {}),
      mcpMatchesCurrentBridge,
      ...(parsed.problems ? { problems: parsed.problems } : {}),
    };
  }

  private async loadSessionsFile(): Promise<PersistedOrcaSessionsFile> {
    const filePath = this.getSessionsFilePath();
    try {
      const raw = await readFile(filePath, "utf8");
      const parsed = JSON.parse(raw) as unknown;
      if (
        parsed &&
        typeof parsed === "object" &&
        Array.isArray((parsed as { sessions?: unknown }).sessions)
      ) {
        const list = (parsed as { sessions: unknown[] }).sessions.filter(
          (item): item is OrcaSessionRecord => {
            if (!item || typeof item !== "object") return false;
            const rec = item as Record<string, unknown>;
            return (
              typeof rec.sessionId === "string" &&
              rec.sessionId.length > 0 &&
              typeof rec.botName === "string" &&
              typeof rec.vaultRoot === "string" &&
              typeof rec.title === "string"
            );
          },
        );
        return { version: 1, sessions: list };
      }
    } catch {
      // File missing or corrupt — start fresh
    }
    return { version: 1, sessions: [] };
  }

  private async mutateSessionsFile<T>(
    mutator: (sessions: OrcaSessionRecord[]) => {
      next: OrcaSessionRecord[];
      result: T;
    },
  ): Promise<T> {
    let result!: T;
    const task = this.sessionWriteQueue
      .catch(() => undefined)
      .then(async () => {
        const data = await this.loadSessionsFile();
        const outcome = mutator(data.sessions);
        const filePath = this.getSessionsFilePath();
        const dir = dirname(filePath);
        await mkdir(dir, { recursive: true });
        const tmp = join(dir, `.orca-sessions.${randomUUID()}.tmp`);
        const payload = `${JSON.stringify({ version: 1, sessions: outcome.next }, null, 2)}\n`;
        try {
          await writeFile(tmp, payload, "utf8");
          await rename(tmp, filePath);
        } catch (err) {
          await rm(tmp, { force: true }).catch(() => undefined);
          throw err;
        }
        result = outcome.result;
      });
    this.sessionWriteQueue = task.then(
      () => undefined,
      () => undefined,
    );
    await task;
    return result;
  }

  async listSessions(
    botName: string,
    vaultRoot: string,
  ): Promise<OrcaSessionRecord[]> {
    await this.sessionWriteQueue.catch(() => undefined);
    const data = await this.loadSessionsFile();
    return data.sessions
      .filter((s) => s.botName === botName && s.vaultRoot === vaultRoot)
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async deleteLocalSession(sessionId: string): Promise<void> {
    const normalized = normalizeOrcaSessionId(sessionId);
    this.cancelPoll(normalized);
    await this.mutateSessionsFile((sessions) => ({
      next: sessions.filter((s) => s.sessionId !== normalized),
      result: undefined,
    }));
  }

  async createSession(
    botName: string,
    vaultRoot: string,
    title?: string,
  ): Promise<OrcaSessionRecord> {
    const target = await this.resolveBot(botName);
    const { json: launchVal } = await this.runJson([
      "agent",
      "launch",
      "--agent",
      target.agent,
      "--worktree",
      target.workspace,
      "--surface",
      "chat",
      "--json",
    ]);
    const sessionId = extractSessionIdFromLaunchResponse(launchVal);

    const vaultName = vaultRoot
      ? basename(vaultRoot) || vaultRoot
      : "Workspace";
    const resolvedTitle = title?.trim() || `Celestite · ${vaultName}`;

    try {
      await this.runJson([
        "chat",
        "rename",
        "--session",
        sessionId,
        "--name",
        resolvedTitle,
        "--json",
      ]);
    } catch {
      // Best-effort rename; session is already created
    }

    const now = Date.now();
    const record: OrcaSessionRecord = {
      sessionId,
      botName: target.botName,
      vaultRoot,
      title: resolvedTitle,
      createdAt: now,
      updatedAt: now,
    };

    await this.mutateSessionsFile((sessions) => {
      const filtered = sessions.filter((s) => s.sessionId !== sessionId);
      return {
        next: [record, ...filtered].slice(0, 200),
        result: record,
      };
    });

    return record;
  }

  async readSession(
    sessionId: string,
    limit = DEFAULT_READ_LIMIT,
  ): Promise<OrcaReadSessionResult> {
    const normalized = normalizeOrcaSessionId(sessionId);
    const clampedLimit = Math.max(1, Math.min(100, Math.round(limit)));
    const { json } = await this.runJson([
      "agent",
      "read",
      `${SESSION_PREFIX}${normalized}`,
      "--limit",
      String(clampedLimit),
      "--json",
    ]);
    return parseAgentReadResponse(normalized, json);
  }

  async sendMessage(
    sessionId: string,
    text: string,
    options: OrcaSendOptions = {},
  ): Promise<OrcaSendResult> {
    const normalized = normalizeOrcaSessionId(sessionId);
    const args = [
      "agent",
      "send",
      `${SESSION_PREFIX}${normalized}`,
      text,
      ...(options.now ? ["--now"] : []),
      "--json",
    ];
    const { json } = await this.runJson(args);
    const result = extractSendResultFromResponse(normalized, json);

    const now = Date.now();
    await this.mutateSessionsFile((sessions) => ({
      next: sessions.map((s) =>
        s.sessionId === normalized ? { ...s, updatedAt: now } : s,
      ),
      result: undefined,
    }));

    void this.waitAndPoll(normalized, result.requestId, options.botName);
    return result;
  }

  private cancelPoll(sessionId: string): void {
    const existing = this.activePolls.get(sessionId);
    if (!existing) return;
    existing.cancelled = true;
    if (existing.timer) {
      clearTimeout(existing.timer);
      existing.timer = null;
    }
    this.activePolls.delete(sessionId);
  }

  async waitAndPoll(
    sessionId: string,
    requestId?: string,
    botName?: string,
  ): Promise<void> {
    const normalized = normalizeOrcaSessionId(sessionId);
    this.cancelPoll(normalized);

    const handle: ActivePollHandle = { cancelled: false, timer: null };
    this.activePolls.set(normalized, handle);

    this.onTurnUpdate({
      sessionId: normalized,
      botName,
      phase: "working",
      state: "working",
    });

    let pollDone = false;
    const schedulePoll = () => {
      if (handle.cancelled || pollDone) return;
      handle.timer = setTimeout(async () => {
        handle.timer = null;
        if (handle.cancelled || pollDone) return;
        try {
          const snapshot = await this.readSession(
            normalized,
            DEFAULT_READ_LIMIT,
          );
          if (handle.cancelled || pollDone) return;
          this.onTurnUpdate({
            sessionId: normalized,
            botName,
            phase: "working",
            state: snapshot.state,
            activeTools: snapshot.activeTools,
            messages: snapshot.messages,
          });
        } catch {
          // Transient poll read failures should not abort wait
        }
        if (!handle.cancelled && !pollDone) {
          schedulePoll();
        }
      }, this.pollIntervalMs);
    };

    schedulePoll();

    let waitOutcome: "done" | "timed_out" | "error" = "done";
    let waitError: string | undefined;
    let chatUnavailable = false;

    try {
      if (requestId) {
        const { json, exitCode } = await this.runJson(
          [
            "agent",
            "wait",
            requestId,
            "--timeout",
            String(this.waitTimeoutSecs),
            "--json",
          ],
          {
            timeoutMs: Math.max(
              AGENT_WAIT_PROC_TIMEOUT_MS,
              (this.waitTimeoutSecs + 15) * 1000,
            ),
            allowNonZeroJson: true,
          },
        );
        const status =
          getNestedString(json, ["result", "status"]) ??
          getNestedString(json, ["result", "outcome"]) ??
          getNestedString(json, ["status"]) ??
          "";
        if (exitCode === 2 || status === "timed_out") {
          waitOutcome = "timed_out";
        } else if (status === "refused" || status === "fenced") {
          waitOutcome = "error";
          waitError = `Turn ended with status: ${status}`;
        }
      } else {
        // Fallback when agent send did not yield a requestId: poll until idle
        const deadline = Date.now() + MAX_FALLBACK_POLL_MS;
        let sawWorking = false;
        while (!handle.cancelled && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, this.pollIntervalMs));
          if (handle.cancelled) break;
          const snapshot = await this.readSession(
            normalized,
            DEFAULT_READ_LIMIT,
          );
          if (isWorkingAgentState(snapshot.state)) {
            sawWorking = true;
          } else if (sawWorking || snapshot.messages.length > 0) {
            break;
          }
        }
      }
    } catch (err) {
      waitOutcome = "error";
      waitError = err instanceof Error ? err.message : String(err);
      if (err instanceof OrcaBridgeError && err.kind === "chat_unavailable") {
        chatUnavailable = true;
      }
    } finally {
      pollDone = true;
      if (handle.timer) {
        clearTimeout(handle.timer);
        handle.timer = null;
      }
      if (this.activePolls.get(normalized) === handle) {
        this.activePolls.delete(normalized);
      }
    }

    if (handle.cancelled) return;

    // Always read session once at end as source of truth
    let finalSnapshot: OrcaReadSessionResult | null = null;
    try {
      finalSnapshot = await this.readSession(normalized, DEFAULT_READ_LIMIT);
    } catch (err) {
      if (!waitError) {
        waitOutcome = "error";
        waitError = err instanceof Error ? err.message : String(err);
      }
      if (err instanceof OrcaBridgeError && err.kind === "chat_unavailable") {
        chatUnavailable = true;
      }
    }

    if (handle.cancelled) return;

    if (waitOutcome === "error") {
      this.onTurnUpdate({
        sessionId: normalized,
        botName,
        phase: "error",
        state: finalSnapshot?.state ?? "error",
        messages: finalSnapshot?.messages,
        activeTools: finalSnapshot?.activeTools,
        error: waitError || "Failed to complete turn",
        chatUnavailable,
      });
      return;
    }

    const finalState = finalSnapshot?.state ?? "idle";
    const stillWorking =
      waitOutcome === "done" && isWorkingAgentState(finalState);

    this.onTurnUpdate({
      sessionId: normalized,
      botName,
      phase: waitOutcome === "timed_out" ? "timed_out" : "done",
      state: finalState,
      messages: finalSnapshot?.messages,
      activeTools: stillWorking ? (finalSnapshot?.activeTools ?? []) : [],
    });
  }

  async openInOrca(botName: string, sessionId: string): Promise<void> {
    const normalized = normalizeOrcaSessionId(sessionId);
    const cleanBot = botName.trim() || DEFAULT_BOT_NAME;
    await this.runJson([
      "bot",
      "chats",
      "open",
      normalized,
      "--bot",
      cleanBot,
      "--focus",
      "--json",
    ]);
  }

  async registerMcpBridge(botName: string): Promise<OrcaMcpRegistrationResult> {
    const cleanBot = botName.trim() || DEFAULT_BOT_NAME;
    const command = this.getBridgeCommand();
    const resolved = await this.resolveBot(cleanBot);

    if (resolved.mcpRegistered && resolved.mcpMatchesCurrentBridge) {
      return {
        ok: true,
        registered: true,
        toolName: CELESTITE_MCP_TOOL_NAME,
        command,
        message: "Celestite MCP bridge is already registered",
      };
    }

    if (resolved.mcpRegistered) {
      await this.runJson([
        "bot",
        "tools",
        "rm",
        CELESTITE_MCP_TOOL_NAME,
        "--bot",
        cleanBot,
        "--json",
      ]);
    }

    await this.runJson([
      "bot",
      "tools",
      "add",
      command,
      "--name",
      CELESTITE_MCP_TOOL_NAME,
      "--bot",
      cleanBot,
      "--json",
    ]);

    return {
      ok: true,
      registered: true,
      toolName: CELESTITE_MCP_TOOL_NAME,
      command,
      message: `Registered '${CELESTITE_MCP_TOOL_NAME}' MCP bridge on ${cleanBot}`,
    };
  }

  async unregisterMcpBridge(
    botName: string,
  ): Promise<OrcaMcpRegistrationResult> {
    const cleanBot = botName.trim() || DEFAULT_BOT_NAME;
    const command = this.getBridgeCommand();
    await this.runJson([
      "bot",
      "tools",
      "rm",
      CELESTITE_MCP_TOOL_NAME,
      "--bot",
      cleanBot,
      "--json",
    ]);
    return {
      ok: true,
      registered: false,
      toolName: CELESTITE_MCP_TOOL_NAME,
      command,
      message: `Removed '${CELESTITE_MCP_TOOL_NAME}' MCP bridge from ${cleanBot}`,
    };
  }

  dispose(): void {
    for (const sessionId of Array.from(this.activePolls.keys())) {
      this.cancelPoll(sessionId);
    }
  }
}

export function registerOrcaIpc(service: OrcaBridgeService): void {
  service.setTurnUpdateEmitter((event) => {
    for (const win of BrowserWindow.getAllWindows()) {
      win.webContents.send(IPC_CHANNELS.ORCA_TURN_UPDATE, event);
    }
  });

  ipcMain.handle(IPC_CHANNELS.ORCA_GET_STATUS, () => service.getStatus());
  ipcMain.handle(IPC_CHANNELS.ORCA_OPEN_APP, () => service.openApp());
  ipcMain.handle(IPC_CHANNELS.ORCA_RESOLVE_BOT, (_event, botName: string) =>
    service.resolveBot(botName),
  );
  ipcMain.handle(
    IPC_CHANNELS.ORCA_LIST_SESSIONS,
    (_event, botName: string, vaultRoot: string) =>
      service.listSessions(botName, vaultRoot),
  );
  ipcMain.handle(
    IPC_CHANNELS.ORCA_CREATE_SESSION,
    (_event, botName: string, vaultRoot: string, title?: string) =>
      service.createSession(botName, vaultRoot, title),
  );
  ipcMain.handle(
    IPC_CHANNELS.ORCA_DELETE_LOCAL_SESSION,
    (_event, sessionId: string) => service.deleteLocalSession(sessionId),
  );
  ipcMain.handle(
    IPC_CHANNELS.ORCA_READ_SESSION,
    (_event, sessionId: string, limit?: number) =>
      service.readSession(sessionId, limit),
  );
  ipcMain.handle(
    IPC_CHANNELS.ORCA_SEND_MESSAGE,
    (_event, sessionId: string, text: string, options?: OrcaSendOptions) =>
      service.sendMessage(sessionId, text, options),
  );
  ipcMain.handle(
    IPC_CHANNELS.ORCA_OPEN_IN_ORCA,
    (_event, botName: string, sessionId: string) =>
      service.openInOrca(botName, sessionId),
  );
  ipcMain.handle(IPC_CHANNELS.ORCA_REGISTER_MCP, (_event, botName: string) =>
    service.registerMcpBridge(botName),
  );
  ipcMain.handle(IPC_CHANNELS.ORCA_UNREGISTER_MCP, (_event, botName: string) =>
    service.unregisterMcpBridge(botName),
  );
}
