import { createSignal } from "solid-js";
import type {
  ActiveEditorSnapshot,
  OrcaBotChatSummary,
  OrcaBotResolution,
  OrcaChatMessage,
  OrcaMcpRegistrationResult,
  OrcaMessageCardSlot,
  OrcaNotistCardRecord,
  OrcaReadSessionResult,
  OrcaSaveAttachmentInput,
  OrcaSavedAttachment,
  OrcaSendOptions,
  OrcaSendResult,
  OrcaSessionRecord,
  OrcaStatusResult,
  OrcaToolActivity,
  OrcaTurnUpdateEvent,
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
  type DiagnosticsSnapshotForChip,
  type FileContextChip,
  type OrcaContextChip,
  type SelectionContextChip,
  type SentFileContextFingerprint,
} from "./contextBuilder";

export interface OrcaBridgeApi {
  getStatus: () => Promise<OrcaStatusResult>;
  openApp: () => Promise<{ ok: boolean; error?: string }>;
  resolveBot: (botName: string) => Promise<OrcaBotResolution>;
  listSessions: (
    botName: string,
    vaultRoot: string,
  ) => Promise<OrcaSessionRecord[]>;
  listBotChats?: (botName: string) => Promise<OrcaBotChatSummary[]>;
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
  mcpNoticeAutoDismissMs?: number;
  focusSyncDebounceMs?: number;
}

export type OrcaWorkingSource = "idle" | "local" | "background";

