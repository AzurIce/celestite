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
  stat,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import {
  basename,
  delimiter,
  dirname,
  extname,
  isAbsolute,
  join,
  resolve,
  sep,
} from "node:path";
import type {
  OrcaActiveChatPointer,
  OrcaAddPinnedChatInput,
  OrcaAllBotChatItem,
  OrcaBotChatSummary,
  OrcaBotResolution,
  OrcaBotSummary,
  OrcaBotWorkItem,
  OrcaChatMessage,
  OrcaMcpRegistrationResult,
  OrcaMessageCardSlot,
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
} from "../shared/orca";
import {
  MAX_ORCA_ATTACHMENT_BYTES,
  ORCA_ATTACHMENT_MIME_TO_EXT,
} from "../shared/orca";

const SESSION_PREFIX = "orca_session_id:";
const CHAT_PREFIX = "chat:";
const STRUCTURED_HANDLE_PREFIX = "structured-agent-session-";
const DEFAULT_CLI_TIMEOUT_MS = 30_000;
const AGENT_WAIT_TIMEOUT_SECS = 600;
const AGENT_WAIT_PROC_TIMEOUT_MS = (AGENT_WAIT_TIMEOUT_SECS + 15) * 1000;
const POLL_INTERVAL_MS = 700;
const INITIAL_POLL_DELAY_MS = 450;
const MAX_FALLBACK_POLL_MS = 120_000;
const DEFAULT_READ_LIMIT = 100;
const MAX_TURN_TOOLS = 50;
const MAX_STAGE_SUMMARY_CHARS = 120;
export const CELESTITE_MCP_TOOL_NAME = "celestite";
const DEFAULT_BOT_NAME = "Life";
export const DEFAULT_ELECTRON_ATTACHMENT_URL_PREFIX =
  "celestite-file://orca-attachment/";
export const DEFAULT_HTTP_ATTACHMENT_URL_PREFIX = "/api/orca/attachments/";
export const SAFE_ORCA_ATTACHMENT_FILENAME_RE =
  /^[A-Za-z0-9._-]+\.(?:png|jpe?g|webp|gif)$/i;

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
  options?: { timeoutMs?: number },
) => Promise<CliExecResult>;

export interface OrcaBridgeDeps {
  runCli?: CliRunner;
  resolveCliCommand?: () => Promise<string | null>;
  /** Optional base data directory (or lazy thunk) used for `orca-sessions.json` and `orca-attachments/`. */
  dataDir?: string | (() => string);
  sessionsFilePath?: string;
  attachmentsDir?: string;
  /** URL prefix for attachment previews (e.g. `celestite-file://orca-attachment/` or `/api/orca/attachments/`). */
  attachmentUrlPrefix?: string;
  pickImagePaths?: () => Promise<string[]>;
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
  let trimmed = raw.trim();
  if (trimmed.startsWith(CHAT_PREFIX)) {
    trimmed = trimmed.slice(CHAT_PREFIX.length).trim();
  }
  if (trimmed.startsWith(SESSION_PREFIX)) {
    return trimmed.slice(SESSION_PREFIX.length).trim();
  }
  if (trimmed.startsWith(STRUCTURED_HANDLE_PREFIX)) {
    return trimmed.slice(STRUCTURED_HANDLE_PREFIX.length).trim();
  }
  return trimmed;
}

const ATTACHMENT_EXT_TO_MIME: Record<string, { mime: string; ext: string }> = {
  ".png": { mime: "image/png", ext: "png" },
  ".jpg": { mime: "image/jpeg", ext: "jpg" },
  ".jpeg": { mime: "image/jpeg", ext: "jpg" },
  ".webp": { mime: "image/webp", ext: "webp" },
  ".gif": { mime: "image/gif", ext: "gif" },
};

export function resolveOrcaAttachmentExtension(
  rawMime: string,
  name?: string,
): { mime: string; ext: string } | null {
  const normalizedMime = rawMime.split(";")[0]?.trim().toLowerCase() ?? "";
  if (normalizedMime && normalizedMime in ORCA_ATTACHMENT_MIME_TO_EXT) {
    const ext = ORCA_ATTACHMENT_MIME_TO_EXT[normalizedMime]!;
    return {
      mime: normalizedMime === "image/jpg" ? "image/jpeg" : normalizedMime,
      ext,
    };
  }
  if (
    (!normalizedMime || normalizedMime === "application/octet-stream") &&
    name
  ) {
    const ext = extname(name).toLowerCase();
    if (ext in ATTACHMENT_EXT_TO_MIME) {
      return ATTACHMENT_EXT_TO_MIME[ext]!;
    }
  }
  return null;
}

export function resolveSafeOrcaAttachmentPath(
  attachmentsDir: string,
  rawFilename: string,
): string | null {
  if (!rawFilename) return null;
  let decoded = rawFilename;
  try {
    decoded = decodeURIComponent(rawFilename);
  } catch {
    return null;
  }
  if (
    !decoded ||
    decoded.includes("/") ||
    decoded.includes("\\") ||
    decoded.includes("\0") ||
    decoded === "." ||
    decoded === ".." ||
    !SAFE_ORCA_ATTACHMENT_FILENAME_RE.test(decoded)
  ) {
    return null;
  }
  const rootDir = resolve(attachmentsDir);
  const candidate = resolve(rootDir, decoded);
  if (candidate !== rootDir && !candidate.startsWith(`${rootDir}${sep}`)) {
    return null;
  }
  return candidate;
}

function parseTimestampMs(raw: unknown): number {
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw === "string" && raw.trim()) {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

export function extractBotChatsFromResponse(
  val: unknown,
  options?: { includeClosed?: boolean },
): OrcaBotChatSummary[] {
  const rawChats =
    getNestedValue(val, ["result", "chats"]) ?? getNestedValue(val, ["chats"]);
  if (!Array.isArray(rawChats)) return [];

  const chats: OrcaBotChatSummary[] = [];
  const seen = new Set<string>();
  for (const item of rawChats) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const rawId =
      (typeof rec.id === "string" && rec.id) ||
      (typeof rec.sessionId === "string" && rec.sessionId) ||
      (typeof rec.chatId === "string" && rec.chatId) ||
      "";
    const id = normalizeOrcaSessionId(rawId);
    if (!id || seen.has(id)) continue;
    const closed = Boolean(rec.closed);
    if (closed && !options?.includeClosed) continue;
    seen.add(id);

    const rawTitle =
      typeof rec.title === "string" && rec.title.trim()
        ? rec.title.trim()
        : `Chat ${id.slice(0, 8)}`;
    const lastActivityAt =
      parseTimestampMs(rec.lastActivityAt) ||
      parseTimestampMs(rec.updatedAt) ||
      parseTimestampMs(rec.createdAt);
    const lastAsked =
      typeof rec.lastAsked === "string"
        ? rec.lastAsked
        : rec.lastAsked === null
          ? null
          : undefined;
    const lastSaid =
      typeof rec.lastSaid === "string"
        ? rec.lastSaid
        : rec.lastSaid === null
          ? null
          : undefined;

    const working =
      Boolean(rec.working) ||
      Boolean(rec.isWorking) ||
      (typeof rec.state === "string" && isWorkingAgentState(rec.state)) ||
      (typeof rec.status === "string" && isWorkingAgentState(rec.status));

    chats.push({
      id,
      title: rawTitle,
      lastActivityAt,
      ...(lastAsked !== undefined ? { lastAsked } : {}),
      ...(lastSaid !== undefined ? { lastSaid } : {}),
      home: Boolean(rec.home),
      closed,
      ...(working ? { working: true } : {}),
    });
  }

  chats.sort((a, b) => {
    if (b.lastActivityAt !== a.lastActivityAt) {
      return b.lastActivityAt - a.lastActivityAt;
    }
    if (a.home !== b.home) return a.home ? -1 : 1;
    return a.title.localeCompare(b.title);
  });

  return chats;
}

