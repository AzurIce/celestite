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
  const [activeTools, setActiveTools] = createSignal<OrcaToolActivity[]>([]);
  const [working, setWorking] = createSignal(false);
  const [turnState, setTurnState] = createSignal<string>("idle");
  const [error, setError] = createSignal<string | null>(null);
  const [chatUnavailable, setChatUnavailable] = createSignal(false);

  const [draft, setDraft] = createSignal("");
  const [chips, setChips] = createSignal<OrcaContextChip[]>([]);
  const [focusInputTick, setFocusInputTick] = createSignal(0);

  let unsubTurnUpdate: (() => void) | null = null;
  let initialized = false;
  let loadSeq = 0;

  const ensureSubscribed = () => {
    if (unsubTurnUpdate) return;
    const api = getApi();
    if (!api) return;
    unsubTurnUpdate = api.onTurnUpdate((event) => {
      if (event.sessionId !== activeSessionId()) return;
      if (event.messages) {
        setMessages(event.messages);
      }
      if (event.activeTools) {
        setActiveTools(event.activeTools);
      }
      if (event.phase === "working") {
        setWorking(true);
        setTurnState(event.state ?? "working");
      } else if (event.phase === "done") {
        setWorking(false);
        setTurnState(event.state ?? "idle");
        setActiveTools([]);
        setError(null);
      } else if (event.phase === "timed_out") {
        setWorking(false);
        setTurnState("timed_out");
        setError(
          "Still running in Orca (timed out waiting). Click Open in Orca or Refresh.",
        );
      } else if (event.phase === "error") {
        setWorking(false);
        setTurnState("error");
        setError(event.error ?? "Failed to complete turn");
        if (event.chatUnavailable) {
          setChatUnavailable(true);
        }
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
    if (!api) return;
    const seq = ++loadSeq;
    setLoadingMessages(true);
    setError(null);
    setChatUnavailable(false);
    try {
      const res = await api.readSession(sessionId, 50);
      if (seq !== loadSeq || activeSessionId() !== sessionId) return;
      setMessages(res.messages);
      setActiveTools(res.activeTools);
      const isWorkingNow =
        res.state === "working" ||
        res.state === "running" ||
        res.state === "busy";
      setWorking(isWorkingNow);
      setTurnState(res.state);
    } catch (err) {
      if (seq !== loadSeq || activeSessionId() !== sessionId) return;
      const msg = err instanceof Error ? err.message : String(err);
      setError(msg);
      if (looksChatUnavailable(msg)) {
        setChatUnavailable(true);
      }
    } finally {
      if (seq === loadSeq) {
        setLoadingMessages(false);
      }
    }
  };

  const loadSessionsForCurrent = async (
    botName = selectedBot(),
    root = vaultRoot(),
  ) => {
    const api = getApi();
    if (!api || !root) {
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
        return;
      }
      if (list.length > 0) {
        setActiveSessionId(list[0]!.sessionId);
        await loadSessionHistory(list[0]!.sessionId);
      } else {
        setActiveSessionId(null);
        setMessages([]);
        setActiveTools([]);
        setWorking(false);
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
        setBotResolution(null);
      }
    } catch (err) {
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

  const setVaultRoot = (root: string | null) => {
    if (vaultRoot() === root) return;
    setVaultRootSignal(root);
    setActiveSessionId(null);
    setMessages([]);
    setActiveTools([]);
    setWorking(false);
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
    setSelectedBot(botName);
    setBotResolution(null);
    setActiveSessionId(null);
    setMessages([]);
    setActiveTools([]);
    setWorking(false);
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
    setActiveSessionId(sessionId);
    setMessages([]);
    setActiveTools([]);
    setWorking(false);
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
      setTurnState("idle");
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

    const optimisticMsg: OrcaChatMessage = {
      id: `local-${Date.now()}`,
      role: "user",
      text: outgoingText,
      timestamp: Date.now(),
    };
    setMessages((prev) => [...prev, optimisticMsg]);
    setDraft("");
    setWorking(true);
    setTurnState("working");

    try {
      await api.sendMessage(sessionId, outgoingText, {
        now: sendOpts?.now,
        botName: selectedBot(),
      });
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setWorking(false);
      setTurnState("error");
      setError(msg);
      if (looksChatUnavailable(msg)) {
        setChatUnavailable(true);
      }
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
    setMcpNotice(null);
    setError(null);
    try {
      const res = await api.registerMcpBridge(selectedBot());
      setMcpNotice(res.message ?? "Connected Celestite MCP bridge");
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
    setMcpNotice(null);
    setError(null);
    try {
      const res = await api.unregisterMcpBridge(selectedBot());
      setMcpNotice(res.message ?? "Removed Celestite MCP bridge");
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
    await loadSessionHistory(sid);
  };

  const dispose = () => {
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
    vaultRoot,
    sessions,
    activeSessionId,
    messages,
    loadingMessages,
    activeTools,
    working,
    turnState,
    error,
    chatUnavailable,
    draft,
    setDraft,
    chips,
    focusInputTick,
    ensureInitialized,
    refreshStatus,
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