const DEFAULT_READ_LIMIT = 100;
const DEFAULT_FAST_POLL_MS = 700;
const DEFAULT_IDLE_POLL_MS = 4_500;
const DEFAULT_MCP_NOTICE_MS = 4_000;
const DEFAULT_FOCUS_SYNC_DEBOUNCE_MS = 300;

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
  const mcpNoticeAutoDismissMs =
    options.mcpNoticeAutoDismissMs ?? DEFAULT_MCP_NOTICE_MS;
  const focusSyncDebounceMs =
    options.focusSyncDebounceMs ?? DEFAULT_FOCUS_SYNC_DEBOUNCE_MS;

  const [status, setStatus] = createSignal<OrcaStatusResult | null>(null);
  const [checkingStatus, setCheckingStatus] = createSignal(false);
  const [selectedBot, setSelectedBot] = createSignal("Life");
  const [botResolution, setBotResolution] =
    createSignal<OrcaBotResolution | null>(null);
  const [mcpBusy, setMcpBusy] = createSignal(false);
  const [mcpNotice, setMcpNotice] = createSignal<string | null>(null);

  const [vaultRoot, setVaultRootSignal] = createSignal<string | null>(null);
  const [sessions, setSessions] = createSignal<OrcaSessionRecord[]>([]);
  const [botChats, setBotChats] = createSignal<OrcaBotChatSummary[]>([]);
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
  let viewActive = false;
  let pageVisible =
    typeof document === "undefined"
      ? true
      : document.visibilityState !== "hidden";
  let localWaitActive = false;
  let pollTimer: ReturnType<typeof setTimeout> | null = null;
  let inflightSync: Promise<void> | null = null;
  let inflightSyncKey: string | null = null;
  let lastFocusSyncAt = 0;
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
      if (disposed || event.sessionId !== activeSessionId()) return;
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

  const refreshStatus = async () => {
    ensureSubscribed();
    const api = getApi();
    if (!api) return;
    setCheckingStatus(true);
    try {
      const next = await api.getStatus();
      setStatus(next);
      if (next.running) {
        const currentBot = selectedBot();
        const botExists =
          next.bots.length === 0 ||
          next.bots.some((b) => b.name === currentBot);
        const targetBot = botExists ? currentBot : next.defaultBot;
        if (targetBot !== currentBot) {
          setSelectedBot(targetBot);
        }
        await Promise.all([
          refreshBotResolution(targetBot),
          loadSessionsForCurrent(targetBot, vaultRoot()),
          loadPersistedCards(vaultRoot()),
        ]);
      } else {
        clearPollTimer();
        setBotResolution(null);
      }
    } catch (err) {
      clearPollTimer();
      setStatus({
        available: false,
        running: false,
        cliCommand: null,
        bots: [],
        defaultBot: "Life",
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setCheckingStatus(false);
    }
  };

  const ensureInitialized = () => {
    ensureSubscribed();
    if (initialized) return;
    initialized = true;
    void refreshStatus();
  };

  const notifyWindowFocus = () => {
    if (!canBackgroundPoll()) return;
    const now = Date.now();
    if (now - lastFocusSyncAt < focusSyncDebounceMs) return;
    lastFocusSyncAt = now;
    void syncActiveSession({ silent: true });
  };

  const setViewActive = (active: boolean) => {
    if (viewActive === active) return;
    viewActive = active;
    if (!active) {
      clearPollTimer();
      return;
    }
    if (initialized && canBackgroundPoll()) {
      void syncActiveSession({ silent: true });
    } else {
      scheduleNextPoll();
    }
  };

  const setPageVisible = (visible: boolean) => {
    if (pageVisible === visible) return;
    pageVisible = visible;
    if (!visible) {
      clearPollTimer();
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
    clearPollTimer();
    setVaultRootSignal(root);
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
      void loadSessionsForCurrent(selectedBot(), root);
    } else if (!root) {
      setSessions([]);
      setBotChats([]);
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
  ): Promise<OrcaSessionRecord | null> => {
    const api = getApi();
    const root = vaultRoot();
    if (!api || !root) return null;
    syncEpoch += 1;
    localWaitActive = false;
    lastConfirmedServerMessages = [];
    pendingOptimisticMessages = [];
    clearPollTimer();
    setError(null);
    setChatUnavailable(false);
    try {
      const record = await api.createSession(selectedBot(), root, title);
      wokenSessionIds.add(record.sessionId);
      setSessions((prev) => [
        record,
        ...prev.filter((s) => s.sessionId !== record.sessionId),
      ]);
      setBotChats((prev) =>
        mergeChatsWithLocalSessions(prev, [record, ...sessions()]),
      );
      setActiveSessionId(record.sessionId);
      setLastSelectedSessionId(record.sessionId);
      setMessages([]);
      setActiveTools([]);
      setWorkingWithTimer(false);
      setWorkingSource("idle");
      setTurnState("idle");
      scheduleNextPoll();
      return record;
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      return null;
    }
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

    setChips((prev) => {
      const kept = prev.filter(
        (chip) => !(chip.kind !== "diagnostics" && chip.autoSynced),
      );
      const hasPinnedOrExplicitSelection = kept.some(
        (c) => c.kind === "selection",
      );
      const hasPinnedOrExplicitFile = kept.some((c) => c.kind === "file");

      if (selSig && selSig !== dismissedAutoSelectionSig) {
        if (!hasPinnedOrExplicitSelection) {
          const autoSel = createAutoSelectionChipFromEditor(snapshot);
          if (autoSel) {
            return [...kept, autoSel];
          }
        }
        return kept;
      }

      if (
        followActiveFile() &&
        snapshot?.relPath &&
        !hasPinnedOrExplicitSelection &&
        !hasPinnedOrExplicitFile
      ) {
        const autoFile = createAutoFileChipFromEditor(snapshot);
        if (autoFile) {
          return [...kept, autoFile];
        }
      }

      return kept;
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

  const openOrcaApp = async () => {
    const api = getApi();
    if (!api) return;
    setError(null);
    const res = await api.openApp();
    if (!res.ok) {
      setError(res.error ?? "Failed to launch Orca");
      return;
    }
    setTimeout(() => {
      void refreshStatus();
    }, 1_500);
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
      refreshBotChats().catch(() => []),
      loadPersistedCards(vaultRoot()),
    ]);
  };

  const currentTurnIndex = () =>
    messages().reduce((count, m) => (m.role === "user" ? count + 1 : count), 0);

  const rebindTransport = () => {
    clearPollTimer();
    clearMcpNoticeTimer();
    unsubTurnUpdate?.();
    unsubTurnUpdate = null;
    unsubCardCreated?.();
    unsubCardCreated = null;
    initialized = false;
    syncEpoch += 1;
    localWaitActive = false;
    lastConfirmedServerMessages = [];
    pendingOptimisticMessages = [];
    sendInFlight = false;
    setSending(false);
    wokenSessionIds.clear();
    lastSentContextBySession.clear();
    setStatus(null);
    setBotResolution(null);
    setSessions([]);
    setBotChats([]);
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
    clearMcpNoticeTimer();
    unsubTurnUpdate?.();
    unsubTurnUpdate = null;
    unsubCardCreated?.();
    unsubCardCreated = null;
  };

  return {
    status,
    checkingStatus,
    selectedBot,
    botResolution,
    mcpBusy,
    mcpNotice,
    dismissMcpNotice,
    vaultRoot,
    sessions,
    botChats,
    loadingChats,
    lastSelectedSessionId,
    activeSessionId,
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
    setViewActive,
    setPageVisible,
    notifyWindowFocus,
    setVaultRoot,
    selectBot,
    selectSession,
    createNewSession,
    sendMessage,
    openOrcaApp,
    openInOrca,
    registerMcpBridge,
    unregisterMcpBridge,
    attachFromEditor,
    syncFromActiveEditor,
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
