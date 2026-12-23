import { createSignal } from "solid-js";
import type {
  ActiveEditorSnapshot,
  OrcaBotResolution,
  OrcaChatMessage,
  OrcaMcpRegistrationResult,
  OrcaReadSessionResult,
  OrcaSendOptions,
  OrcaSendResult,
  OrcaSessionRecord,
  OrcaStatusResult,
  OrcaToolActivity,
  OrcaTurnUpdateEvent,
} from "@shared/orca";
import {
  buildPushContextHeader,
  composeOutgoingMessage,
  createChipsFromEditor,
  type DiagnosticsSnapshotForChip,
  type OrcaContextChip,
} from "./contextBuilder";

export interface OrcaBridgeApi {
  getStatus: () => Promise<OrcaStatusResult>;
  openApp: () => Promise<{ ok: boolean; error?: string }>;
  resolveBot: (botName: string) => Promise<OrcaBotResolution>;
  listSessions: (
    botName: string,
    vaultRoot: string,
  ) => Promise<OrcaSessionRecord[]>;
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
  openInOrca: (botName: string, sessionId: string) => Promise<void>;
  registerMcpBridge: (botName: string) => Promise<OrcaMcpRegistrationResult>;
  unregisterMcpBridge: (botName: string) => Promise<OrcaMcpRegistrationResult>;
  onTurnUpdate: (listener: (event: OrcaTurnUpdateEvent) => void) => () => void;
}

export interface CreateOrcaControllerOptions {
  api?: () => OrcaBridgeApi | undefined;
  fastPollIntervalMs?: number;
  idlePollIntervalMs?: number;
  mcpNoticeAutoDismissMs?: number;
  focusSyncDebounceMs?: number;
}

export type OrcaWorkingSource = "idle" | "local" | "background";

const DEFAULT_READ_LIMIT = 100;
const DEFAULT_FAST_POLL_MS = 900;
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