export function extractBotWorkFromResponse(
  val: unknown,
  botName: string,
): OrcaBotWorkItem[] {
  const rawItems =
    getNestedValue(val, ["result", "items"]) ?? getNestedValue(val, ["items"]);
  if (!Array.isArray(rawItems)) return [];

  const cleanBot = botName.trim() || DEFAULT_BOT_NAME;
  const items: OrcaBotWorkItem[] = [];
  const seen = new Set<string>();

  for (const raw of rawItems) {
    if (!raw || typeof raw !== "object") continue;
    const rec = raw as Record<string, unknown>;
    const id =
      (typeof rec.id === "string" && rec.id.trim()) ||
      (typeof rec.dispatchId === "string" && rec.dispatchId.trim()) ||
      "";
    if (!id || seen.has(id)) continue;
    seen.add(id);

    const title =
      (typeof rec.title === "string" && rec.title.trim()) ||
      `Worker ${id.slice(0, 8)}`;
    const state =
      (typeof rec.state === "string" && rec.state.trim()) ||
      (typeof rec.status === "string" && rec.status.trim()) ||
      "unknown";
    const startedAt =
      parseTimestampMs(rec.startedAt) ||
      parseTimestampMs(rec.createdAt) ||
      parseTimestampMs(rec.updatedAt);

    let source: OrcaBotWorkItem["source"];
    if (
      rec.source &&
      typeof rec.source === "object" &&
      !Array.isArray(rec.source)
    ) {
      const sRec = rec.source as Record<string, unknown>;
      const sKind =
        typeof sRec.source === "string" && sRec.source.trim()
          ? sRec.source.trim()
          : undefined;
      const sTitle =
        typeof sRec.title === "string" && sRec.title.trim()
          ? sRec.title.trim()
          : undefined;
      if (sKind || sTitle) {
        source = {
          ...(sKind ? { source: sKind } : {}),
          ...(sTitle ? { title: sTitle } : {}),
        };
      }
    }

    items.push({
      id,
      botName: cleanBot,
      title,
      ...(typeof rec.agent === "string" && rec.agent.trim()
        ? { agent: rec.agent.trim() }
        : {}),
      state,
      ...(typeof rec.dispatchId === "string" && rec.dispatchId.trim()
        ? { dispatchId: rec.dispatchId.trim() }
        : {}),
      ...(typeof rec.workspace === "string" && rec.workspace.trim()
        ? { workspace: rec.workspace.trim() }
        : {}),
      ...(typeof rec.server === "string" || rec.server === null
        ? { server: rec.server as string | null }
        : {}),
      ...(typeof rec.pr === "string" || rec.pr === null
        ? { pr: rec.pr as string | null }
        : rec.pr &&
            typeof rec.pr === "object" &&
            !Array.isArray(rec.pr) &&
            typeof (rec.pr as Record<string, unknown>).url === "string" &&
            (rec.pr as Record<string, unknown>).url
          ? { pr: ((rec.pr as Record<string, unknown>).url as string).trim() }
          : {}),
      startedAt,
      ...(source ? { source } : {}),
    });
  }

  items.sort((a, b) => {
    if (b.startedAt !== a.startedAt) return b.startedAt - a.startedAt;
    return a.id.localeCompare(b.id);
  });

  return items;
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
  const lowerCode = code.trim().toLowerCase();
  if (lowerCode === "selector_not_found") {
    return false;
  }
  const haystack = `${lowerCode} ${message.toLowerCase()}`;
  if (haystack.includes("selector_not_found")) {
    return false;
  }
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
          let errMsg =
            getNestedString(rec, ["error", "message"]) ??
            (typeof rec.error === "string" ? rec.error.trim() : "") ??
            trimmedOut;
          if (!errMsg || (errCode && errMsg === errCode)) {
            const rawSteps = getNestedValue(rec, [
              "error",
              "data",
              "nextSteps",
            ]);
            if (Array.isArray(rawSteps)) {
              const firstStep = rawSteps.find(
                (step): step is string =>
                  typeof step === "string" && step.trim().length > 0,
              );
              if (firstStep) {
                errMsg = firstStep.trim();
              }
            }
          }
          let detail =
            errCode && errMsg && errMsg !== errCode
              ? `${errCode}: ${errMsg}`
              : errMsg || errCode;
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

export function isValidBotFolderSelector(
  raw: string | undefined,
): raw is string {
  return (
    typeof raw === "string" &&
    raw.startsWith("folder:") &&
    raw.length > "folder:".length
  );
}

export function extractBotTargetFromToolsResponse(
  val: unknown,
): ParsedBotToolsInfo {
  const agent =
    getNestedString(val, ["result", "agent"]) ??
    getNestedString(val, ["agent"]);
  const workspaceCandidates = [
    getNestedString(val, ["result", "hostMcpWorkspaceKey"]),
    getNestedString(val, ["result", "workspaceKey"]),
    getNestedString(val, ["result", "worktreeId"]),
    getNestedString(val, ["hostMcpWorkspaceKey"]),
  ];
  const workspace = workspaceCandidates.find(isValidBotFolderSelector);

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

export function extractBotsFromBotListResponse(
  val: unknown,
  options?: { includeRemote?: boolean },
): OrcaBotSummary[] {
  const rawBots =
    getNestedValue(val, ["result", "bots"]) ?? getNestedValue(val, ["bots"]);
  if (!Array.isArray(rawBots)) return [];

  const bots: OrcaBotSummary[] = [];
  for (const item of rawBots) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const remoteServerName =
      getNestedString(rec, ["server", "name"]) ??
      getNestedString(rec, ["server", "on"]) ??
      (typeof rec.server === "string" && rec.server.trim()
        ? rec.server.trim()
        : undefined);
    const onClient =
      typeof rec.onClient === "string" && rec.onClient.trim()
        ? rec.onClient.trim()
        : undefined;
    const isRemote = Boolean(
      remoteServerName || onClient || rec.remote === true,
    );
    if (isRemote && !options?.includeRemote) continue;

    const name =
      (typeof rec.name === "string" && rec.name.trim()) ||
      (typeof rec.id === "string" && rec.id.trim()) ||
      "";
    if (!name) continue;
    const host =
      (typeof rec.host === "string" && rec.host.trim()
        ? rec.host.trim()
        : undefined) ??
      remoteServerName ??
      onClient;
    bots.push({
      name,
      ...(typeof rec.id === "string" && rec.id.trim()
        ? { id: rec.id.trim() }
        : {}),
      ...(typeof rec.agent === "string" && rec.agent.trim()
        ? { agent: rec.agent.trim() }
        : {}),
      ...(host ? { host } : {}),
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

  const cleanBot = botName.trim();
  if (!cleanBot) return undefined;
  const lowerBot = cleanBot.toLowerCase();

  const extractFolderSelector = (
    rec: Record<string, unknown>,
  ): string | undefined => {
    const candidates = [
      getNestedString(rec, ["address", "worktree"]),
      getNestedString(rec, ["worktreeId"]),
      getNestedString(rec, ["id"]),
    ];
    return candidates.find(isValidBotFolderSelector);
  };

  let exactFallback: string | undefined;
  let ciBotHome: string | undefined;
  let ciFallback: string | undefined;

  for (const wt of rawWorktrees) {
    if (!wt || typeof wt !== "object") continue;
    const rec = wt as Record<string, unknown>;
    const selector = extractFolderSelector(rec);
    if (!selector) continue;

    const botField = typeof rec.bot === "string" ? rec.bot.trim() : "";
    const displayName =
      typeof rec.displayName === "string" ? rec.displayName.trim() : "";
    const isBotHome = rec.botHome === true;

    const isExactMatch = botField === cleanBot || displayName === cleanBot;
    if (isExactMatch) {
      if (isBotHome) return selector;
      if (!exactFallback) exactFallback = selector;
      continue;
    }

    const isCiMatch =
      botField.toLowerCase() === lowerBot ||
      displayName.toLowerCase() === lowerBot;
    if (isCiMatch) {
      if (isBotHome && !ciBotHome) ciBotHome = selector;
      else if (!ciFallback) ciFallback = selector;
    }
  }
  return exactFallback ?? ciBotHome ?? ciFallback;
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

const RENDER_CARD_TOOL_NAME_RE = /(?:^|[:/__-])celestite_render_card$/i;
const CARD_ID_EXTRACT_RE = /\b(card_[A-Za-z0-9_-]{4,64})\b/;

export function isRenderCardToolName(name: string): boolean {
  return RENDER_CARD_TOOL_NAME_RE.test(name.trim());
}

function extractCardIdFromUnknown(val: unknown, depth = 0): string | undefined {
  if (depth > 4 || val == null) return undefined;
  if (typeof val === "string") {
    const m = CARD_ID_EXTRACT_RE.exec(val);
    return m?.[1];
  }
  if (Array.isArray(val)) {
    for (const item of val) {
      const hit = extractCardIdFromUnknown(item, depth + 1);
      if (hit) return hit;
    }
    return undefined;
  }
  if (typeof val === "object") {
    const rec = val as Record<string, unknown>;
    if (typeof rec.cardId === "string") {
      const hit = extractCardIdFromUnknown(rec.cardId, depth + 1);
      if (hit) return hit;
    }
    for (const key of [
      "detail",
      "summary",
      "result",
      "output",
      "text",
      "content",
    ]) {
      if (key in rec) {
        const hit = extractCardIdFromUnknown(rec[key], depth + 1);
        if (hit) return hit;
      }
    }
  }
  return undefined;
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
  let stageSummary: string | undefined;
  let currentTurnIndex = 0;
  let cardSlotOrdinal = 0;
  let pendingCardSlots: OrcaMessageCardSlot[] = [];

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
      if (isRenderCardToolName(toolName)) {
        const lowerState = toolState.toLowerCase();
        if (
          lowerState !== "running" &&
          lowerState !== "error" &&
          lowerState !== "failed"
        ) {
          const explicitCardId = extractCardIdFromUnknown(rec);
          pendingCardSlots.push({
            ...(explicitCardId ? { cardId: explicitCardId } : {}),
            toolName,
            state: toolState,
            turnIndex: currentTurnIndex,
            ordinalInSession: cardSlotOrdinal++,
          });
        }
      }
      continue;
    }

    if (
      kind === "thinking" ||
      kind === "thought" ||
      kind === "reasoning" ||
      kind === "progress" ||
      kind === "status"
    ) {
      const rawStage = extractEntryText(rec)
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find((line) => line.length > 0);
      if (rawStage) {
        stageSummary =
          rawStage.length > MAX_STAGE_SUMMARY_CHARS
            ? `${rawStage.slice(0, MAX_STAGE_SUMMARY_CHARS - 1)}…`
            : rawStage;
      }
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
      stageSummary = undefined;
    }

    const text = extractEntryText(rec).trim();
    if (!text || isInternalOrcaMessage(role, text)) continue;

    if (role === "user") {
      // Attach any unattached card slots from the previous turn to the prior assistant message if present
      if (pendingCardSlots.length > 0) {
        const prevAssistant = [...messages]
          .reverse()
          .find(
            (m) => m.role === "assistant" && m.turnIndex === currentTurnIndex,
          );
        if (prevAssistant) {
          prevAssistant.renderCardSlots = [
            ...(prevAssistant.renderCardSlots ?? []),
            ...pendingCardSlots,
          ];
        }
        pendingCardSlots = [];
      }
      currentTurnIndex += 1;
    }

    const id =
      (typeof rec.id === "string" && rec.id.trim()) ||
      `${sessionId}:${i}:${role}`;
    const timestamp =
      typeof rec.timestamp === "number"
        ? rec.timestamp
        : typeof rec.createdAt === "number"
          ? rec.createdAt
          : undefined;

    const attachedSlots =
      role === "assistant" && pendingCardSlots.length > 0
        ? pendingCardSlots
        : undefined;
    if (attachedSlots) {
      pendingCardSlots = [];
    }

    messages.push({
      id,
      role,
      text,
      ...(timestamp !== undefined ? { timestamp } : {}),
      ...(kind ? { rawKind: kind } : {}),
      turnIndex: currentTurnIndex,
      ...(attachedSlots ? { renderCardSlots: attachedSlots } : {}),
    });
  }

  return {
    sessionId,
    state,
    messages,
    activeTools: working ? turnTools.slice(-MAX_TURN_TOOLS) : [],
    ...(working && stageSummary ? { stageSummary } : {}),
    ...(pendingCardSlots.length > 0
      ? { trailingCardSlots: pendingCardSlots }
      : {}),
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
  return `bun ${quoted}`;
}

export function defaultRunCli(
  command: string,
  args: readonly string[],
  options?: { timeoutMs?: number },
): Promise<CliExecResult> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(command, [...args], {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });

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

interface PersistedVaultPinsEntry {
  pinnedChats: OrcaPinnedChat[];
  activeChat: OrcaActiveChatPointer | null;
}

interface PersistedOrcaSessionsFile {
  version: 1;
  sessions: OrcaSessionRecord[];
  lastSelected: Record<string, string>;
  vaultPins: Record<string, PersistedVaultPinsEntry>;
}

function makeSelectionKey(botName: string, vaultRoot: string): string {
  return `${botName}\0${vaultRoot}`;
}

function makeChatPinKey(botName: string, sessionId: string): string {
  return `${botName}\0${sessionId}`;
}

function parseSelectionKey(
  key: string,
): { botName: string; vaultRoot: string } | null {
  const idx = key.indexOf("\0");
  if (idx <= 0 || idx === key.length - 1) return null;
  return {
    botName: key.slice(0, idx),
    vaultRoot: key.slice(idx + 1),
  };
}

function normalizePinnedChatList(raw: unknown): OrcaPinnedChat[] {
  if (!Array.isArray(raw)) return [];
  const result: OrcaPinnedChat[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const botName =
      typeof rec.botName === "string" && rec.botName.trim()
        ? rec.botName.trim()
        : "";
    const sessionId =
      typeof rec.sessionId === "string"
        ? normalizeOrcaSessionId(rec.sessionId)
        : "";
    if (!botName || !sessionId) continue;
    const key = makeChatPinKey(botName, sessionId);
    if (seen.has(key)) continue;
    seen.add(key);
    const title =
      typeof rec.title === "string" && rec.title.trim()
        ? rec.title.trim()
        : undefined;
    const addedAt =
      typeof rec.addedAt === "number" && Number.isFinite(rec.addedAt)
        ? rec.addedAt
        : 0;
    result.push({
      botName,
      sessionId,
      ...(title ? { title } : {}),
      addedAt,
    });
  }
  return result;
}

function normalizeActiveChatPointer(
  raw: unknown,
): OrcaActiveChatPointer | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const botName =
    typeof rec.botName === "string" && rec.botName.trim()
      ? rec.botName.trim()
      : "";
  const sessionId =
    typeof rec.sessionId === "string"
      ? normalizeOrcaSessionId(rec.sessionId)
      : "";
  if (!botName || !sessionId) return null;
  return { botName, sessionId };
}

function deriveLegacyVaultPins(
  data: PersistedOrcaSessionsFile,
  vaultRoot: string,
): PersistedVaultPinsEntry | null {
  const vaultSessions = data.sessions
    .filter((s) => s.vaultRoot === vaultRoot)
    .sort(
      (a, b) => (b.updatedAt || b.createdAt) - (a.updatedAt || a.createdAt),
    );

  const sessionByKey = new Map<string, OrcaSessionRecord>();
  for (const s of vaultSessions) {
    sessionByKey.set(makeChatPinKey(s.botName, s.sessionId), s);
  }

  const lastSelectedMatches: Array<{ botName: string; sessionId: string }> = [];
  for (const [key, sessionId] of Object.entries(data.lastSelected)) {
    const parsed = parseSelectionKey(key);
    if (!parsed || parsed.vaultRoot !== vaultRoot) continue;
    const normSid = normalizeOrcaSessionId(sessionId);
    if (!normSid) continue;
    lastSelectedMatches.push({ botName: parsed.botName, sessionId: normSid });
  }

  // Prefer default bot ("Life") first among legacy lastSelected entries
  lastSelectedMatches.sort((a, b) => {
    const aDef = a.botName.toLowerCase() === DEFAULT_BOT_NAME.toLowerCase();
    const bDef = b.botName.toLowerCase() === DEFAULT_BOT_NAME.toLowerCase();
    if (aDef !== bDef) return aDef ? -1 : 1;
    return a.botName.localeCompare(b.botName);
  });

  const pinnedChats: OrcaPinnedChat[] = [];
  const seen = new Set<string>();
  const now = Date.now();

  for (const entry of lastSelectedMatches) {
    const key = makeChatPinKey(entry.botName, entry.sessionId);
    if (seen.has(key)) continue;
    seen.add(key);
    const localRec = sessionByKey.get(key);
    pinnedChats.push({
      botName: entry.botName,
      sessionId: entry.sessionId,
      ...(localRec?.title ? { title: localRec.title } : {}),
      addedAt: localRec?.updatedAt || localRec?.createdAt || now,
    });
  }

  for (const s of vaultSessions) {
    if (pinnedChats.length >= 8) break;
    const key = makeChatPinKey(s.botName, s.sessionId);
    if (seen.has(key)) continue;
    seen.add(key);
    pinnedChats.push({
      botName: s.botName,
      sessionId: s.sessionId,
      ...(s.title ? { title: s.title } : {}),
      addedAt: s.updatedAt || s.createdAt || now,
    });
  }

  if (pinnedChats.length === 0) return null;
  const first = pinnedChats[0]!;
  return {
    pinnedChats,
    activeChat: { botName: first.botName, sessionId: first.sessionId },
  };
}

export function classifyOrcaStatusResponse(val: unknown): {
  state: "ready" | "not_running";
  error?: string;
} {
  const resultObj =
    (getNestedValue(val, ["result"]) as Record<string, unknown> | undefined) ??
    (val && typeof val === "object" && !Array.isArray(val)
      ? (val as Record<string, unknown>)
      : {});

  const rawApp = getNestedValue(resultObj, ["app"]);
  const appObj =
    rawApp && typeof rawApp === "object" && !Array.isArray(rawApp)
      ? (rawApp as Record<string, unknown>)
      : undefined;
  const rawRuntime = getNestedValue(resultObj, ["runtime"]);
  const runtimeObj =
    rawRuntime && typeof rawRuntime === "object" && !Array.isArray(rawRuntime)
      ? (rawRuntime as Record<string, unknown>)
      : undefined;

  if (appObj || runtimeObj) {
    const appRunning =
      typeof appObj?.running === "boolean" ? appObj.running : undefined;
    const appRestarting = appObj?.restarting === true;
    const runtimeReachable =
      typeof runtimeObj?.reachable === "boolean"
        ? runtimeObj.reachable
        : undefined;
    const runtimeState =
      typeof runtimeObj?.state === "string"
        ? runtimeObj.state.trim().toLowerCase()
        : undefined;
    const runtimeConnectionState =
      typeof runtimeObj?.connectionState === "string"
        ? runtimeObj.connectionState.trim().toLowerCase()
        : undefined;

    if (appRunning === false) {
      return {
        state: "not_running",
        error: appRestarting ? "Orca is restarting" : "Orca is not running",
      };
    }
    if (runtimeReachable === false) {
      return {
        state: "not_running",
        error: appRestarting
          ? "Orca is restarting"
          : "Orca runtime is not reachable",
      };
    }
    if (
      runtimeState === "stopped" ||
      runtimeState === "offline" ||
      runtimeState === "disconnected" ||
      runtimeState === "unavailable" ||
      runtimeConnectionState === "disconnected" ||
      runtimeConnectionState === "offline"
    ) {
      return {
        state: "not_running",
        error: "Orca is not running",
      };
    }
    return { state: "ready" };
  }

  const legacyStatus =
    typeof resultObj.status === "string"
      ? resultObj.status.trim().toLowerCase()
      : undefined;
  const legacyRunning =
    resultObj.running !== false &&
    resultObj.connected !== false &&
    legacyStatus !== "stopped" &&
    legacyStatus !== "offline" &&
    legacyStatus !== "disconnected";

  return legacyRunning
    ? { state: "ready" }
    : { state: "not_running", error: "Orca is not running" };
}

interface ActivePollHandle {
  cancelled: boolean;
  timer: ReturnType<typeof setTimeout> | null;
}

/**
 * Pure Bun/Node Orca CLI bridge core. Zero Electron dependencies.
 * Desktop wraps this with IPC + native dialog in `src/main/orcaBridge.ts`;
 * Headless server mounts this on `/api/orca/*` + SSE in `src/server/httpServer.ts`.
 */
export class OrcaBridgeService {
  private readonly runCli: CliRunner;
  private readonly resolveCliFn: () => Promise<string | null>;
  private readonly dataDirOption?: string | (() => string);
  private readonly sessionsFilePathOverride?: string;
  private readonly attachmentsDirOverride?: string;
  private readonly attachmentUrlPrefix: string;
  private readonly pickImagePathsOverride?: () => Promise<string[]>;
  private readonly bridgeCommandOverride?: string;
  private readonly pollIntervalMs: number;
  private readonly waitTimeoutSecs: number;
  private onTurnUpdate: (event: OrcaTurnUpdateEvent) => void;
  private cachedCliCommand: string | null | undefined = undefined;
  private sessionWriteQueue: Promise<void> = Promise.resolve();
  private activePolls = new Map<string, ActivePollHandle>();
  private wokenSessions = new Set<string>();
  private listAllBotChatsInflight: Promise<OrcaAllBotChatItem[]> | null = null;

  constructor(deps: OrcaBridgeDeps = {}) {
    this.runCli = deps.runCli ?? defaultRunCli;
    this.resolveCliFn =
      deps.resolveCliCommand ?? (() => resolveOrcaCliCommand());
    this.dataDirOption = deps.dataDir;
    this.sessionsFilePathOverride = deps.sessionsFilePath;
    this.attachmentsDirOverride = deps.attachmentsDir;
    const rawPrefix =
      deps.attachmentUrlPrefix ?? DEFAULT_ELECTRON_ATTACHMENT_URL_PREFIX;
    this.attachmentUrlPrefix = rawPrefix.endsWith("/")
      ? rawPrefix
      : `${rawPrefix}/`;
    this.pickImagePathsOverride = deps.pickImagePaths;
    this.bridgeCommandOverride = deps.bridgeCommand;
    this.pollIntervalMs = deps.pollIntervalMs ?? POLL_INTERVAL_MS;
    this.waitTimeoutSecs = deps.waitTimeoutSecs ?? AGENT_WAIT_TIMEOUT_SECS;
    this.onTurnUpdate = deps.onTurnUpdate ?? (() => {});
  }

  setTurnUpdateEmitter(listener: (event: OrcaTurnUpdateEvent) => void): void {
    this.onTurnUpdate = listener;
  }

  private resolveDataDir(): string {
    if (typeof this.dataDirOption === "function") {
      return this.dataDirOption();
    }
    if (typeof this.dataDirOption === "string" && this.dataDirOption.trim()) {
      return this.dataDirOption.trim();
    }
    return join(homedir(), ".config", "celestite");
  }

  getSessionsFilePath(): string {
    if (this.sessionsFilePathOverride) return this.sessionsFilePathOverride;
    return join(this.resolveDataDir(), "orca-sessions.json");
  }

  getAttachmentsDir(): string {
    if (this.attachmentsDirOverride) return this.attachmentsDirOverride;
    return join(this.resolveDataDir(), "orca-attachments");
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
        state: "cli_missing",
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
      const classified = classifyOrcaStatusResponse(json);
      if (classified.state !== "ready") {
        return {
          state: "not_running",
          available: true,
          running: false,
          cliCommand: cli,
          bots: [],
          defaultBot: DEFAULT_BOT_NAME,
          error: classified.error ?? "Orca is not running",
        };
      }
      return {
        state: "ready",
        available: true,
        running: true,
        cliCommand: cli,
        bots: [],
        defaultBot: DEFAULT_BOT_NAME,
      };
    } catch (err) {
      const code =
        err instanceof OrcaBridgeError ? err.code?.trim().toLowerCase() : "";
      const isExplicitNotRunning =
        code === "not_running" ||
        code === "app_not_running" ||
        code === "orca_not_running";
      return {
        state: isExplicitNotRunning ? "not_running" : "error",
        available: true,
        running: false,
        cliCommand: cli,
        bots: [],
        defaultBot: DEFAULT_BOT_NAME,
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
        (existingTool.detail.includes("celestite-mcp-bridge.mjs") &&
          /\bbun\b/.test(existingTool.detail))),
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
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const parsedObj = parsed as {
          sessions?: unknown;
          lastSelected?: unknown;
          vaultPins?: unknown;
        };
        const list = Array.isArray(parsedObj.sessions)
          ? parsedObj.sessions.filter((item): item is OrcaSessionRecord => {
              if (!item || typeof item !== "object") return false;
              const rec = item as Record<string, unknown>;
              return (
                typeof rec.sessionId === "string" &&
                rec.sessionId.length > 0 &&
                typeof rec.botName === "string" &&
                typeof rec.vaultRoot === "string" &&
                typeof rec.title === "string"
              );
            })
          : [];
        const lastSelected: Record<string, string> = {};
        if (
          parsedObj.lastSelected &&
          typeof parsedObj.lastSelected === "object" &&
          !Array.isArray(parsedObj.lastSelected)
        ) {
          for (const [k, v] of Object.entries(
            parsedObj.lastSelected as Record<string, unknown>,
          )) {
            if (typeof v === "string" && v.trim()) {
              lastSelected[k] = normalizeOrcaSessionId(v);
            }
          }
        }
        const vaultPins: Record<string, PersistedVaultPinsEntry> = {};
        if (
          parsedObj.vaultPins &&
          typeof parsedObj.vaultPins === "object" &&
          !Array.isArray(parsedObj.vaultPins)
        ) {
          for (const [vRoot, rawEntry] of Object.entries(
            parsedObj.vaultPins as Record<string, unknown>,
          )) {
            if (!vRoot.trim() || !rawEntry || typeof rawEntry !== "object") {
              continue;
            }
            const entryRec = rawEntry as Record<string, unknown>;
            vaultPins[vRoot] = {
              pinnedChats: normalizePinnedChatList(entryRec.pinnedChats),
              activeChat: normalizeActiveChatPointer(entryRec.activeChat),
            };
          }
        }
        return { version: 1, sessions: list, lastSelected, vaultPins };
      }
    } catch {
      // File missing or corrupt — start fresh
    }
    return { version: 1, sessions: [], lastSelected: {}, vaultPins: {} };
  }

  private async mutateSessionsFile<T>(
    mutator: (data: PersistedOrcaSessionsFile) => {
      sessions?: OrcaSessionRecord[];
      lastSelected?: Record<string, string>;
      vaultPins?: Record<string, PersistedVaultPinsEntry>;
      result: T;
    },
  ): Promise<T> {
    let result!: T;
    const task = this.sessionWriteQueue
      .catch(() => undefined)
      .then(async () => {
        const data = await this.loadSessionsFile();
        const outcome = mutator(data);
        const nextSessions = outcome.sessions ?? data.sessions;
        const nextLastSelected = outcome.lastSelected ?? data.lastSelected;
        const nextVaultPins = outcome.vaultPins ?? data.vaultPins;
        const filePath = this.getSessionsFilePath();
        const dir = dirname(filePath);
        await mkdir(dir, { recursive: true });
        const tmp = join(dir, `.orca-sessions.${randomUUID()}.tmp`);
        const payload = `${JSON.stringify(
          {
            version: 1,
            sessions: nextSessions,
            lastSelected: nextLastSelected,
            vaultPins: nextVaultPins,
          },
          null,
          2,
        )}\n`;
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

  private ensureVaultPinsEntry(
    data: PersistedOrcaSessionsFile,
    vaultRoot: string,
  ): { entry: PersistedVaultPinsEntry; migrated: boolean } {
    if (Object.prototype.hasOwnProperty.call(data.vaultPins, vaultRoot)) {
      return { entry: data.vaultPins[vaultRoot]!, migrated: false };
    }
    const legacy = deriveLegacyVaultPins(data, vaultRoot);
    if (legacy) {
      return { entry: legacy, migrated: true };
    }
    return { entry: { pinnedChats: [], activeChat: null }, migrated: false };
  }

  async listPinnedChats(vaultRoot: string): Promise<OrcaVaultPinsState> {
    const cleanRoot = vaultRoot.trim();
    if (!cleanRoot) {
      return { vaultRoot: "", pinnedChats: [], activeChat: null };
    }
    await this.sessionWriteQueue.catch(() => undefined);
    const data = await this.loadSessionsFile();
    const { entry, migrated } = this.ensureVaultPinsEntry(data, cleanRoot);
    if (migrated) {
      return this.mutateSessionsFile((latest) => {
        const { entry: current } = this.ensureVaultPinsEntry(latest, cleanRoot);
        const nextVaultPins = {
          ...latest.vaultPins,
          [cleanRoot]: current,
        };
        return {
          vaultPins: nextVaultPins,
          result: {
            vaultRoot: cleanRoot,
            pinnedChats: current.pinnedChats,
            activeChat: current.activeChat,
          },
        };
      });
    }
    return {
      vaultRoot: cleanRoot,
      pinnedChats: entry.pinnedChats,
      activeChat: entry.activeChat,
    };
  }

  async addPinnedChat(
    vaultRoot: string,
    input: OrcaAddPinnedChatInput,
  ): Promise<OrcaVaultPinsState> {
    const cleanRoot = vaultRoot.trim();
    const cleanBot = input.botName.trim() || DEFAULT_BOT_NAME;
    const cleanSession = normalizeOrcaSessionId(input.sessionId);
    const cleanTitle = input.title?.trim() || undefined;
    if (!cleanRoot || !cleanSession) {
      return this.listPinnedChats(cleanRoot);
    }

    return this.mutateSessionsFile((data) => {
      const { entry } = this.ensureVaultPinsEntry(data, cleanRoot);
      const existingIdx = entry.pinnedChats.findIndex(
        (p) => p.botName === cleanBot && p.sessionId === cleanSession,
      );
      let nextPinned: OrcaPinnedChat[];
      if (existingIdx >= 0) {
        nextPinned = entry.pinnedChats.map((p, idx) =>
          idx === existingIdx && cleanTitle ? { ...p, title: cleanTitle } : p,
        );
      } else {
        nextPinned = [
          ...entry.pinnedChats,
          {
            botName: cleanBot,
            sessionId: cleanSession,
            ...(cleanTitle ? { title: cleanTitle } : {}),
            addedAt: Date.now(),
          },
        ];
      }

      const shouldActivate =
        input.activate !== false || entry.activeChat === null;
      const nextActive: OrcaActiveChatPointer | null = shouldActivate
        ? { botName: cleanBot, sessionId: cleanSession }
        : entry.activeChat;

      const nextEntry: PersistedVaultPinsEntry = {
        pinnedChats: nextPinned,
        activeChat: nextActive,
      };
      const nextLastSelected = shouldActivate
        ? {
            ...data.lastSelected,
            [makeSelectionKey(cleanBot, cleanRoot)]: cleanSession,
          }
        : data.lastSelected;

      return {
        lastSelected: nextLastSelected,
        vaultPins: {
          ...data.vaultPins,
          [cleanRoot]: nextEntry,
        },
        result: {
          vaultRoot: cleanRoot,
          pinnedChats: nextEntry.pinnedChats,
          activeChat: nextEntry.activeChat,
        },
      };
    });
  }

  async removePinnedChat(
    vaultRoot: string,
    botName: string,
    sessionId: string,
  ): Promise<OrcaVaultPinsState> {
    const cleanRoot = vaultRoot.trim();
    const cleanBot = botName.trim() || DEFAULT_BOT_NAME;
    const cleanSession = normalizeOrcaSessionId(sessionId);
    if (!cleanRoot || !cleanSession) {
      return this.listPinnedChats(cleanRoot);
    }

    return this.mutateSessionsFile((data) => {
      const { entry } = this.ensureVaultPinsEntry(data, cleanRoot);
      const removeIdx = entry.pinnedChats.findIndex(
        (p) => p.botName === cleanBot && p.sessionId === cleanSession,
      );
      const nextPinned =
        removeIdx >= 0
          ? entry.pinnedChats.filter((_, idx) => idx !== removeIdx)
          : entry.pinnedChats;

      let nextActive = entry.activeChat;
      if (
        nextActive &&
        nextActive.botName === cleanBot &&
        nextActive.sessionId === cleanSession
      ) {
        const fallback =
          nextPinned[Math.min(Math.max(0, removeIdx), nextPinned.length - 1)] ??
          null;
        nextActive = fallback
          ? { botName: fallback.botName, sessionId: fallback.sessionId }
          : null;
      }

      const nextEntry: PersistedVaultPinsEntry = {
        pinnedChats: nextPinned,
        activeChat: nextActive,
      };
      return {
        vaultPins: {
          ...data.vaultPins,
          [cleanRoot]: nextEntry,
        },
        result: {
          vaultRoot: cleanRoot,
          pinnedChats: nextEntry.pinnedChats,
          activeChat: nextEntry.activeChat,
        },
      };
    });
  }

  async setActivePinnedChat(
    vaultRoot: string,
    activeChat: OrcaActiveChatPointer | null,
  ): Promise<OrcaVaultPinsState> {
    const cleanRoot = vaultRoot.trim();
    if (!cleanRoot) {
      return { vaultRoot: "", pinnedChats: [], activeChat: null };
    }
    const normalizedActive = activeChat
      ? {
          botName: activeChat.botName.trim() || DEFAULT_BOT_NAME,
          sessionId: normalizeOrcaSessionId(activeChat.sessionId),
        }
      : null;

    return this.mutateSessionsFile((data) => {
      const { entry } = this.ensureVaultPinsEntry(data, cleanRoot);
      const nextActive =
        normalizedActive && normalizedActive.sessionId
          ? normalizedActive
          : null;
      const nextEntry: PersistedVaultPinsEntry = {
        pinnedChats: entry.pinnedChats,
        activeChat: nextActive,
      };
      const nextLastSelected = nextActive
        ? {
            ...data.lastSelected,
            [makeSelectionKey(nextActive.botName, cleanRoot)]:
              nextActive.sessionId,
          }
        : data.lastSelected;

      return {
        lastSelected: nextLastSelected,
        vaultPins: {
          ...data.vaultPins,
          [cleanRoot]: nextEntry,
        },
        result: {
          vaultRoot: cleanRoot,
          pinnedChats: nextEntry.pinnedChats,
          activeChat: nextEntry.activeChat,
        },
      };
    });
  }

  listAllBotChats(): Promise<OrcaAllBotChatItem[]> {
    if (this.listAllBotChatsInflight) {
      return this.listAllBotChatsInflight;
    }

    const run = (async () => {
      let bots: OrcaBotSummary[] = [];
      try {
        const { json } = await this.runJson(["bot", "list", "--json"], {
          timeoutMs: 10_000,
        });
        bots = extractBotsFromBotListResponse(json);
      } catch {
        bots = [{ name: DEFAULT_BOT_NAME }];
      }

      if (bots.length === 0) {
        bots = [{ name: DEFAULT_BOT_NAME }];
      }

      const settled = await Promise.allSettled(
        bots.map(async (bot) => {
          const chats = await this.listBotChats(bot.name);
          return { botName: bot.name, chats };
        }),
      );

      const items: OrcaAllBotChatItem[] = [];
      const seen = new Set<string>();

      for (const outcome of settled) {
        if (outcome.status !== "fulfilled") continue;
        const { botName, chats } = outcome.value;
        for (const chat of chats) {
          if (chat.closed) continue;
          const key = makeChatPinKey(botName, chat.id);
          if (seen.has(key)) continue;
          seen.add(key);
          items.push({
            botName,
            sessionId: chat.id,
            title: chat.title,
            updatedAt: chat.lastActivityAt,
            isHome: chat.home,
            isWorking: Boolean(chat.working) || this.activePolls.has(chat.id),
            ...(chat.lastAsked !== undefined
              ? { lastAsked: chat.lastAsked }
              : {}),
            ...(chat.lastSaid !== undefined ? { lastSaid: chat.lastSaid } : {}),
            closed: chat.closed,
          });
        }
      }

      items.sort((a, b) => {
        if (b.updatedAt !== a.updatedAt) return b.updatedAt - a.updatedAt;
        if (a.isHome !== b.isHome) return a.isHome ? -1 : 1;
        const botCmp = a.botName.localeCompare(b.botName);
        if (botCmp !== 0) return botCmp;
        return a.title.localeCompare(b.title);
      });

      return items;
    })();

    let tracked: Promise<OrcaAllBotChatItem[]>;
    tracked = run.finally(() => {
      if (this.listAllBotChatsInflight === tracked) {
        this.listAllBotChatsInflight = null;
      }
    });
    this.listAllBotChatsInflight = tracked;
    return tracked;
  }

  async listBotWork(botName: string): Promise<OrcaBotWorkItem[]> {
    const cleanBot = botName.trim() || DEFAULT_BOT_NAME;
    try {
      const { json } = await this.runJson(
        ["bot", "work", "list", "--bot", cleanBot, "--json"],
        { timeoutMs: 10_000 },
      );
      return extractBotWorkFromResponse(json, cleanBot);
    } catch {
      return [];
    }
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

  async listBotChats(botName: string): Promise<OrcaBotChatSummary[]> {
    const cleanBot = botName.trim() || DEFAULT_BOT_NAME;
    const { json } = await this.runJson([
      "bot",
      "chats",
      "--bot",
      cleanBot,
      "--json",
    ]);
    return extractBotChatsFromResponse(json);
  }

  async getLastSelectedSession(
    botName: string,
    vaultRoot: string,
  ): Promise<string | null> {
    if (!vaultRoot) return null;
    await this.sessionWriteQueue.catch(() => undefined);
    const data = await this.loadSessionsFile();
    const key = makeSelectionKey(botName.trim() || DEFAULT_BOT_NAME, vaultRoot);
    return data.lastSelected[key] ?? null;
  }

  async setLastSelectedSession(
    botName: string,
    vaultRoot: string,
    sessionId: string | null,
  ): Promise<void> {
    if (!vaultRoot) return;
    const key = makeSelectionKey(botName.trim() || DEFAULT_BOT_NAME, vaultRoot);
    await this.mutateSessionsFile((data) => {
      const nextLastSelected = { ...data.lastSelected };
      if (sessionId && sessionId.trim()) {
        nextLastSelected[key] = normalizeOrcaSessionId(sessionId);
      } else {
        delete nextLastSelected[key];
      }
      return { lastSelected: nextLastSelected, result: undefined };
    });
  }

  async deleteLocalSession(sessionId: string): Promise<void> {
    const normalized = normalizeOrcaSessionId(sessionId);
    this.cancelPoll(normalized);
    this.wokenSessions.delete(normalized);
    await this.mutateSessionsFile((data) => ({
      sessions: data.sessions.filter((s) => s.sessionId !== normalized),
      result: undefined,
    }));
  }

  async createSession(
    botName: string,
    vaultRoot: string,
    title?: string,
  ): Promise<OrcaSessionRecord> {
    const target = await this.resolveBot(botName);
    const launchArgs = (workspace: string) => [
      "agent",
      "launch",
      "--agent",
      target.agent,
      "--worktree",
      workspace,
      "--surface",
      "chat",
      "--json",
    ];
    let launchVal: Record<string, unknown>;
    try {
      ({ json: launchVal } = await this.runJson(launchArgs(target.workspace)));
    } catch (err) {
      if (
        err instanceof OrcaBridgeError &&
        err.code?.toLowerCase() === "selector_not_found"
      ) {
        const { json: psVal } = await this.runJson([
          "worktree",
          "ps",
          "--json",
        ]);
        const freshWorkspace = extractBotWorkspaceFromWorktreePsResponse(
          psVal,
          target.botName,
        );
        if (freshWorkspace && freshWorkspace !== target.workspace) {
          ({ json: launchVal } = await this.runJson(
            launchArgs(freshWorkspace),
          ));
        } else {
          throw err;
        }
      } else {
        throw err;
      }
    }
    const sessionId = extractSessionIdFromLaunchResponse(launchVal);
    this.wokenSessions.add(sessionId);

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

    await this.mutateSessionsFile((data) => {
      const filtered = data.sessions.filter((s) => s.sessionId !== sessionId);
      const nextLastSelected = vaultRoot
        ? {
            ...data.lastSelected,
            [makeSelectionKey(target.botName, vaultRoot)]: sessionId,
          }
        : data.lastSelected;
      let nextVaultPins = data.vaultPins;
      const cleanRoot = vaultRoot.trim();
      if (cleanRoot) {
        const { entry } = this.ensureVaultPinsEntry(data, cleanRoot);
        const alreadyPinned = entry.pinnedChats.some(
          (p) => p.botName === target.botName && p.sessionId === sessionId,
        );
        const nextPinned = alreadyPinned
          ? entry.pinnedChats
          : [
              ...entry.pinnedChats,
              {
                botName: target.botName,
                sessionId,
                title: resolvedTitle,
                addedAt: now,
              },
            ];
        nextVaultPins = {
          ...data.vaultPins,
          [cleanRoot]: {
            pinnedChats: nextPinned,
            activeChat: { botName: target.botName, sessionId },
          },
        };
      }
      return {
        sessions: [record, ...filtered].slice(0, 200),
        lastSelected: nextLastSelected,
        vaultPins: nextVaultPins,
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

  async ensureChatOpen(botName: string, sessionId: string): Promise<void> {
    const normalized = normalizeOrcaSessionId(sessionId);
    const cleanBot = botName.trim() || DEFAULT_BOT_NAME;
    await this.runJson([
      "bot",
      "chats",
      "open",
      normalized,
      "--bot",
      cleanBot,
      "--json",
    ]);
    this.wokenSessions.add(normalized);
  }

  async sendMessage(
    sessionId: string,
    text: string,
    options: OrcaSendOptions = {},
  ): Promise<OrcaSendResult> {
    const normalized = normalizeOrcaSessionId(sessionId);
    const cleanBot = options.botName?.trim();
    let wokeBeforeSend = false;

    if (options.ensureOpen && cleanBot && !this.wokenSessions.has(normalized)) {
      await this.ensureChatOpen(cleanBot, normalized);
      wokeBeforeSend = true;
    }

    const sendArgs = [
      "agent",
      "send",
      `${SESSION_PREFIX}${normalized}`,
      text,
      ...(options.now ? ["--now"] : []),
      "--json",
    ];

    let json: Record<string, unknown>;
    try {
      ({ json } = await this.runJson(sendArgs));
    } catch (err) {
      if (
        !wokeBeforeSend &&
        cleanBot &&
        err instanceof OrcaBridgeError &&
        err.kind === "chat_unavailable"
      ) {
        await this.ensureChatOpen(cleanBot, normalized);
        ({ json } = await this.runJson(sendArgs));
      } else {
        throw err;
      }
    }

    this.wokenSessions.add(normalized);
    const result = extractSendResultFromResponse(normalized, json);

    const now = Date.now();
    await this.mutateSessionsFile((data) => ({
      sessions: data.sessions.map((s) =>
        s.sessionId === normalized ? { ...s, updatedAt: now } : s,
      ),
      result: undefined,
    }));

    void this.waitAndPoll(normalized, result.requestId, options.botName);
    return result;
  }

  async saveAttachment(
    input: OrcaSaveAttachmentInput,
  ): Promise<OrcaSavedAttachment> {
    if (!input || typeof input !== "object") {
      throw new Error("Invalid image attachment payload");
    }
    const rawBytes = input.bytes;
    const bytes =
      rawBytes instanceof Uint8Array
        ? rawBytes
        : ArrayBuffer.isView(rawBytes)
          ? new Uint8Array(
              (rawBytes as ArrayBufferView).buffer,
              (rawBytes as ArrayBufferView).byteOffset,
              (rawBytes as ArrayBufferView).byteLength,
            )
          : null;
    if (!bytes || bytes.byteLength === 0) {
      throw new Error("Image attachment is empty");
    }
    if (bytes.byteLength > MAX_ORCA_ATTACHMENT_BYTES) {
      throw new Error(
        `Image attachment exceeds ${Math.round(MAX_ORCA_ATTACHMENT_BYTES / (1024 * 1024))}MB limit`,
      );
    }

    const resolved = resolveOrcaAttachmentExtension(
      typeof input.mime === "string" ? input.mime : "",
      typeof input.name === "string" ? input.name : undefined,
    );
    if (!resolved) {
      throw new Error(
        "Unsupported image format (supported: PNG, JPEG, WebP, GIF)",
      );
    }

    const rootDir = resolve(this.getAttachmentsDir());
    const id = `${Date.now()}-${randomUUID().slice(0, 8)}`;
    const filename = `${id}.${resolved.ext}`;
    const destPath = resolve(rootDir, filename);
    if (!destPath.startsWith(`${rootDir}${sep}`)) {
      throw new Error("Refusing to write attachment outside attachments dir");
    }

    await mkdir(rootDir, { recursive: true });
    await writeFile(destPath, bytes);

    return {
      id,
      path: destPath,
      filename,
      mime: resolved.mime,
      size: bytes.byteLength,
      previewUrl: `${this.attachmentUrlPrefix}${encodeURIComponent(filename)}`,
    };
  }

  async pickImageAttachments(): Promise<OrcaSavedAttachment[]> {
    if (!this.pickImagePathsOverride) {
      return [];
    }
    const filePaths = await this.pickImagePathsOverride();
    const saved: OrcaSavedAttachment[] = [];
    for (const filePath of filePaths) {
      const info = await stat(filePath);
      if (!info.isFile()) continue;
      if (info.size > MAX_ORCA_ATTACHMENT_BYTES) {
        throw new Error(
          `${basename(filePath)} exceeds ${Math.round(MAX_ORCA_ATTACHMENT_BYTES / (1024 * 1024))}MB limit`,
        );
      }
      const buf = await readFile(filePath);
      const attachment = await this.saveAttachment({
        mime: "",
        name: basename(filePath),
        bytes: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength),
      });
      saved.push(attachment);
    }
    return saved;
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
    const schedulePoll = (delayMs: number) => {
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
            ...(snapshot.stageSummary
              ? { stageSummary: snapshot.stageSummary }
              : {}),
            messages: snapshot.messages,
            ...(snapshot.trailingCardSlots
              ? { trailingCardSlots: snapshot.trailingCardSlots }
              : {}),
          });
        } catch {
          // Transient poll read failures should not abort wait
        }
        if (!handle.cancelled && !pollDone) {
          schedulePoll(this.pollIntervalMs);
        }
      }, delayMs);
    };

    schedulePoll(Math.min(this.pollIntervalMs, INITIAL_POLL_DELAY_MS));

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
      ...(finalSnapshot?.trailingCardSlots
        ? { trailingCardSlots: finalSnapshot.trailingCardSlots }
        : {}),
      activeTools: stillWorking ? (finalSnapshot?.activeTools ?? []) : [],
      ...(stillWorking && finalSnapshot?.stageSummary
        ? { stageSummary: finalSnapshot.stageSummary }
        : {}),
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
