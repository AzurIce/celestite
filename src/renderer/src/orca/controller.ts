import { createSignal } from "solid-js";
import type {
  ActiveEditorSnapshot,
  OrcaActiveChatPointer,
  OrcaAddPinnedChatInput,
  OrcaAllBotChatItem,
  OrcaBotChatSummary,
  OrcaBotResolution,
  OrcaBotSummary,
  OrcaBotWorkItem,
  OrcaChatMessage,
  OrcaConnectionState,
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
} from "@shared/orca";
import {
  buildAttachedImagesBlock,
  composeOutgoingMessage,
  computeSelectionSignature,
  consumeOneShotChipsAfterSend,
  createAutoFileChipFromEditor,
  createAutoSelectionChipFromEditor,
  createChipsFromEditor,
  isSameFileContextFingerprint,
  parseUserMessagePayload,
  resolvePushContextForSend,
  withChipDirtyState,
  type DiagnosticsSnapshotForChip,
  type FileContextChip,
  type OrcaContextChip,
  type SelectionContextChip,
  type SentFileContextFingerprint,
} from "./contextBuilder";

export interface OrcaBridgeApi {
  getStatus: () => Promise<OrcaStatusResult>;
  resolveBot: (botName: string) => Promise<OrcaBotResolution>;
  listSessions: (
    botName: string,
    vaultRoot: string,
  ) => Promise<OrcaSessionRecord[]>;
  listBotChats?: (botName: string) => Promise<OrcaBotChatSummary[]>;
  listAllBotChats?: () => Promise<OrcaAllBotChatItem[]>;
  listPinnedChats?: (vaultRoot: string) => Promise<OrcaVaultPinsState>;
  addPinnedChat?: (
    vaultRoot: string,
    input: OrcaAddPinnedChatInput,
  ) => Promise<OrcaVaultPinsState>;
  removePinnedChat?: (
    vaultRoot: string,
    botName: string,
    sessionId: string,
  ) => Promise<OrcaVaultPinsState>;
  setActivePinnedChat?: (
    vaultRoot: string,
    activeChat: OrcaActiveChatPointer | null,
  ) => Promise<OrcaVaultPinsState>;
  listBotWork?: (botName: string) => Promise<OrcaBotWorkItem[]>;
  getLastSelectedSession?: (
    botName: string,
    vaultRoot: string,
  ) => Promise<string | null>;
  setLastSelectedSession?: (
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
  ensureChatOpen?: (botName: string, sessionId: string) => Promise<void>;
  openInOrca: (botName: string, sessionId: string) => Promise<void>;
  saveAttachment?: (
    input: OrcaSaveAttachmentInput,
  ) => Promise<OrcaSavedAttachment>;
  pickImageAttachments?: () => Promise<OrcaSavedAttachment[]>;
  registerMcpBridge: (botName: string) => Promise<OrcaMcpRegistrationResult>;
  unregisterMcpBridge: (botName: string) => Promise<OrcaMcpRegistrationResult>;
  onTurnUpdate: (listener: (event: OrcaTurnUpdateEvent) => void) => () => void;
  listCards?: (vaultRoot?: string) => Promise<OrcaNotistCardRecord[]>;
  getCard?: (cardId: string) => Promise<OrcaNotistCardRecord | null>;
  onCardCreated?: (
    listener: (card: OrcaNotistCardRecord) => void,
  ) => () => void;
}

import { getTransport } from "../transport";

export interface CreateOrcaControllerOptions {
  api?: () => OrcaBridgeApi | undefined;
  fastPollIntervalMs?: number;
  idlePollIntervalMs?: number;
  workActivePollIntervalMs?: number;
  workIdlePollIntervalMs?: number;
  mcpNoticeAutoDismissMs?: number;
  focusSyncDebounceMs?: number;
  offlineProbeThrottleMs?: number;
}

export type OrcaWorkingSource = "idle" | "local" | "background";

const DEFAULT_READ_LIMIT = 100;
const DEFAULT_FAST_POLL_MS = 700;
const DEFAULT_IDLE_POLL_MS = 4_500;
const DEFAULT_WORK_ACTIVE_POLL_MS = 4_000;
const DEFAULT_WORK_IDLE_POLL_MS = 15_000;
const RECENT_TURN_FAST_WORK_WINDOW_MS = 15_000;
const DEFAULT_MCP_NOTICE_MS = 4_000;
const DEFAULT_FOCUS_SYNC_DEBOUNCE_MS = 300;
const DEFAULT_OFFLINE_PROBE_THROTTLE_MS = 3_000;

export function resolveOrcaConnectionState(
  status: OrcaStatusResult | null,
  checkingStatus: boolean,
): OrcaConnectionState {
  if (!status) {
    return "connecting";
  }
  if (checkingStatus && !status.running) {
    return "connecting";
  }
  if (status.state) {
    return status.state;
  }
  if (status.running) {
    return "ready";
  }
  if (!status.available) {
    return "cli_missing";
  }
  return "not_running";
}

export function isWorkingState(state: string | undefined): boolean {
  if (!state) return false;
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

export function isWorkingWorkState(state: string | undefined): boolean {
  if (!state) return false;
  const lower = state.trim().toLowerCase();
  return (
    lower === "working" ||
    lower === "running" ||
    lower === "busy" ||
    lower === "queued" ||
    lower === "starting" ||
    lower === "pending" ||
    lower === "in_progress"
  );
}

export interface MatchedChatWorkers {
  active: OrcaBotWorkItem[];
  recent: OrcaBotWorkItem[];
}

export function matchWorkersForChat(
  items: readonly OrcaBotWorkItem[],
  chat: {
    chatTitle?: string | null;
    isHome?: boolean;
    nowMs?: number;
    recentWindowMs?: number;
  },
): MatchedChatWorkers {
  const targetTitle = (chat.chatTitle ?? "").trim().toLowerCase();
  const isHome = Boolean(chat.isHome);
  if (!targetTitle && !isHome) {
    return { active: [], recent: [] };
  }

  const active: OrcaBotWorkItem[] = [];
  const recent: OrcaBotWorkItem[] = [];
  const nowMs = chat.nowMs ?? Date.now();
  const recentWindowMs = chat.recentWindowMs;

  for (const item of items) {
    const srcTitle = (item.source?.title ?? "").trim().toLowerCase();
    const srcKind = (item.source?.source ?? "").trim().toLowerCase();
    const matched =
      (targetTitle.length > 0 && srcTitle === targetTitle) ||
      (isHome && (srcTitle === "home" || (!srcTitle && srcKind === "home")));
    if (!matched) continue;

    if (isWorkingWorkState(item.state)) {
      active.push(item);
    } else if (
      recentWindowMs === undefined ||
      (item.startedAt > 0 && nowMs - item.startedAt <= recentWindowMs)
    ) {
      recent.push(item);
    }
  }

  const byStartedDesc = (a: OrcaBotWorkItem, b: OrcaBotWorkItem) => {
    if (b.startedAt !== a.startedAt) return b.startedAt - a.startedAt;
    return a.id.localeCompare(b.id);
  };
  active.sort(byStartedDesc);
  recent.sort(byStartedDesc);
  return { active, recent };
}

export function filterAndSortAllBotChats(
  chats: readonly OrcaAllBotChatItem[],
  query: string,
  botFilter?: string | null,
): OrcaAllBotChatItem[] {
  const q = query.trim().toLowerCase();
  const targetBot = botFilter?.trim() || null;
  const list = chats.filter((chat) => {
    if (chat.closed) return false;
    if (targetBot && chat.botName !== targetBot) return false;
    if (!q) return true;
    const composite = `${chat.botName} / ${chat.title}`.toLowerCase();
    return (
      composite.includes(q) ||
      chat.botName.toLowerCase().includes(q) ||
      chat.title.toLowerCase().includes(q) ||
      (chat.lastSaid ?? "").toLowerCase().includes(q) ||
      (chat.lastAsked ?? "").toLowerCase().includes(q)
    );
  });

  const score = (chat: OrcaAllBotChatItem): number => {
    if (!q) return 0;
    const bot = chat.botName.toLowerCase();
    const title = chat.title.toLowerCase();
    const composite = `${bot}/${title}`;
    if (title === q || composite === q) return 0;
    if (title.startsWith(q) || bot.startsWith(q)) return 1;
    if (title.includes(q) || bot.includes(q)) return 2;
    return 3;
  };

  return [...list].sort((a, b) => {
    if (q) {
      const sa = score(a);
      const sb = score(b);
      if (sa !== sb) return sa - sb;
    }
    if (b.updatedAt !== a.updatedAt) return b.updatedAt - a.updatedAt;
    if (a.isHome !== b.isHome) return a.isHome ? -1 : 1;
    const botCmp = a.botName.localeCompare(b.botName);
    if (botCmp !== 0) return botCmp;
    return a.title.localeCompare(b.title);
  });
}

export function buildBotFilterOptions(
  bots: readonly Pick<OrcaBotSummary, "name">[],
  chats: readonly Pick<OrcaAllBotChatItem, "botName" | "closed">[],
): string[] {
  const names: string[] = [];
  const seen = new Set<string>();
  for (const bot of bots) {
    const clean = bot.name.trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    names.push(clean);
  }
  for (const chat of chats) {
    if (chat.closed) continue;
    const clean = chat.botName.trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    names.push(clean);
  }
  return names;
}

export function resolveCreateTargetBot(options: {
  filterBot: string | null;
  manualBot: string;
  availableBots: readonly string[];
  defaultBot: string;
}): string {
  const filtered = options.filterBot?.trim();
  if (filtered) return filtered;
  const names = options.availableBots.map((n) => n.trim()).filter(Boolean);
  const manual = options.manualBot.trim();
  if (manual && (names.length === 0 || names.includes(manual))) {
    return manual;
  }
  const def = options.defaultBot.trim();
  if (def && (names.length === 0 || names.includes(def))) {
    return def;
  }
  return names[0] ?? def ?? "Life";
}

/**
 * Canonicalizes a user message payload so optimistic bubbles match the
 * server transcript even when:
 * - remote HTTP/WS rewrites `vault: /vault` <-> `vault: /real/host/path`
 *   inside `[Celestite Context]` (with or without `(scope: ...)`);
 * - line endings differ (`\r\n` vs `\n`) or trailing spaces/blank lines vary;
 * - attachment directory prefixes differ while filenames match.
 */
export function canonicalizeUserMessageForMatch(rawText: string): string {
  const normalized = rawText
    .replace(/\r\n?/g, "\n")
    .trim()
    .replace(
      /^(\[Celestite Context\]\nvault:\s+)[^\n]*?(?:(\s+\(scope:\s+[^)\n]*\)))?(?=\n|$)/,
      (_match, prefix: string, scope?: string) =>
        `${prefix}<vault>${scope ?? ""}`,
    );
  const parsed = parseUserMessagePayload(normalized);
  const canonicalContext = parsed.contextBlock
    ? parsed.contextBlock.replace(/[ \t]+$/gm, "").trim()
    : "";
  const canonicalImages = parsed.attachedImages
    .map((img) => img.filename.toLowerCase())
    .join("\0");
  const canonicalBody = parsed.body.replace(/[ \t]+$/gm, "").trim();
  return `${canonicalContext}\u0001${canonicalImages}\u0001${canonicalBody}`;
}

export function doUserMessagesMatchForReconciliation(
  optimisticText: string,
  serverText: string,
): boolean {
  return (
    canonicalizeUserMessageForMatch(optimisticText) ===
    canonicalizeUserMessageForMatch(serverText)
  );
}

export function shouldSendOnComposerKeyDown(
  e: Pick<
    KeyboardEvent,
    "key" | "shiftKey" | "altKey" | "isComposing" | "repeat" | "keyCode"
  >,
  imeComposing = false,
): boolean {
  if (e.key !== "Enter") return false;
  if (e.shiftKey || e.altKey) return false;
  if (e.repeat) return false;
  if (e.isComposing || imeComposing || e.keyCode === 229) return false;
  return true;
}

function canonicalizeMessageForAnchor(msg: OrcaChatMessage): string {
  return msg.role === "user"
    ? canonicalizeUserMessageForMatch(msg.text)
    : msg.text.replace(/\r\n?/g, "\n").trim();
}

interface OptimisticAnchor {
  tail: Array<{ role: OrcaChatMessage["role"]; canonicalKey: string }>;
}

interface PendingOptimisticEntry {
  message: OrcaChatMessage;
  canonicalKey: string;
  anchor: OptimisticAnchor | null;
  priorSameAfterAnchor: number;
}

function findAnchorEndIndex(
  incoming: readonly OrcaChatMessage[],
  incomingKeys: readonly string[],
  anchor: OptimisticAnchor | null,
): number | null {
  if (!anchor || anchor.tail.length === 0) return -1;
  const tailLen = anchor.tail.length;
  for (let idx = incoming.length - 1; idx >= tailLen - 1; idx--) {
    let matched = true;
    for (let offset = 0; offset < tailLen; offset++) {
      const target = anchor.tail[tailLen - 1 - offset]!;
      const msg = incoming[idx - offset]!;
      if (
        msg.role !== target.role ||
        incomingKeys[idx - offset] !== target.canonicalKey
      ) {
        matched = false;
        break;
      }
    }
    if (matched) return idx;
  }
  return null;
}

function areCardSlotsEqual(
  a: readonly OrcaMessageCardSlot[] | undefined,
  b: readonly OrcaMessageCardSlot[] | undefined,
): boolean {
  const lenA = a?.length ?? 0;
  const lenB = b?.length ?? 0;
  if (lenA !== lenB) return false;
  for (let i = 0; i < lenA; i++) {
    const sa = a![i]!;
    const sb = b![i]!;
    if (
      sa.cardId !== sb.cardId ||
      sa.toolName !== sb.toolName ||
      sa.state !== sb.state ||
      sa.turnIndex !== sb.turnIndex ||
      sa.ordinalInSession !== sb.ordinalInSession
    ) {
      return false;
    }
  }
  return true;
}

export function reconcileChatMessages(
  prev: readonly OrcaChatMessage[],
  next: readonly OrcaChatMessage[],
): readonly OrcaChatMessage[] {
  if (
    prev.length === next.length &&
    prev.every(
      (msg, i) =>
        msg.role === next[i]!.role &&
        msg.text === next[i]!.text &&
        msg.turnIndex === next[i]!.turnIndex &&
        areCardSlotsEqual(msg.renderCardSlots, next[i]!.renderCardSlots),
    )
  ) {
    return prev;
  }

  if (prev.length === 0 || next.length === 0) {
    return next;
  }

  // Find alignment shift in case older entries rolled off the --limit window
  let shift = 0;
  if (prev[0]!.role !== next[0]!.role || prev[0]!.text !== next[0]!.text) {
    shift = -1;
    for (let s = 1; s < prev.length; s++) {
      if (prev[s]!.role === next[0]!.role && prev[s]!.text === next[0]!.text) {
        const nextMatches =
          next.length === 1 ||
          s + 1 >= prev.length ||
          (prev[s + 1]!.role === next[1]!.role &&
            prev[s + 1]!.text === next[1]!.text);
        if (nextMatches) {
          shift = s;
          break;
        }
      }
    }
  }

  if (shift < 0) {
    return next;
  }

  const merged: OrcaChatMessage[] = new Array(next.length);
  for (let i = 0; i < next.length; i++) {
    const existing = prev[i + shift];
    const incoming = next[i]!;
    if (
      existing &&
      existing.role === incoming.role &&
      existing.text === incoming.text &&
      existing.turnIndex === incoming.turnIndex &&
      areCardSlotsEqual(existing.renderCardSlots, incoming.renderCardSlots)
    ) {
      merged[i] = existing;
    } else {
      merged[i] = incoming;
    }
  }
  return merged;
}

export function areToolActivitiesEqual(
  prev: readonly OrcaToolActivity[],
  next: readonly OrcaToolActivity[],
): boolean {
  if (prev.length !== next.length) return false;
  for (let i = 0; i < prev.length; i++) {
    const a = prev[i]!;
    const b = next[i]!;
    if (a.name !== b.name || a.state !== b.state || a.detail !== b.detail) {
      return false;
    }
  }
  return true;
}

export function isNearBottom(
  metrics: { scrollTop: number; scrollHeight: number; clientHeight: number },
  thresholdPx = 48,
): boolean {
  const distanceFromBottom =
    metrics.scrollHeight - (metrics.scrollTop + metrics.clientHeight);
  return distanceFromBottom <= thresholdPx;
}

function looksChatUnavailable(message: string): boolean {
  const lower = message.toLowerCase();
  return (
    lower.includes("chat_closed") ||
    lower.includes("not_found") ||
    lower.includes("not found") ||
    lower.includes("archived") ||
    lower.includes("agent_unknown") ||
    lower.includes("session_unknown")
  );
}

function mergeChatsWithLocalSessions(
  remoteChats: readonly OrcaBotChatSummary[],
  localSessions: readonly OrcaSessionRecord[],
): OrcaBotChatSummary[] {
  const byId = new Map<string, OrcaBotChatSummary>();
  for (const chat of remoteChats) {
    byId.set(chat.id, chat);
  }
  for (const local of localSessions) {
    if (!byId.has(local.sessionId)) {
      byId.set(local.sessionId, {
        id: local.sessionId,
        title: local.title,
        lastActivityAt: local.updatedAt || local.createdAt,
        home: false,
        closed: false,
      });
    }
  }
  const merged = Array.from(byId.values());
  merged.sort((a, b) => {
    if (b.lastActivityAt !== a.lastActivityAt) {
      return b.lastActivityAt - a.lastActivityAt;
    }
    if (a.home !== b.home) return a.home ? -1 : 1;
    return a.title.localeCompare(b.title);
  });
  return merged;
}

export function createOrcaController(
  options: CreateOrcaControllerOptions = {},
) {
  const getApi =
    options.api ??
    (() => {
      if (typeof window === "undefined") return undefined;
      const transport = getTransport();
      return transport.capabilities.orca ? transport.orca : undefined;
    });
  const fastPollIntervalMs = options.fastPollIntervalMs ?? DEFAULT_FAST_POLL_MS;
  const idlePollIntervalMs = options.idlePollIntervalMs ?? DEFAULT_IDLE_POLL_MS;
  const workActivePollIntervalMs =
    options.workActivePollIntervalMs ?? DEFAULT_WORK_ACTIVE_POLL_MS;
  const workIdlePollIntervalMs =
    options.workIdlePollIntervalMs ?? DEFAULT_WORK_IDLE_POLL_MS;
  const mcpNoticeAutoDismissMs =
    options.mcpNoticeAutoDismissMs ?? DEFAULT_MCP_NOTICE_MS;
  const focusSyncDebounceMs =
    options.focusSyncDebounceMs ?? DEFAULT_FOCUS_SYNC_DEBOUNCE_MS;
  const offlineProbeThrottleMs =
    options.offlineProbeThrottleMs ?? DEFAULT_OFFLINE_PROBE_THROTTLE_MS;

  const [status, setStatus] = createSignal<OrcaStatusResult | null>(null);
  const [checkingStatus, setCheckingStatus] = createSignal(false);
  const connectionState = (): OrcaConnectionState =>
    resolveOrcaConnectionState(status(), checkingStatus());
  const [selectedBot, setSelectedBot] = createSignal("Life");
  const [botResolution, setBotResolution] =
    createSignal<OrcaBotResolution | null>(null);
  const [mcpBusy, setMcpBusy] = createSignal(false);
  const [mcpNotice, setMcpNotice] = createSignal<string | null>(null);

  const [vaultRoot, setVaultRootSignal] = createSignal<string | null>(null);
  const [sessions, setSessions] = createSignal<OrcaSessionRecord[]>([]);
  const [botChats, setBotChats] = createSignal<OrcaBotChatSummary[]>([]);
  const [pinnedChats, setPinnedChats] = createSignal<OrcaPinnedChat[]>([]);
  const [allBotChats, setAllBotChats] = createSignal<OrcaAllBotChatItem[]>([]);
  const [loadingAllBotChats, setLoadingAllBotChats] = createSignal(false);
  const [botWorkByBot, setBotWorkByBot] = createSignal<
    Record<string, OrcaBotWorkItem[]>
  >({});
  const [workingSessionIds, setWorkingSessionIds] = createSignal<
    ReadonlySet<string>
  >(new Set());
  const [loadingChats, setLoadingChats] = createSignal(false);
  const [lastSelectedSessionId, setLastSelectedSessionId] = createSignal<
    string | null
  >(null);
  const [activeSessionId, setActiveSessionId] = createSignal<string | null>(
    null,
  );
  const [messages, setMessages] = createSignal<OrcaChatMessage[]>([]);
  const [trailingCardSlots, setTrailingCardSlots] = createSignal<
    OrcaMessageCardSlot[]
  >([]);
  const [sessionLimited, setSessionLimited] = createSignal(false);
  const [cards, setCards] = createSignal<OrcaNotistCardRecord[]>([]);
  const [liveCardIds, setLiveCardIds] = createSignal<ReadonlySet<string>>(
    new Set(),
  );
  const [loadingMessages, setLoadingMessages] = createSignal(false);
  const [refreshing, setRefreshing] = createSignal(false);
  const [activeTools, setActiveTools] = createSignal<OrcaToolActivity[]>([]);
  const [stageSummary, setStageSummary] = createSignal<string | null>(null);
  const [working, setWorking] = createSignal(false);
  const [sending, setSending] = createSignal(false);
  const [workingStartedAt, setWorkingStartedAt] = createSignal<number | null>(
    null,
  );
  const [workingSource, setWorkingSource] =
    createSignal<OrcaWorkingSource>("idle");
  const [turnState, setTurnState] = createSignal<string>("idle");
  const [error, setError] = createSignal<string | null>(null);
  const [chatUnavailable, setChatUnavailable] = createSignal(false);

  const [draft, setDraft] = createSignal("");
  const [chips, setChips] = createSignal<OrcaContextChip[]>([]);
  const [attachments, setAttachments] = createSignal<OrcaSavedAttachment[]>([]);
  const [followActiveFile, setFollowActiveFileSignal] = createSignal(true);
  const [sentContextVersion, setSentContextVersion] = createSignal(0);
  const [focusInputTick, setFocusInputTick] = createSignal(0);

  let unsubTurnUpdate: (() => void) | null = null;
  let unsubCardCreated: (() => void) | null = null;
  let initialized = false;
  let disposed = false;
  let syncEpoch = 0;
  let transportEpoch = 0;
  let viewActive = false;
  let pageVisible =
    typeof document === "undefined"
      ? true
      : document.visibilityState !== "hidden";
  let localWaitActive = false;
  let pollTimer: ReturnType<typeof setTimeout> | null = null;
  let workPollTimer: ReturnType<typeof setTimeout> | null = null;
  let workPollInflight: Promise<void> | null = null;
  let statusProbeInflight: Promise<void> | null = null;
  let allBotChatsInflight: Promise<OrcaAllBotChatItem[]> | null = null;
  let lastTurnFinishedAt = 0;
  let prevActiveChatRunningWorkerIds = new Set<string>();
  let inflightSync: Promise<void> | null = null;
  let inflightSyncKey: string | null = null;
  let lastFocusSyncAt = 0;
  let lastOfflineAutoProbeAt = 0;
  let mcpNoticeTimer: ReturnType<typeof setTimeout> | null = null;
  let lastConfirmedServerMessages: readonly OrcaChatMessage[] = [];
  let pendingOptimisticMessages: PendingOptimisticEntry[] = [];
  let optimisticSeq = 0;
  let sendInFlight = false;
  let lastEditorSnapshot: ActiveEditorSnapshot | null = null;
  let dismissedAutoSelectionSig: string | null = null;

  const wokenSessionIds = new Set<string>();
  const lastSentContextBySession = new Map<
    string,
    SentFileContextFingerprint
  >();

  const clearMcpNoticeTimer = () => {
    if (mcpNoticeTimer) {
      clearTimeout(mcpNoticeTimer);
      mcpNoticeTimer = null;
    }
  };

  const dismissMcpNotice = () => {
    clearMcpNoticeTimer();
    setMcpNotice(null);
  };

  const dismissError = () => {
    setError(null);
    setChatUnavailable(false);
  };

  const showMcpNotice = (message: string | null) => {
    clearMcpNoticeTimer();
    setMcpNotice(message);
    if (message && !disposed && mcpNoticeAutoDismissMs > 0) {
      mcpNoticeTimer = setTimeout(() => {
        mcpNoticeTimer = null;
        setMcpNotice(null);
      }, mcpNoticeAutoDismissMs);
    }
  };

  const clearPollTimer = () => {
    if (pollTimer) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
  };

  const clearWorkPollTimer = () => {
    if (workPollTimer) {
      clearTimeout(workPollTimer);
      workPollTimer = null;
    }
  };

  const setSessionWorkingFlag = (sessionId: string, isWorking: boolean) => {
    setWorkingSessionIds((prev) => {
      const has = prev.has(sessionId);
      if (has === isWorking) return prev;
      const next = new Set(prev);
      if (isWorking) next.add(sessionId);
      else next.delete(sessionId);
      return next;
    });
  };

  const getPinnedChatTitle = (pin: {
    botName: string;
    sessionId: string;
    title?: string;
  }): string => {
    const fromAll = allBotChats().find(
      (c) => c.botName === pin.botName && c.sessionId === pin.sessionId,
    );
    if (fromAll?.title) return fromAll.title;
    if (pin.botName === selectedBot()) {
      const fromCurrent = botChats().find((c) => c.id === pin.sessionId);
      if (fromCurrent?.title) return fromCurrent.title;
    }
    const fromLocal = sessions().find(
      (s) => s.botName === pin.botName && s.sessionId === pin.sessionId,
    );
    if (fromLocal?.title) return fromLocal.title;
    if (pin.title?.trim()) return pin.title.trim();
    return `Chat ${pin.sessionId.slice(0, 8)}`;
  };

  const isPinnedChatHome = (pin: {
    botName: string;
    sessionId: string;
    title?: string;
  }): boolean => {
    const fromAll = allBotChats().find(
      (c) => c.botName === pin.botName && c.sessionId === pin.sessionId,
    );
    if (fromAll) return fromAll.isHome;
    if (pin.botName === selectedBot()) {
      const fromCurrent = botChats().find((c) => c.id === pin.sessionId);
      if (fromCurrent) return fromCurrent.home;
    }
    return getPinnedChatTitle(pin).trim().toLowerCase() === "home";
  };

  const activeChatTitle = (): string | null => {
    const sid = activeSessionId();
    if (!sid) return null;
    const bot = selectedBot();
    const pin = pinnedChats().find(
      (p) => p.botName === bot && p.sessionId === sid,
    );
    if (pin) return getPinnedChatTitle(pin);
    const fromAll = allBotChats().find(
      (c) => c.botName === bot && c.sessionId === sid,
    );
    if (fromAll?.title) return fromAll.title;
    const fromCurrent = botChats().find((c) => c.id === sid);
    if (fromCurrent?.title) return fromCurrent.title;
    const fromLocal = sessions().find((s) => s.sessionId === sid);
    return fromLocal?.title ?? null;
  };

  const activeChatIsHome = (): boolean => {
    const sid = activeSessionId();
    if (!sid) return false;
    const bot = selectedBot();
    const pin = pinnedChats().find(
      (p) => p.botName === bot && p.sessionId === sid,
    );
    if (pin) return isPinnedChatHome(pin);
    const fromAll = allBotChats().find(
      (c) => c.botName === bot && c.sessionId === sid,
    );
    if (fromAll) return fromAll.isHome;
    const fromCurrent = botChats().find((c) => c.id === sid);
    if (fromCurrent) return fromCurrent.home;
    return (activeChatTitle() ?? "").trim().toLowerCase() === "home";
  };

  const getWorkersForPinnedChat = (pin: {
    botName: string;
    sessionId: string;
    title?: string;
  }): MatchedChatWorkers => {
    const items = botWorkByBot()[pin.botName] ?? [];
    if (items.length === 0) return { active: [], recent: [] };
    return matchWorkersForChat(items, {
      chatTitle: getPinnedChatTitle(pin),
      isHome: isPinnedChatHome(pin),
    });
  };

  const activeChatWorkers = (): MatchedChatWorkers => {
    const sid = activeSessionId();
    if (!sid) return { active: [], recent: [] };
    const bot = selectedBot();
    const items = botWorkByBot()[bot] ?? [];
    if (items.length === 0) return { active: [], recent: [] };
    return matchWorkersForChat(items, {
      chatTitle: activeChatTitle(),
      isHome: activeChatIsHome(),
    });
  };

  const isPinnedChatWorking = (pin: {
    botName: string;
    sessionId: string;
    title?: string;
  }): boolean => {
    if (
      pin.sessionId === activeSessionId() &&
      pin.botName === selectedBot() &&
      working()
    ) {
      return true;
    }
    if (workingSessionIds().has(pin.sessionId)) {
      return true;
    }
    return getWorkersForPinnedChat(pin).active.length > 0;
  };

  const hasAnyWorkingChat = (): boolean => {
    if (working()) return true;
    if (activeChatWorkers().active.length > 0) return true;
    return pinnedChats().some((pin) => isPinnedChatWorking(pin));
  };

  const setWorkingWithTimer = (nextWorking: boolean, forceReset = false) => {
    const prevWorking = working();
    setWorking(nextWorking);
    if (nextWorking) {
      if (!prevWorking || forceReset || workingStartedAt() === null) {
        setWorkingStartedAt(Date.now());
      }
    } else {
      setWorkingStartedAt(null);
      setStageSummary(null);
    }
  };

  const canBackgroundPoll = (): boolean =>
    !disposed &&
    viewActive &&
    pageVisible &&
    Boolean(status()?.running) &&
    Boolean(activeSessionId()) &&
    !chatUnavailable() &&
    !localWaitActive;

  const applyMessagesReconciled = (
    incoming: readonly OrcaChatMessage[],
    options?: { preserveOptimistic?: boolean },
  ) => {
    lastConfirmedServerMessages = incoming;
    let effective = incoming;
    if (pendingOptimisticMessages.length > 0) {
      const incomingKeys = incoming.map((m) => canonicalizeMessageForAnchor(m));
      const remaining: PendingOptimisticEntry[] = [];

      for (const entry of pendingOptimisticMessages) {
        const anchorIdx = findAnchorEndIndex(
          incoming,
          incomingKeys,
          entry.anchor,
        );
        let alreadyPresent = false;
        if (anchorIdx === null) {
          // Anchor rolled off the --limit sliding window; match any occurrence in incoming.
          alreadyPresent = incoming.some(
            (m, i) =>
              m.role === "user" && incomingKeys[i] === entry.canonicalKey,
          );
        } else {
          let matchesAfterAnchor = 0;
          for (let i = anchorIdx + 1; i < incoming.length; i++) {
            if (
              incoming[i]!.role === "user" &&
              incomingKeys[i] === entry.canonicalKey
            ) {
              matchesAfterAnchor += 1;
            }
          }
          alreadyPresent = matchesAfterAnchor > entry.priorSameAfterAnchor;
        }

        if (!alreadyPresent && options?.preserveOptimistic) {
          remaining.push(entry);
        }
      }

      pendingOptimisticMessages = remaining;
      if (remaining.length > 0) {
        effective = [...incoming, ...remaining.map((e) => e.message)];
      }
    }

    const prev = messages();
    const reconciled = reconcileChatMessages(prev, effective);
    if (reconciled !== prev) {
      setMessages(reconciled as OrcaChatMessage[]);
    }
  };

  const applyToolsReconciled = (incoming: readonly OrcaToolActivity[]) => {
    if (!areToolActivitiesEqual(activeTools(), incoming)) {
      setActiveTools([...incoming]);
    }
  };

  const upsertCard = (card: OrcaNotistCardRecord, markLive = false) => {
    setCards((prev) => {
      const exists = prev.some((c) => c.cardId === card.cardId);
      if (exists) {
        return prev.map((c) => (c.cardId === card.cardId ? card : c));
      }
      return [...prev, card];
    });
    if (markLive) {
      setLiveCardIds((prev) => {
        const next = new Set(prev);
        next.add(card.cardId);
        return next;
      });
    }
  };

  const loadPersistedCards = async (root = vaultRoot()) => {
    const api = getApi();
    if (!api?.listCards || disposed) return;
    try {
      const loaded = await api.listCards(root ?? undefined);
      if (disposed || vaultRoot() !== root) return;
      setCards((prev) => {
        const byId = new Map<string, OrcaNotistCardRecord>();
        for (const c of loaded) byId.set(c.cardId, c);
        for (const c of prev) {
          if (!byId.has(c.cardId)) byId.set(c.cardId, c);
        }
        return Array.from(byId.values()).sort(
          (a, b) => a.createdAt - b.createdAt,
        );
      });
    } catch {
      // Ignore transient card-load errors
    }
  };

  const applyTrailingSlotsReconciled = (
    incoming: readonly OrcaMessageCardSlot[] | undefined,
  ) => {
    const next = incoming ?? [];
    if (!areCardSlotsEqual(trailingCardSlots(), next)) {
      setTrailingCardSlots([...next]);
    }
  };

  const applyReadSnapshot = (
    res: OrcaReadSessionResult,
    fromLocalTurn: boolean,
  ) => {
    const nextWorking = isWorkingState(res.state);
    setSessionWorkingFlag(res.sessionId, nextWorking);
    applyMessagesReconciled(res.messages, {
      preserveOptimistic: nextWorking && (fromLocalTurn || localWaitActive),
    });
    applyTrailingSlotsReconciled(res.trailingCardSlots);
    setSessionLimited(Boolean(res.limited));
    applyToolsReconciled(nextWorking ? res.activeTools : []);
    setWorkingWithTimer(nextWorking);
    setStageSummary(nextWorking ? (res.stageSummary ?? null) : null);
    setTurnState(res.state);
    if (nextWorking) {
      if (workingSource() === "idle") {
        setWorkingSource(fromLocalTurn ? "local" : "background");
      }
    } else {
      setWorkingSource("idle");
    }
  };

  const scheduleNextPoll = () => {
    clearPollTimer();
    if (!canBackgroundPoll()) return;
    const delay = working() ? fastPollIntervalMs : idlePollIntervalMs;
    pollTimer = setTimeout(() => {
      pollTimer = null;
      void syncActiveSession({ silent: true });
    }, delay);
  };

  const canWorkPoll = (): boolean =>
    !disposed &&
    viewActive &&
    pageVisible &&
    Boolean(status()?.running) &&
    Boolean(getApi()?.listBotWork);

  const scheduleWorkPoll = () => {
    clearWorkPollTimer();
    if (!canWorkPoll()) return;
    const hasRunningWorkers =
      activeChatWorkers().active.length > 0 ||
      pinnedChats().some(
        (pin) => getWorkersForPinnedChat(pin).active.length > 0,
      );
    const recentlyFinishedTurn =
      lastTurnFinishedAt > 0 &&
      Date.now() - lastTurnFinishedAt < RECENT_TURN_FAST_WORK_WINDOW_MS;
    const delay =
      hasRunningWorkers || recentlyFinishedTurn
        ? workActivePollIntervalMs
        : workIdlePollIntervalMs;
    workPollTimer = setTimeout(() => {
      workPollTimer = null;
      void refreshBotWork();
    }, delay);
  };

  const refreshBotWork = async (explicitBots?: readonly string[]) => {
    const api = getApi();
    if (!api?.listBotWork || disposed || !status()?.running) return;
    if (workPollInflight && !explicitBots) return workPollInflight;

    const botSet = new Set<string>();
    if (explicitBots && explicitBots.length > 0) {
      for (const b of explicitBots) {
        if (b.trim()) botSet.add(b.trim());
      }
    } else {
      for (const pin of pinnedChats()) {
        if (pin.botName.trim()) botSet.add(pin.botName.trim());
      }
      if (selectedBot().trim()) botSet.add(selectedBot().trim());
    }
    const botsToFetch = Array.from(botSet);
    if (botsToFetch.length === 0) return;

    const run = (async () => {
      try {
        const results = await Promise.allSettled(
          botsToFetch.map(async (bot) => ({
            bot,
            items: await api.listBotWork!(bot),
          })),
        );
        if (disposed) return;

        const nextMap: Record<string, OrcaBotWorkItem[]> = {
          ...botWorkByBot(),
        };
        let changed = false;
        for (const outcome of results) {
          if (outcome.status === "fulfilled") {
            nextMap[outcome.value.bot] = outcome.value.items;
            changed = true;
          }
        }
        if (changed) {
          setBotWorkByBot(nextMap);
          const nowRunning = new Set(
            activeChatWorkers().active.map((w) => w.id),
          );
          let completedWorkerDetected = false;
          for (const prevId of prevActiveChatRunningWorkerIds) {
            if (!nowRunning.has(prevId)) {
              completedWorkerDetected = true;
              break;
            }
          }
          prevActiveChatRunningWorkerIds = nowRunning;
          if (completedWorkerDetected && activeSessionId()) {
            void syncActiveSession({ silent: true });
          }
        }
      } finally {
        if (!explicitBots) {
          workPollInflight = null;
        }
        scheduleWorkPoll();
      }
    })();

    if (!explicitBots) {
      workPollInflight = run;
    }
    return run;
  };

  const syncActiveSession = async (opts: { silent?: boolean } = {}) => {
    const silent = opts.silent ?? true;
    const api = getApi();
    const sid = activeSessionId();
    if (!api || !sid || disposed) return;

    const myEpoch = syncEpoch;
    const key = `${sid}:${myEpoch}`;
    if (inflightSync && inflightSyncKey === key) {
      return inflightSync;
    }

    clearPollTimer();
    if (!silent) {
      setRefreshing(true);
    }

    const run = (async () => {
      try {
        const res = await api.readSession(sid, DEFAULT_READ_LIMIT);
        if (disposed || myEpoch !== syncEpoch || activeSessionId() !== sid) {
          return;
        }
        applyReadSnapshot(res, false);
        if (!silent || error()) {
          setError(null);
        }
        setChatUnavailable(false);
      } catch (err) {
        if (disposed || myEpoch !== syncEpoch || activeSessionId() !== sid) {
          return;
        }
        const msg = err instanceof Error ? err.message : String(err);
        if (looksChatUnavailable(msg)) {
          setChatUnavailable(true);
          setError(msg);
          setWorkingWithTimer(false);
          setWorkingSource("idle");
        } else if (!silent) {
          setError(msg);
        }
      } finally {
        if (inflightSyncKey === key) {
          inflightSync = null;
          inflightSyncKey = null;
        }
        if (!silent) {
          setRefreshing(false);
        }
        scheduleNextPoll();
      }
    })();

    inflightSync = run;
    inflightSyncKey = key;
    return run;
  };

  const ensureSubscribed = () => {
    const api = getApi();
    if (!api) return;
    if (!unsubCardCreated && api.onCardCreated) {
      unsubCardCreated = api.onCardCreated((card) => {
        if (disposed) return;
        upsertCard(card, true);
      });
    }
    if (unsubTurnUpdate) return;
    unsubTurnUpdate = api.onTurnUpdate((event) => {
      if (disposed) return;

      // Track working state across ALL sessions (for pinned-chat & rail/tab pulse dots)
      if (event.phase === "working") {
        setSessionWorkingFlag(event.sessionId, true);
      } else if (event.phase === "done") {
        setSessionWorkingFlag(
          event.sessionId,
          isWorkingState(event.state ?? "idle"),
        );
      } else if (event.phase === "error" || event.phase === "timed_out") {
        setSessionWorkingFlag(event.sessionId, false);
      }

      if (event.sessionId !== activeSessionId()) return;
      if (event.messages) {
        if (!(
          event.phase === "working" &&
          event.messages.length === 0 &&
          messages().length > 0
        )) {
          applyMessagesReconciled(event.messages, {
            preserveOptimistic: event.phase === "working",
          });
        }
      }
      if (event.trailingCardSlots !== undefined || event.phase === "done") {
        applyTrailingSlotsReconciled(event.trailingCardSlots);
      }
      if (event.activeTools !== undefined) {
        applyToolsReconciled(event.activeTools);
      }
      if (event.phase === "working") {
        localWaitActive = true;
        clearPollTimer();
        setWorkingWithTimer(true);
        if (event.stageSummary !== undefined) {
          setStageSummary(event.stageSummary || null);
        }
        setWorkingSource("local");
        setTurnState(event.state ?? "working");
      } else if (event.phase === "done") {
        localWaitActive = false;
        lastTurnFinishedAt = Date.now();
        pendingOptimisticMessages = [];
        const nextState = event.state ?? "idle";
        const stillWorking = isWorkingState(nextState);
        setWorkingWithTimer(stillWorking);
        setStageSummary(stillWorking ? (event.stageSummary ?? null) : null);
        setWorkingSource(stillWorking ? "background" : "idle");
        setTurnState(nextState);
        if (!stillWorking) {
          applyToolsReconciled([]);
        }
        setError(null);
        scheduleNextPoll();
        void refreshBotWork();
      } else if (event.phase === "timed_out") {
        localWaitActive = false;
        pendingOptimisticMessages = [];
        setWorkingWithTimer(false);
        setWorkingSource("idle");
        setTurnState("timed_out");
        setError(
          "Still running in Orca (timed out waiting). Click Open in Orca or Refresh.",
        );
        scheduleNextPoll();
      } else if (event.phase === "error") {
        localWaitActive = false;
        pendingOptimisticMessages = [];
        setWorkingWithTimer(false);
        setWorkingSource("idle");
        setTurnState("error");
        setError(event.error ?? "Failed to complete turn");
        if (event.chatUnavailable) {
          setChatUnavailable(true);
        }
        scheduleNextPoll();
      }
    });
  };

  const refreshBotResolution = async (botName: string) => {
    const api = getApi();
    if (!api) return;
    try {
      const resolved = await api.resolveBot(botName);
      if (selectedBot() === botName) {
        setBotResolution(resolved);
      }
    } catch {
      if (selectedBot() === botName) {
        setBotResolution(null);
      }
    }
  };

  const loadSessionHistory = async (sessionId: string) => {
    const api = getApi();
    if (!api || disposed) return;
    const myEpoch = ++syncEpoch;
    localWaitActive = false;
    lastConfirmedServerMessages = [];
    pendingOptimisticMessages = [];
    clearPollTimer();
    setLoadingMessages(true);
    setRefreshing(true);
    setError(null);
    setChatUnavailable(false);
    try {
      const res = await api.readSession(sessionId, DEFAULT_READ_LIMIT);
      if (disposed || myEpoch !== syncEpoch || activeSessionId() !== sessionId)
        return;
      applyReadSnapshot(res, false);
    } catch (err) {
      if (disposed || myEpoch !== syncEpoch || activeSessionId() !== sessionId)
        return;
      const msg = err instanceof Error ? err.message : String(err);
      setError(msg);
      if (looksChatUnavailable(msg)) {
        setChatUnavailable(true);
      }
    } finally {
      if (myEpoch === syncEpoch) {
        setLoadingMessages(false);
        setRefreshing(false);
        scheduleNextPoll();
      }
    }
  };

  const refreshBotChats = async (
    botName = selectedBot(),
    root = vaultRoot(),
  ): Promise<OrcaBotChatSummary[]> => {
    const api = getApi();
    if (!api || !status()?.running) return botChats();
    setLoadingChats(true);
    try {
      const [remoteChats, localList] = await Promise.all([
        api.listBotChats
          ? api.listBotChats(botName).catch(() => [] as OrcaBotChatSummary[])
          : Promise.resolve([] as OrcaBotChatSummary[]),
        root
          ? api
              .listSessions(botName, root)
              .catch(() => [] as OrcaSessionRecord[])
          : Promise.resolve([] as OrcaSessionRecord[]),
      ]);
      if (selectedBot() !== botName || vaultRoot() !== root) {
        return botChats();
      }
      setSessions(localList);
      const merged = mergeChatsWithLocalSessions(remoteChats, localList);
      setBotChats(merged);
      return merged;
    } finally {
      setLoadingChats(false);
    }
  };

  const loadSessionsForCurrent = async (
    botName = selectedBot(),
    root = vaultRoot(),
  ) => {
    const api = getApi();
    if (!api) {
      clearPollTimer();
      setSessions([]);
      setBotChats([]);
      setActiveSessionId(null);
      setMessages([]);
      return;
    }
    setLoadingChats(true);
    try {
      const [localList, remoteChats, remembered] = await Promise.all([
        root
          ? api
              .listSessions(botName, root)
              .catch(() => [] as OrcaSessionRecord[])
          : Promise.resolve([] as OrcaSessionRecord[]),
        api.listBotChats
          ? api.listBotChats(botName).catch(() => [] as OrcaBotChatSummary[])
          : Promise.resolve([] as OrcaBotChatSummary[]),
        root && api.getLastSelectedSession
          ? api.getLastSelectedSession(botName, root).catch(() => null)
          : Promise.resolve(null),
      ]);

      if (selectedBot() !== botName || vaultRoot() !== root) return;

      setSessions(localList);
      setLastSelectedSessionId(remembered);
      const mergedChats = mergeChatsWithLocalSessions(remoteChats, localList);
      setBotChats(mergedChats);

      const currentActive = activeSessionId();
      if (
        currentActive &&
        mergedChats.some((chat) => chat.id === currentActive)
      ) {
        scheduleNextPoll();
        return;
      }

      let nextSessionId: string | null = null;
      if (remembered && mergedChats.some((chat) => chat.id === remembered)) {
        nextSessionId = remembered;
      } else if (
        localList.length > 0 &&
        mergedChats.some((chat) => chat.id === localList[0]!.sessionId)
      ) {
        nextSessionId = localList[0]!.sessionId;
      } else if (mergedChats.length > 0) {
        nextSessionId = mergedChats[0]!.id;
      }

      if (nextSessionId) {
        setActiveSessionId(nextSessionId);
        await loadSessionHistory(nextSessionId);
      } else {
        clearPollTimer();
        setActiveSessionId(null);
        setMessages([]);
        setActiveTools([]);
        setWorkingWithTimer(false);
        setWorkingSource("idle");
        setTurnState("idle");
        setChatUnavailable(false);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingChats(false);
    }
  };

  const refreshAllBotChats = async (): Promise<OrcaAllBotChatItem[]> => {
    const api = getApi();
    if (!api || !status()?.running || disposed) return allBotChats();
    if (allBotChatsInflight) return allBotChatsInflight;

    const myTransportEpoch = transportEpoch;
    setLoadingAllBotChats(true);

    const run = (async () => {
      let items: OrcaAllBotChatItem[] = [];
      if (api.listAllBotChats) {
        items = await api
          .listAllBotChats()
          .catch(() => [] as OrcaAllBotChatItem[]);
      } else if (api.listBotChats) {
        const bot = selectedBot();
        const chats = await api
          .listBotChats(bot)
          .catch(() => [] as OrcaBotChatSummary[]);
        items = chats
          .filter((c) => !c.closed)
          .map((c) => ({
            botName: bot,
            sessionId: c.id,
            title: c.title,
            updatedAt: c.lastActivityAt,
            isHome: c.home,
            isWorking: Boolean(c.working),
            ...(c.lastAsked !== undefined ? { lastAsked: c.lastAsked } : {}),
            ...(c.lastSaid !== undefined ? { lastSaid: c.lastSaid } : {}),
            closed: c.closed,
          }));
      }
      if (disposed || myTransportEpoch !== transportEpoch) {
        return allBotChats();
      }
      setAllBotChats(items);
      for (const item of items) {
        if (item.isWorking) {
          setSessionWorkingFlag(item.sessionId, true);
        }
      }
      return items;
    })();

    allBotChatsInflight = run;
    try {
      return await run;
    } finally {
      if (allBotChatsInflight === run) {
        allBotChatsInflight = null;
      }
      if (!disposed && myTransportEpoch === transportEpoch) {
        setLoadingAllBotChats(false);
      }
    }
  };

  const loadVaultPinnedChats = async (root = vaultRoot()) => {
    const api = getApi();
    if (!api) {
      clearPollTimer();
      clearWorkPollTimer();
      setPinnedChats([]);
      setSessions([]);
      setBotChats([]);
      setActiveSessionId(null);
      setMessages([]);
      return;
    }
    if (!api.listPinnedChats || !root) {
      await loadSessionsForCurrent(selectedBot(), root);
      return;
    }

    setLoadingChats(true);
    // Warm full multi-bot metadata in background without blocking pinned chats or active history
    void refreshAllBotChats().catch(() => [] as OrcaAllBotChatItem[]);
    try {
      const pinsState = await api.listPinnedChats(root);
      if (disposed || vaultRoot() !== root) return;

      setPinnedChats(pinsState.pinnedChats);

      const currentBot = selectedBot();
      const currentSid = activeSessionId();
      const currentStillPinned =
        currentSid &&
        pinsState.pinnedChats.some(
          (p) => p.botName === currentBot && p.sessionId === currentSid,
        );

      let target: OrcaActiveChatPointer | null = null;
      if (currentStillPinned) {
        target = { botName: currentBot, sessionId: currentSid };
      } else if (
        pinsState.activeChat &&
        pinsState.pinnedChats.some(
          (p) =>
            p.botName === pinsState.activeChat!.botName &&
            p.sessionId === pinsState.activeChat!.sessionId,
        )
      ) {
        target = pinsState.activeChat;
      } else if (pinsState.pinnedChats.length > 0) {
        const first = pinsState.pinnedChats[0]!;
        target = { botName: first.botName, sessionId: first.sessionId };
      }

      if (target) {
        const botChanged = selectedBot() !== target.botName;
        if (botChanged) {
          setSelectedBot(target.botName);
          setBotResolution(null);
        }
        const sessionChanged = activeSessionId() !== target.sessionId;
        if (sessionChanged) {
          setActiveSessionId(target.sessionId);
          setLastSelectedSessionId(target.sessionId);
          prevActiveChatRunningWorkerIds = new Set();
        }
        await Promise.all([
          botChanged || !botResolution()
            ? refreshBotResolution(target.botName)
            : Promise.resolve(),
          sessionChanged
            ? loadSessionHistory(target.sessionId)
            : (scheduleNextPoll(), Promise.resolve()),
          refreshBotWork(),
        ]);
      } else {
        clearPollTimer();
        setActiveSessionId(null);
        setLastSelectedSessionId(null);
        prevActiveChatRunningWorkerIds = new Set();
        setMessages([]);
        setTrailingCardSlots([]);
        setSessionLimited(false);
        setActiveTools([]);
        setWorkingWithTimer(false);
        setWorkingSource("idle");
        setTurnState("idle");
        setChatUnavailable(false);
        void refreshBotWork();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingChats(false);
    }
  };

  const refreshStatus = async (opts?: { silent?: boolean }) => {
    ensureSubscribed();
    const api = getApi();
    if (!api || disposed) return;
    if (statusProbeInflight) return statusProbeInflight;

    const silent = Boolean(opts?.silent && status() !== null);
    const myTransportEpoch = transportEpoch;
    if (!silent) {
      setCheckingStatus(true);
    }

    const run = (async () => {
      let next: OrcaStatusResult;
      try {
        next = await api.getStatus();
      } catch (err) {
        next = {
          state: "error",
          available: false,
          running: false,
          cliCommand: null,
          bots: [],
          defaultBot: "Life",
          error: err instanceof Error ? err.message : String(err),
        };
      }

      if (disposed || myTransportEpoch !== transportEpoch) return;

      setStatus(next);
      if (!silent) {
        setCheckingStatus(false);
      }

      if (next.running) {
        const currentBot = selectedBot();
        const botExists =
          next.bots.length === 0 ||
          next.bots.some((b) => b.name === currentBot);
        const targetBot = botExists ? currentBot : next.defaultBot;
        if (targetBot !== currentBot) {
          setSelectedBot(targetBot);
        }
        const root = vaultRoot();
        if (api.listPinnedChats && root) {
          await Promise.all([
            loadVaultPinnedChats(root),
            loadPersistedCards(root),
          ]);
        } else {
          await Promise.all([
            refreshBotResolution(targetBot),
            loadSessionsForCurrent(targetBot, root),
            loadPersistedCards(root),
            refreshBotWork(),
          ]);
        }
      } else {
        clearPollTimer();
        clearWorkPollTimer();
        setBotResolution(null);
      }
    })();

    statusProbeInflight = run;
    try {
      await run;
    } finally {
      if (statusProbeInflight === run) {
        statusProbeInflight = null;
      }
      if (!silent && !disposed && myTransportEpoch === transportEpoch) {
        setCheckingStatus(false);
      }
    }
  };

  const ensureInitialized = () => {
    ensureSubscribed();
    if (initialized) return;
    initialized = true;
    void refreshStatus();
  };

  const maybeAutoReprobeOffline = () => {
    if (disposed || !initialized || !viewActive || !pageVisible) return;
    const state = connectionState();
    if (state !== "not_running" && state !== "error") return;
    if (statusProbeInflight) return;
    const now = Date.now();
    if (
      offlineProbeThrottleMs > 0 &&
      now - lastOfflineAutoProbeAt < offlineProbeThrottleMs
    ) {
      return;
    }
    lastOfflineAutoProbeAt = now;
    void refreshStatus({ silent: true });
  };

  const notifyWindowFocus = () => {
    const now = Date.now();
    if (now - lastFocusSyncAt < focusSyncDebounceMs) return;
    lastFocusSyncAt = now;
    if (canBackgroundPoll()) {
      void syncActiveSession({ silent: true });
    } else {
      maybeAutoReprobeOffline();
    }
    if (canWorkPoll()) {
      void refreshBotWork();
    }
  };

  const setViewActive = (active: boolean) => {
    if (viewActive === active) return;
    viewActive = active;
    if (!active) {
      clearPollTimer();
      clearWorkPollTimer();
      return;
    }
    if (initialized && canBackgroundPoll()) {
      void syncActiveSession({ silent: true });
    } else if (initialized && !status()?.running) {
      maybeAutoReprobeOffline();
    } else {
      scheduleNextPoll();
    }
    if (initialized && canWorkPoll()) {
      void refreshBotWork();
    } else {
      scheduleWorkPoll();
    }
  };

  const setPageVisible = (visible: boolean) => {
    if (pageVisible === visible) return;
    pageVisible = visible;
    if (!visible) {
      clearPollTimer();
      clearWorkPollTimer();
      return;
    }
    notifyWindowFocus();
  };

  const setVaultRoot = (root: string | null) => {
    if (vaultRoot() === root) return;
    syncEpoch += 1;
    localWaitActive = false;
    lastConfirmedServerMessages = [];
    pendingOptimisticMessages = [];
    prevActiveChatRunningWorkerIds = new Set();
    clearPollTimer();
    clearWorkPollTimer();
    setVaultRootSignal(root);
    setPinnedChats([]);
    setActiveSessionId(null);
    setLastSelectedSessionId(null);
    setMessages([]);
    setTrailingCardSlots([]);
    setSessionLimited(false);
    setCards([]);
    setLiveCardIds(new Set<string>());
    setActiveTools([]);
    setWorkingWithTimer(false);
    setWorkingSource("idle");
    setTurnState("idle");
    setError(null);
    setChatUnavailable(false);
    setChips([]);
    setAttachments([]);
    lastEditorSnapshot = null;
    dismissedAutoSelectionSig = null;
    if (root) {
      void loadPersistedCards(root);
    }
    if (status()?.running) {
      const api = getApi();
      if (api?.listPinnedChats && root) {
        void loadVaultPinnedChats(root);
      } else {
        void loadSessionsForCurrent(selectedBot(), root);
      }
    } else if (!root) {
      setSessions([]);
      setBotChats([]);
    }
  };

  const selectPinnedChat = async (botName: string, sessionId: string) => {
    const cleanBot = botName.trim();
    const cleanSid = sessionId.trim();
    if (!cleanBot || !cleanSid) return;
    if (cleanBot === selectedBot() && cleanSid === activeSessionId()) return;

    const botChanged = cleanBot !== selectedBot();
    syncEpoch += 1;
    localWaitActive = false;
    lastConfirmedServerMessages = [];
    pendingOptimisticMessages = [];
    prevActiveChatRunningWorkerIds = new Set();
    clearPollTimer();

    if (botChanged) {
      setSelectedBot(cleanBot);
      setBotResolution(null);
    }
    setActiveSessionId(cleanSid);
    setLastSelectedSessionId(cleanSid);
    setMessages([]);
    setTrailingCardSlots([]);
    setSessionLimited(false);
    setActiveTools([]);
    setWorkingWithTimer(false);
    setWorkingSource("idle");
    setTurnState("idle");
    setError(null);
    setChatUnavailable(false);

    const api = getApi();
    const root = vaultRoot();
    if (api?.setActivePinnedChat && root) {
      void api
        .setActivePinnedChat(root, { botName: cleanBot, sessionId: cleanSid })
        .catch(() => undefined);
    } else if (api?.setLastSelectedSession && root) {
      void api
        .setLastSelectedSession(cleanBot, root, cleanSid)
        .catch(() => undefined);
    }

    await Promise.all([
      loadSessionHistory(cleanSid),
      botChanged ? refreshBotResolution(cleanBot) : Promise.resolve(),
      refreshBotWork(),
    ]);
  };

  const pinChat = async (input: OrcaAddPinnedChatInput) => {
    const api = getApi();
    const root = vaultRoot();
    const cleanBot = input.botName.trim() || selectedBot();
    const cleanSid = input.sessionId.trim();
    if (!cleanSid) return;

    const activate = input.activate !== false;
    if (api?.addPinnedChat && root) {
      try {
        const next = await api.addPinnedChat(root, {
          botName: cleanBot,
          sessionId: cleanSid,
          ...(input.title ? { title: input.title } : {}),
          activate,
        });
        setPinnedChats(next.pinnedChats);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
        return;
      }
    } else {
      setPinnedChats((prev) => {
        if (
          prev.some((p) => p.botName === cleanBot && p.sessionId === cleanSid)
        ) {
          return prev;
        }
        return [
          ...prev,
          {
            botName: cleanBot,
            sessionId: cleanSid,
            ...(input.title ? { title: input.title } : {}),
            addedAt: Date.now(),
          },
        ];
      });
    }

    if (activate) {
      await selectPinnedChat(cleanBot, cleanSid);
    } else {
      void refreshBotWork();
    }
  };

  const unpinChat = async (botName: string, sessionId: string) => {
    const api = getApi();
    const root = vaultRoot();
    const cleanBot = botName.trim();
    const cleanSid = sessionId.trim();
    if (!cleanBot || !cleanSid) return;

    const wasActive =
      selectedBot() === cleanBot && activeSessionId() === cleanSid;
    let nextActive: OrcaActiveChatPointer | null = null;

    if (api?.removePinnedChat && root) {
      try {
        const next = await api.removePinnedChat(root, cleanBot, cleanSid);
        setPinnedChats(next.pinnedChats);
        nextActive = next.activeChat;
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
        return;
      }
    } else {
      const prev = pinnedChats();
      const idx = prev.findIndex(
        (p) => p.botName === cleanBot && p.sessionId === cleanSid,
      );
      const nextList = prev.filter((_, i) => i !== idx);
      setPinnedChats(nextList);
      if (wasActive && nextList.length > 0) {
        const fallback =
          nextList[Math.min(Math.max(0, idx), nextList.length - 1)]!;
        nextActive = {
          botName: fallback.botName,
          sessionId: fallback.sessionId,
        };
      }
    }

    if (wasActive) {
      if (nextActive) {
        await selectPinnedChat(nextActive.botName, nextActive.sessionId);
      } else {
        syncEpoch += 1;
        localWaitActive = false;
        lastConfirmedServerMessages = [];
        pendingOptimisticMessages = [];
        prevActiveChatRunningWorkerIds = new Set();
        clearPollTimer();
        setActiveSessionId(null);
        setLastSelectedSessionId(null);
        setMessages([]);
        setTrailingCardSlots([]);
        setSessionLimited(false);
        setActiveTools([]);
        setWorkingWithTimer(false);
        setWorkingSource("idle");
        setTurnState("idle");
        setError(null);
        setChatUnavailable(false);
      }
    }
  };

  const createAndPinSession = async (
    botName?: string,
    title?: string,
  ): Promise<OrcaSessionRecord | null> => {
    const api = getApi();
    const root = vaultRoot();
    if (!api || !root) return null;
    const targetBot = botName?.trim() || selectedBot();
    const botChanged = targetBot !== selectedBot();
    syncEpoch += 1;
    localWaitActive = false;
    lastConfirmedServerMessages = [];
    pendingOptimisticMessages = [];
    prevActiveChatRunningWorkerIds = new Set();
    clearPollTimer();
    setError(null);
    setChatUnavailable(false);
    try {
      const record = await api.createSession(targetBot, root, title);
      wokenSessionIds.add(record.sessionId);
      if (botChanged) {
        setSelectedBot(record.botName);
        setBotResolution(null);
      }
      setSessions((prev) => [
        record,
        ...prev.filter((s) => s.sessionId !== record.sessionId),
      ]);
      setBotChats((prev) =>
        mergeChatsWithLocalSessions(prev, [record, ...sessions()]),
      );
      setAllBotChats((prev) => [
        {
          botName: record.botName,
          sessionId: record.sessionId,
          title: record.title,
          updatedAt: record.updatedAt,
          isHome: false,
          isWorking: false,
          closed: false,
        },
        ...prev.filter(
          (c) =>
            !(c.botName === record.botName && c.sessionId === record.sessionId),
        ),
      ]);

      if (api.listPinnedChats) {
        try {
          const refreshed = await api.listPinnedChats(root);
          const hasPin = refreshed.pinnedChats.some(
            (p) =>
              p.botName === record.botName && p.sessionId === record.sessionId,
          );
          if (hasPin) {
            setPinnedChats(refreshed.pinnedChats);
          } else if (api.addPinnedChat) {
            const added = await api.addPinnedChat(root, {
              botName: record.botName,
              sessionId: record.sessionId,
              title: record.title,
              activate: true,
            });
            setPinnedChats(added.pinnedChats);
          }
        } catch {
          setPinnedChats((prev) =>
            prev.some(
              (p) =>
                p.botName === record.botName &&
                p.sessionId === record.sessionId,
            )
              ? prev
              : [
                  ...prev,
                  {
                    botName: record.botName,
                    sessionId: record.sessionId,
                    title: record.title,
                    addedAt: record.createdAt,
                  },
                ],
          );
        }
      } else {
        setPinnedChats((prev) =>
          prev.some(
            (p) =>
              p.botName === record.botName && p.sessionId === record.sessionId,
          )
            ? prev
            : [
                ...prev,
                {
                  botName: record.botName,
                  sessionId: record.sessionId,
                  title: record.title,
                  addedAt: record.createdAt,
                },
              ],
        );
      }

      setActiveSessionId(record.sessionId);
      setLastSelectedSessionId(record.sessionId);
      setMessages([]);
      setTrailingCardSlots([]);
      setSessionLimited(false);
      setActiveTools([]);
      setWorkingWithTimer(false);
      setWorkingSource("idle");
      setTurnState("idle");
      scheduleNextPoll();
      if (botChanged) {
        void refreshBotResolution(record.botName);
      }
      void refreshBotWork();
      return record;
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      return null;
    }
  };

  const selectBot = async (botName: string) => {
    if (!botName || botName === selectedBot()) return;
    syncEpoch += 1;
    localWaitActive = false;
    lastConfirmedServerMessages = [];
    pendingOptimisticMessages = [];
    clearPollTimer();
    setSelectedBot(botName);
    setBotResolution(null);
    setActiveSessionId(null);
    setLastSelectedSessionId(null);
    setMessages([]);
    setActiveTools([]);
    setWorkingWithTimer(false);
    setWorkingSource("idle");
    setError(null);
    setChatUnavailable(false);
    if (status()?.running) {
      await Promise.all([
        refreshBotResolution(botName),
        loadSessionsForCurrent(botName, vaultRoot()),
      ]);
    }
  };

  const selectSession = async (sessionId: string) => {
    if (!sessionId || sessionId === activeSessionId()) return;
    syncEpoch += 1;
    localWaitActive = false;
    lastConfirmedServerMessages = [];
    pendingOptimisticMessages = [];
    clearPollTimer();
    setActiveSessionId(sessionId);
    setLastSelectedSessionId(sessionId);
    setMessages([]);
    setTrailingCardSlots([]);
    setSessionLimited(false);
    setActiveTools([]);
    setWorkingWithTimer(false);
    setWorkingSource("idle");
    setError(null);
    setChatUnavailable(false);

    const api = getApi();
    const root = vaultRoot();
    if (api?.setLastSelectedSession && root) {
      void api
        .setLastSelectedSession(selectedBot(), root, sessionId)
        .catch(() => undefined);
    }
    await loadSessionHistory(sessionId);
  };

  const createNewSession = async (
    title?: string,
  ): Promise<OrcaSessionRecord | null> =>
    createAndPinSession(selectedBot(), title);

  const isSameContextChip = (
    a: OrcaContextChip,
    b: OrcaContextChip,
  ): boolean => {
    if (a === b) return true;
    if (a.kind !== b.kind || a.id !== b.id || a.label !== b.label) return false;
    if (Boolean(a.pinned) !== Boolean(b.pinned)) return false;
    if (a.kind === "diagnostics" && b.kind === "diagnostics") {
      return (
        a.errors === b.errors &&
        a.warnings === b.warnings &&
        a.nearestSummary === b.nearestSummary
      );
    }
    if (a.kind === "file" && b.kind === "file") {
      return (
        a.relPath === b.relPath &&
        (a.virtualUri ?? null) === (b.virtualUri ?? null) &&
        a.language === b.language &&
        a.dirty === b.dirty &&
        a.cursorLine === b.cursorLine &&
        a.cursorColumn === b.cursorColumn &&
        Boolean(a.autoSynced) === Boolean(b.autoSynced)
      );
    }
    if (a.kind === "selection" && b.kind === "selection") {
      return (
        a.relPath === b.relPath &&
        (a.virtualUri ?? null) === (b.virtualUri ?? null) &&
        a.language === b.language &&
        a.dirty === b.dirty &&
        a.startLine === b.startLine &&
        a.endLine === b.endLine &&
        a.cursorLine === b.cursorLine &&
        a.cursorColumn === b.cursorColumn &&
        a.text === b.text &&
        a.charCount === b.charCount &&
        Boolean(a.autoSynced) === Boolean(b.autoSynced) &&
        a.selectionSignature === b.selectionSignature
      );
    }
    return false;
  };

  const areContextChipsEqual = (
    a: readonly OrcaContextChip[],
    b: readonly OrcaContextChip[],
  ): boolean => {
    if (a === b) return true;
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!isSameContextChip(a[i]!, b[i]!)) return false;
    }
    return true;
  };

  const syncFromActiveEditor = (snapshot: ActiveEditorSnapshot | null) => {
    lastEditorSnapshot = snapshot;
    const selSig = computeSelectionSignature(snapshot);
    if (!selSig) {
      dismissedAutoSelectionSig = null;
    } else if (
      dismissedAutoSelectionSig &&
      dismissedAutoSelectionSig !== selSig
    ) {
      dismissedAutoSelectionSig = null;
    }

    const snapshotTarget = snapshot
      ? snapshot.virtualUri || snapshot.relPath
      : null;

    setChips((prev) => {
      const kept = prev
        .filter((chip) => !(chip.kind !== "diagnostics" && chip.autoSynced))
        .map((chip) => {
          if (chip.kind === "diagnostics" || !snapshot || !snapshotTarget) {
            return chip;
          }
          const chipTarget = chip.virtualUri || chip.relPath;
          if (chipTarget !== snapshotTarget) return chip;
          return withChipDirtyState(chip, snapshot.dirty);
        });
      const hasPinnedOrExplicitSelection = kept.some(
        (c) => c.kind === "selection",
      );
      const hasPinnedOrExplicitFile = kept.some((c) => c.kind === "file");

      let nextChips: OrcaContextChip[] = kept;

      if (selSig && selSig !== dismissedAutoSelectionSig) {
        if (!hasPinnedOrExplicitSelection) {
          const autoSel = createAutoSelectionChipFromEditor(snapshot);
          if (autoSel) {
            nextChips = [...kept, autoSel];
          }
        }
      } else if (
        followActiveFile() &&
        snapshot?.relPath &&
        !hasPinnedOrExplicitSelection &&
        !hasPinnedOrExplicitFile
      ) {
        const autoFile = createAutoFileChipFromEditor(snapshot);
        if (autoFile) {
          nextChips = [...kept, autoFile];
        }
      }

      return areContextChipsEqual(prev, nextChips) ? prev : nextChips;
    });
  };

  const syncDirtyPaths = (dirtyPaths: ReadonlySet<string>) => {
    if (lastEditorSnapshot && lastEditorSnapshot.relPath) {
      const nextDirty =
        !lastEditorSnapshot.virtualUri &&
        dirtyPaths.has(lastEditorSnapshot.relPath);
      if (lastEditorSnapshot.dirty !== nextDirty) {
        lastEditorSnapshot = {
          ...lastEditorSnapshot,
          dirty: nextDirty,
        };
      }
    }

    setChips((prev) => {
      let changed = false;
      const next = prev.map((chip) => {
        if (chip.kind === "diagnostics") return chip;
        const nextDirty = !chip.virtualUri && dirtyPaths.has(chip.relPath);
        const updated = withChipDirtyState(chip, nextDirty);
        if (updated !== chip) {
          changed = true;
        }
        return updated;
      });
      return changed ? next : prev;
    });
  };

  const setFollowActiveFile = (enabled: boolean) => {
    setFollowActiveFileSignal(enabled);
    syncFromActiveEditor(lastEditorSnapshot);
  };

  const toggleFollowActiveFile = () => {
    setFollowActiveFile(!followActiveFile());
  };

  const isAutoFileChipDeduped = (activeScope = ""): boolean => {
    // Depend on sentContextVersion so Solid memos re-evaluate after send
    sentContextVersion();
    const sid = activeSessionId();
    const root = vaultRoot();
    if (!sid || !root) return false;
    const currentChips = chips();
    if (
      currentChips.some(
        (c) => c.kind === "selection" || c.kind === "diagnostics",
      )
    ) {
      return false;
    }
    const autoFile = currentChips.find(
      (c): c is FileContextChip =>
        c.kind === "file" && Boolean(c.autoSynced) && !c.pinned,
    );
    if (!autoFile) return false;
    const lastSent = lastSentContextBySession.get(sid);
    return isSameFileContextFingerprint(lastSent, {
      vaultRoot: root,
      activeScope,
      targetPath: autoFile.virtualUri || autoFile.relPath,
      dirty: autoFile.dirty,
    });
  };

  const addImageAttachment = async (
    input: OrcaSaveAttachmentInput,
  ): Promise<OrcaSavedAttachment | null> => {
    const api = getApi();
    if (!api?.saveAttachment) {
      setError("Image attachments are unavailable in this session.");
      return null;
    }
    setError(null);
    try {
      const saved = await api.saveAttachment(input);
      setAttachments((prev) => [...prev, saved]);
      return saved;
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      return null;
    }
  };

  const pickImageAttachments = async (): Promise<OrcaSavedAttachment[]> => {
    const api = getApi();
    if (!api?.pickImageAttachments) {
      setError("Image picker is unavailable in this session.");
      return [];
    }
    setError(null);
    try {
      const picked = await api.pickImageAttachments();
      if (picked.length > 0) {
        setAttachments((prev) => [...prev, ...picked]);
      }
      return picked;
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      return [];
    }
  };

  const removeAttachment = (attachmentId: string) => {
    setAttachments((prev) => prev.filter((a) => a.id !== attachmentId));
  };

  const clearAttachments = () => {
    setAttachments([]);
  };

  const sendMessage = async (sendOpts?: {
    now?: boolean;
    activeScope?: string;
  }): Promise<boolean> => {
    if (sendInFlight) return false;
    const api = getApi();
    const text = draft().trim();
    const currentAttachments = attachments();
    if (!api || (!text && currentAttachments.length === 0)) return false;

    sendInFlight = true;
    setSending(true);
    let optimisticMsg: OrcaChatMessage | null = null;

    try {
      const root = vaultRoot();
      let sessionId = activeSessionId();
      if (!sessionId) {
        if (!root) {
          setError("Open a vault or select an existing conversation first.");
          return false;
        }
        const created = await createNewSession();
        if (!created) return false;
        sessionId = created.sessionId;
      }

      ensureSubscribed();
      setError(null);
      setChatUnavailable(false);

      const currentChips = chips();
      const activeScope = sendOpts?.activeScope ?? "";
      const pushOutcome = resolvePushContextForSend({
        vaultRoot: root,
        activeScope,
        chips: currentChips,
        lastSentFileContext: lastSentContextBySession.get(sessionId) ?? null,
      });

      const imagesBlock = buildAttachedImagesBlock(currentAttachments);
      const outgoingText = composeOutgoingMessage(
        text,
        pushOutcome.header,
        imagesBlock,
      );

      if (pushOutcome.nextFingerprint) {
        lastSentContextBySession.set(sessionId, pushOutcome.nextFingerprint);
        setSentContextVersion((n) => n + 1);
      }

      // Consume one-shot selection/diagnostics chips and image attachments immediately
      const consumedAutoSel = currentChips.find(
        (c): c is SelectionContextChip =>
          c.kind === "selection" && Boolean(c.autoSynced) && !c.pinned,
      );
      if (consumedAutoSel?.selectionSignature) {
        dismissedAutoSelectionSig = consumedAutoSel.selectionSignature;
      } else if (lastEditorSnapshot) {
        const currentSig = computeSelectionSignature(lastEditorSnapshot);
        const consumedExplicitSel = currentChips.some(
          (c) => c.kind === "selection" && !c.pinned,
        );
        if (consumedExplicitSel && currentSig) {
          dismissedAutoSelectionSig = currentSig;
        }
      }

      setChips((prev) => consumeOneShotChipsAfterSend(prev));
      setAttachments([]);
      if (followActiveFile() && lastEditorSnapshot) {
        syncFromActiveEditor(lastEditorSnapshot);
      }

      syncEpoch += 1;
      localWaitActive = true;
      clearPollTimer();

      const canonicalKey = canonicalizeUserMessageForMatch(outgoingText);
      const baseServer = lastConfirmedServerMessages;
      const baseKeys = baseServer.map((m) => canonicalizeMessageForAnchor(m));
      let anchorEndIdx = -1;
      for (let i = baseServer.length - 1; i >= 0; i--) {
        if (!(baseServer[i]!.role === "user" && baseKeys[i] === canonicalKey)) {
          anchorEndIdx = i;
          break;
        }
      }
      const anchor: OptimisticAnchor | null =
        anchorEndIdx >= 0
          ? {
              tail: baseServer
                .slice(Math.max(0, anchorEndIdx - 1), anchorEndIdx + 1)
                .map((m, idx) => ({
                  role: m.role,
                  canonicalKey: baseKeys[Math.max(0, anchorEndIdx - 1) + idx]!,
                })),
            }
          : null;
      let serverSameAfterAnchor = 0;
      for (let i = anchorEndIdx + 1; i < baseServer.length; i++) {
        if (baseServer[i]!.role === "user" && baseKeys[i] === canonicalKey) {
          serverSameAfterAnchor += 1;
        }
      }
      const pendingSameAfterAnchor = pendingOptimisticMessages.filter(
        (p) => p.canonicalKey === canonicalKey,
      ).length;

      optimisticMsg = {
        id: `local-${Date.now()}-${++optimisticSeq}`,
        role: "user",
        text: outgoingText,
        timestamp: Date.now(),
      };
      pendingOptimisticMessages = [
        ...pendingOptimisticMessages,
        {
          message: optimisticMsg,
          canonicalKey,
          anchor,
          priorSameAfterAnchor: serverSameAfterAnchor + pendingSameAfterAnchor,
        },
      ];
      setMessages((prev) => [...prev, optimisticMsg!]);
      setDraft("");
      setWorkingWithTimer(true, true);
      setWorkingSource("local");
      setTurnState("working");

      const needsWake = !wokenSessionIds.has(sessionId);

      await api.sendMessage(sessionId, outgoingText, {
        now: sendOpts?.now,
        botName: selectedBot(),
        ...(needsWake ? { ensureOpen: true } : {}),
      });
      wokenSessionIds.add(sessionId);
      setBotChats((prev) => {
        const now = Date.now();
        const updated = prev.map((c) =>
          c.id === sessionId
            ? { ...c, lastActivityAt: now, lastAsked: text || "[Image]" }
            : c,
        );
        updated.sort((a, b) => b.lastActivityAt - a.lastActivityAt);
        return updated;
      });
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (optimisticMsg) {
        const failedId = optimisticMsg.id;
        pendingOptimisticMessages = pendingOptimisticMessages.filter(
          (entry) => entry.message.id !== failedId,
        );
        setMessages((prev) => prev.filter((m) => m.id !== failedId));
      }
      localWaitActive = pendingOptimisticMessages.length > 0;
      if (!localWaitActive) {
        setWorkingWithTimer(false);
        setWorkingSource("idle");
        setTurnState("error");
      }
      setError(msg);
      if (looksChatUnavailable(msg)) {
        setChatUnavailable(true);
      }
      scheduleNextPoll();
      return false;
    } finally {
      sendInFlight = false;
      setSending(false);
    }
  };

  const openInOrca = async () => {
    const api = getApi();
    const sid = activeSessionId();
    if (!api || !sid) return;
    try {
      await api.openInOrca(selectedBot(), sid);
      wokenSessionIds.add(sid);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const registerMcpBridge = async () => {
    const api = getApi();
    if (!api || mcpBusy()) return;
    setMcpBusy(true);
    dismissMcpNotice();
    setError(null);
    try {
      const res = await api.registerMcpBridge(selectedBot());
      showMcpNotice(res.message ?? "Connected Celestite MCP bridge");
      await refreshBotResolution(selectedBot());
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setMcpBusy(false);
    }
  };

  const unregisterMcpBridge = async () => {
    const api = getApi();
    if (!api || mcpBusy()) return;
    setMcpBusy(true);
    dismissMcpNotice();
    setError(null);
    try {
      const res = await api.unregisterMcpBridge(selectedBot());
      showMcpNotice(res.message ?? "Removed Celestite MCP bridge");
      await refreshBotResolution(selectedBot());
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setMcpBusy(false);
    }
  };

  const attachFromEditor = (
    snapshot: ActiveEditorSnapshot | null,
    diagnostics?: DiagnosticsSnapshotForChip | null,
  ) => {
    lastEditorSnapshot = snapshot;
    dismissedAutoSelectionSig = null;
    const incoming = createChipsFromEditor(snapshot, diagnostics);
    setChips((prev) => {
      const pinned = prev.filter((c) => c.pinned);
      const pinnedIds = new Set(pinned.map((c) => c.id));
      const fresh = incoming.filter((c) => !pinnedIds.has(c.id));
      return [...pinned, ...fresh];
    });
    setFocusInputTick((n) => n + 1);
  };

  const togglePinChip = (chipId: string) => {
    setChips((prev) =>
      prev.map((chip) => {
        if (chip.id !== chipId) return chip;
        const nextPinned = !chip.pinned;
        if (chip.kind === "selection" || chip.kind === "file") {
          return {
            ...chip,
            pinned: nextPinned,
            autoSynced: nextPinned ? false : chip.autoSynced,
          };
        }
        return { ...chip, pinned: nextPinned };
      }),
    );
  };

  const removeChip = (chipId: string) => {
    const target = chips().find((c) => c.id === chipId);
    if (target) {
      if (target.kind === "selection" && target.autoSynced) {
        dismissedAutoSelectionSig = target.selectionSignature ?? null;
      } else if (target.kind === "file" && target.autoSynced) {
        setFollowActiveFileSignal(false);
      }
    }
    setChips((prev) => prev.filter((c) => c.id !== chipId));
  };

  const clearChips = () => {
    setChips([]);
  };

  const requestFocusInput = () => {
    setFocusInputTick((n) => n + 1);
  };

  const refreshActiveSession = async () => {
    const sid = activeSessionId();
    if (!sid) {
      await refreshStatus();
      return;
    }
    await Promise.all([
      syncActiveSession({ silent: false }),
      refreshAllBotChats().catch(() => []),
      refreshBotChats().catch(() => []),
      refreshBotWork().catch(() => undefined),
      loadPersistedCards(vaultRoot()),
    ]);
  };

  const currentTurnIndex = () =>
    messages().reduce((count, m) => (m.role === "user" ? count + 1 : count), 0);

  const rebindTransport = () => {
    clearPollTimer();
    clearWorkPollTimer();
    clearMcpNoticeTimer();
    unsubTurnUpdate?.();
    unsubTurnUpdate = null;
    unsubCardCreated?.();
    unsubCardCreated = null;
    initialized = false;
    syncEpoch += 1;
    transportEpoch += 1;
    statusProbeInflight = null;
    allBotChatsInflight = null;
    lastOfflineAutoProbeAt = 0;
    localWaitActive = false;
    lastConfirmedServerMessages = [];
    pendingOptimisticMessages = [];
    prevActiveChatRunningWorkerIds = new Set();
    lastTurnFinishedAt = 0;
    sendInFlight = false;
    setSending(false);
    setCheckingStatus(false);
    setLoadingAllBotChats(false);
    wokenSessionIds.clear();
    lastSentContextBySession.clear();
    setStatus(null);
    setBotResolution(null);
    setSessions([]);
    setBotChats([]);
    setPinnedChats([]);
    setAllBotChats([]);
    setBotWorkByBot({});
    setWorkingSessionIds(new Set<string>());
    setLastSelectedSessionId(null);
    setActiveSessionId(null);
    setMessages([]);
    setTrailingCardSlots([]);
    setSessionLimited(false);
    setCards([]);
    setLiveCardIds(new Set<string>());
    setActiveTools([]);
    setStageSummary(null);
    setWorking(false);
    setWorkingStartedAt(null);
    setWorkingSource("idle");
    setTurnState("idle");
    setError(null);
    setChatUnavailable(false);
    setVaultRootSignal(null);
  };

  const dispose = () => {
    disposed = true;
    clearPollTimer();
    clearWorkPollTimer();
    clearMcpNoticeTimer();
    unsubTurnUpdate?.();
    unsubTurnUpdate = null;
    unsubCardCreated?.();
    unsubCardCreated = null;
  };

  return {
    status,
    checkingStatus,
    connectionState,
    selectedBot,
    botResolution,
    mcpBusy,
    mcpNotice,
    dismissMcpNotice,
    vaultRoot,
    sessions,
    botChats,
    pinnedChats,
    allBotChats,
    loadingAllBotChats,
    botWorkByBot,
    workingSessionIds,
    loadingChats,
    lastSelectedSessionId,
    activeSessionId,
    activeChatTitle,
    activeChatIsHome,
    activeChatWorkers,
    getPinnedChatTitle,
    isPinnedChatHome,
    isPinnedChatWorking,
    hasAnyWorkingChat,
    messages,
    trailingCardSlots,
    sessionLimited,
    cards,
    liveCardIds,
    currentTurnIndex,
    loadingMessages,
    refreshing,
    activeTools,
    stageSummary,
    working,
    sending,
    workingStartedAt,
    workingSource,
    turnState,
    error,
    dismissError,
    chatUnavailable,
    draft,
    setDraft,
    chips,
    attachments,
    followActiveFile,
    setFollowActiveFile,
    toggleFollowActiveFile,
    isAutoFileChipDeduped,
    focusInputTick,
    ensureInitialized,
    refreshStatus,
    refreshBotChats,
    refreshAllBotChats,
    refreshBotWork,
    setViewActive,
    setPageVisible,
    notifyWindowFocus,
    setVaultRoot,
    selectBot,
    selectSession,
    selectPinnedChat,
    pinChat,
    unpinChat,
    createNewSession,
    createAndPinSession,
    sendMessage,
    openInOrca,
    registerMcpBridge,
    unregisterMcpBridge,
    attachFromEditor,
    syncFromActiveEditor,
    syncDirtyPaths,
    togglePinChip,
    removeChip,
    clearChips,
    addImageAttachment,
    pickImageAttachments,
    removeAttachment,
    clearAttachments,
    requestFocusInput,
    refreshActiveSession,
    syncActiveSession,
    rebindTransport,
    dispose,
  };
}

export type OrcaController = ReturnType<typeof createOrcaController>;

let singletonController: OrcaController | null = null;

export function getOrcaController(): OrcaController {
  if (!singletonController) {
    singletonController = createOrcaController();
  }
  return singletonController;
}