export function reconcileChatMessages(
  prev: readonly OrcaChatMessage[],
  next: readonly OrcaChatMessage[],
): readonly OrcaChatMessage[] {
  if (
    prev.length === next.length &&
    prev.every(
      (msg, i) => msg.role === next[i]!.role && msg.text === next[i]!.text,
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
      existing.text === incoming.text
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

export function createOrcaController(
  options: CreateOrcaControllerOptions = {},
) {
  const getApi =
    options.api ??
    (() =>
      typeof window !== "undefined" ? window.celestite?.orca : undefined);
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
  const [activeSessionId, setActiveSessionId] = createSignal<string | null>(
    null,
  );
  const [messages, setMessages] = createSignal<OrcaChatMessage[]>([]);
  const [loadingMessages, setLoadingMessages] = createSignal(false);
  const [refreshing, setRefreshing] = createSignal(false);
  const [activeTools, setActiveTools] = createSignal<OrcaToolActivity[]>([]);
  const [working, setWorking] = createSignal(false);
  const [workingSource, setWorkingSource] =
    createSignal<OrcaWorkingSource>("idle");
  const [turnState, setTurnState] = createSignal<string>("idle");
  const [error, setError] = createSignal<string | null>(null);
  const [chatUnavailable, setChatUnavailable] = createSignal(false);

  const [draft, setDraft] = createSignal("");
  const [chips, setChips] = createSignal<OrcaContextChip[]>([]);
  const [focusInputTick, setFocusInputTick] = createSignal(0);

  let unsubTurnUpdate: (() => void) | null = null;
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

  const canBackgroundPoll = (): boolean =>
    !disposed &&
    viewActive &&
    pageVisible &&
    Boolean(status()?.running) &&
    Boolean(activeSessionId()) &&
    !chatUnavailable() &&
    !localWaitActive;

  const applyMessagesReconciled = (incoming: readonly OrcaChatMessage[]) => {
    const prev = messages();
    const reconciled = reconcileChatMessages(prev, incoming);
    if (reconciled !== prev) {
      setMessages(reconciled as OrcaChatMessage[]);
    }
  };

  const applyToolsReconciled = (incoming: readonly OrcaToolActivity[]) => {
    if (!areToolActivitiesEqual(activeTools(), incoming)) {
      setActiveTools([...incoming]);
    }
  };

  const applyReadSnapshot = (
    res: OrcaReadSessionResult,
    fromLocalTurn: boolean,
  ) => {
    applyMessagesReconciled(res.messages);
    const nextWorking = isWorkingState(res.state);
    applyToolsReconciled(nextWorking ? res.activeTools : []);
    setWorking(nextWorking);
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
          setWorking(false);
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
    if (unsubTurnUpdate) return;
    const api = getApi();
    if (!api) return;
    unsubTurnUpdate = api.onTurnUpdate((event) => {
      if (disposed || event.sessionId !== activeSessionId()) return;
      if (event.messages) {
        if (!(
          event.phase === "working" &&
          event.messages.length === 0 &&
          messages().length > 0
        )) {
          applyMessagesReconciled(event.messages);
        }
      }
      if (event.activeTools !== undefined) {
        applyToolsReconciled(event.activeTools);
      }
      if (event.phase === "working") {
        localWaitActive = true;
        clearPollTimer();
        setWorking(true);
        setWorkingSource("local");
        setTurnState(event.state ?? "working");
      } else if (event.phase === "done") {
        localWaitActive = false;
        const nextState = event.state ?? "idle";
        const stillWorking = isWorkingState(nextState);
        setWorking(stillWorking);
        setWorkingSource(stillWorking ? "background" : "idle");
        setTurnState(nextState);
        if (!stillWorking) {
          applyToolsReconciled([]);
        }
        setError(null);
        scheduleNextPoll();
      } else if (event.phase === "timed_out") {
        localWaitActive = false;
        setWorking(false);
        setWorkingSource("idle");
        setTurnState("timed_out");
        setError(
          "Still running in Orca (timed out waiting). Click Open in Orca or Refresh.",
        );
        scheduleNextPoll();
      } else if (event.phase === "error") {
        localWaitActive = false;
        setWorking(false);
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

  const loadSessionsForCurrent = async (
    botName = selectedBot(),
    root = vaultRoot(),
  ) => {
    const api = getApi();
    if (!api || !root) {
      clearPollTimer();
      setSessions([]);
      setActiveSessionId(null);
      setMessages([]);
      return;
    }
    try {
      const list = await api.listSessions(botName, root);
      if (selectedBot() !== botName || vaultRoot() !== root) return;
      setSessions(list);
      const currentActive = activeSessionId();
      const stillValid = list.find((s) => s.sessionId === currentActive);
      if (stillValid) {
        scheduleNextPoll();
        return;
      }
      if (list.length > 0) {
        setActiveSessionId(list[0]!.sessionId);
        await loadSessionHistory(list[0]!.sessionId);
      } else {
        clearPollTimer();
        setActiveSessionId(null);
        setMessages([]);
        setActiveTools([]);
        setWorking(false);
        setWorkingSource("idle");
        setTurnState("idle");
        setChatUnavailable(false);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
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
    clearPollTimer();
    setVaultRootSignal(root);
    setActiveSessionId(null);
    setMessages([]);
    setActiveTools([]);
    setWorking(false);
    setWorkingSource("idle");
    setTurnState("idle");
    setError(null);
    setChatUnavailable(false);
    setChips([]);
    if (status()?.running && root) {
      void loadSessionsForCurrent(selectedBot(), root);
    } else if (!root) {
      setSessions([]);
    }
  };

  const selectBot = async (botName: string) => {
    if (!botName || botName === selectedBot()) return;
    syncEpoch += 1;
    localWaitActive = false;
    clearPollTimer();
    setSelectedBot(botName);
    setBotResolution(null);
    setActiveSessionId(null);
    setMessages([]);
    setActiveTools([]);
    setWorking(false);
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
    clearPollTimer();
    setActiveSessionId(sessionId);
    setMessages([]);
    setActiveTools([]);
    setWorking(false);
    setWorkingSource("idle");
    setError(null);
    setChatUnavailable(false);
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
    clearPollTimer();
    setError(null);
    setChatUnavailable(false);
    try {
      const record = await api.createSession(selectedBot(), root, title);
      setSessions((prev) => [
        record,
        ...prev.filter((s) => s.sessionId !== record.sessionId),
      ]);
      setActiveSessionId(record.sessionId);
      setMessages([]);
      setActiveTools([]);
      setWorking(false);
      setWorkingSource("idle");
      setTurnState("idle");
      scheduleNextPoll();
      return record;
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      return null;
    }
  };

  const sendMessage = async (sendOpts?: {
    now?: boolean;
    activeScope?: string;
  }): Promise<boolean> => {
    const api = getApi();
    const text = draft().trim();
    if (!api || !text) return false;

    const root = vaultRoot();
    if (!root) {
      setError("Open a vault before starting a conversation.");
      return false;
    }

    ensureSubscribed();
    setError(null);
    setChatUnavailable(false);

    let sessionId = activeSessionId();
    if (!sessionId) {
      const created = await createNewSession();
      if (!created) return false;
      sessionId = created.sessionId;
    }

    const pushHeader = buildPushContextHeader({
      vaultRoot: root,
      activeScope: sendOpts?.activeScope ?? "",
      chips: chips(),
    });
    const outgoingText = composeOutgoingMessage(text, pushHeader);

    syncEpoch += 1;
    localWaitActive = true;
    clearPollTimer();

    const optimisticMsg: OrcaChatMessage = {
      id: `local-${Date.now()}`,
      role: "user",
      text: outgoingText,
      timestamp: Date.now(),
    };
    setMessages((prev) => [...prev, optimisticMsg]);
    setDraft("");
    setWorking(true);
    setWorkingSource("local");
    setTurnState("working");

    try {
      await api.sendMessage(sessionId, outgoingText, {
        now: sendOpts?.now,
        botName: selectedBot(),
      });
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      localWaitActive = false;
      setWorking(false);
      setWorkingSource("idle");
      setTurnState("error");
      setError(msg);
      if (looksChatUnavailable(msg)) {
        setChatUnavailable(true);
      }
      scheduleNextPoll();
      return false;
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
    const next = createChipsFromEditor(snapshot, diagnostics);
    setChips(next);
    setFocusInputTick((n) => n + 1);
  };

  const removeChip = (chipId: string) => {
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
    await syncActiveSession({ silent: false });
  };

  const dispose = () => {
    disposed = true;
    clearPollTimer();
    clearMcpNoticeTimer();
    unsubTurnUpdate?.();
    unsubTurnUpdate = null;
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
    activeSessionId,
    messages,
    loadingMessages,
    refreshing,
    activeTools,
    working,
    workingSource,
    turnState,
    error,
    chatUnavailable,
    draft,
    setDraft,
    chips,
    focusInputTick,
    ensureInitialized,
    refreshStatus,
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
    removeChip,
    clearChips,
    requestFocusInput,
    refreshActiveSession,
    syncActiveSession,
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
