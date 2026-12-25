import { FitAddon } from "@xterm/addon-fit";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { Terminal } from "@xterm/xterm";
import { createMemo, createSignal, createStore } from "solid-js";
import type {
  PersistedTerminalLayout,
  TerminalSessionInfo,
} from "@shared/terminal";
import { getTransport } from "../transport";
import { IS_MAC, matchesShortcut } from "../workbench/shortcuts";
import {
  getTerminalFontFamily,
  getTerminalTheme,
  resolveDocumentThemeMode,
  type ResolvedThemeMode,
} from "./theme";

export const DEFAULT_TERMINAL_HEIGHT = 260;
export const MIN_TERMINAL_HEIGHT = 140;
export const MAX_TERMINAL_HEIGHT = 800;

interface TerminalRuntime {
  sessionId: string;
  xterm: Terminal;
  fitAddon: FitAddon;
  opened: boolean;
  container: HTMLDivElement | null;
  resizeObserver: ResizeObserver | null;
  fitRafId: number | null;
  lastCols: number;
  lastRows: number;
  pendingWrites: Array<{ data: string; bytes: number }>;
  disposed: boolean;
}

export interface CreateTerminalControllerOptions {
  getDefaultCwd: () => string | undefined;
  getToggleShortcut: () => string;
}

function clampHeight(height: number): number {
  const viewportMax =
    typeof window !== "undefined"
      ? Math.max(MIN_TERMINAL_HEIGHT, Math.floor(window.innerHeight * 0.75))
      : MAX_TERMINAL_HEIGHT;
  return Math.max(
    MIN_TERMINAL_HEIGHT,
    Math.min(Math.min(MAX_TERMINAL_HEIGHT, viewportMax), Math.round(height)),
  );
}

export function createTerminalController(
  options: CreateTerminalControllerOptions,
) {
  const [open, setOpen] = createSignal(false);
  const [height, setHeight] = createSignal(DEFAULT_TERMINAL_HEIGHT);
  const [maximized, setMaximized] = createSignal(false);
  const [sessionIds, setSessionIds] = createSignal<string[]>([]);
  const [sessionRecords, setSessionRecords] = createStore<
    Record<string, TerminalSessionInfo>
  >({});
  const [activeSessionId, setActiveSessionId] = createSignal<string | null>(
    null,
  );
  const [hostError, setHostError] = createSignal<string | null>(null);
  const [creating, setCreating] = createSignal(false);

  const sessions = createMemo<TerminalSessionInfo[]>(() => {
    const list: TerminalSessionInfo[] = [];
    for (const id of sessionIds()) {
      const rec = sessionRecords[id];
      if (rec) list.push(rec);
    }
    return list;
  });

  const getSession = (id: string): TerminalSessionInfo | undefined =>
    sessionRecords[id];

  const runtimes = new Map<string, TerminalRuntime>();
  let currentThemeMode: ResolvedThemeMode = resolveDocumentThemeMode();

  const api = () => {
    const t = getTransport();
    return t.capabilities.terminal ? t.terminal : undefined;
  };

  const scheduleFit = (sessionId: string, focusAfter = false) => {
    const rt = runtimes.get(sessionId);
    if (!rt || rt.disposed || !rt.opened || !rt.container) return;

    if (rt.fitRafId !== null) {
      cancelAnimationFrame(rt.fitRafId);
    }

    rt.fitRafId = requestAnimationFrame(() => {
      rt.fitRafId = null;
      if (rt.disposed || !rt.container || !open()) return;
      if (activeSessionId() !== sessionId) return;

      // Guard against fitting while hidden / 0x0 (would send resize(1,1) and break TUIs).
      const { clientWidth, clientHeight } = rt.container;
      if (clientWidth < 24 || clientHeight < 24) return;

      try {
        rt.fitAddon.fit();
      } catch {
        return;
      }

      const cols = rt.xterm.cols;
      const rows = rt.xterm.rows;
      if (cols >= 2 && rows >= 2) {
        if (cols !== rt.lastCols || rows !== rt.lastRows) {
          rt.lastCols = cols;
          rt.lastRows = rows;
          api()?.resize(sessionId, cols, rows);
        }
        rt.xterm.refresh(0, rows - 1);
      }

      if (focusAfter) {
        rt.xterm.focus();
      }
    });
  };

  const disposeRuntime = (sessionId: string) => {
    const rt = runtimes.get(sessionId);
    if (!rt) return;
    rt.disposed = true;
    if (rt.fitRafId !== null) {
      cancelAnimationFrame(rt.fitRafId);
      rt.fitRafId = null;
    }
    rt.resizeObserver?.disconnect();
    rt.resizeObserver = null;
    rt.container = null;
    try {
      rt.xterm.dispose();
    } catch {
      // Ignore disposal errors
    }
    runtimes.delete(sessionId);
  };

  const createRuntime = (info: TerminalSessionInfo): TerminalRuntime => {
    const xterm = new Terminal({
      allowProposedApi: true,
      cursorBlink: true,
      cursorStyle: "block",
      fontFamily: getTerminalFontFamily(),
      fontSize: 13,
      lineHeight: 1.32,
      scrollback: 5000,
      theme: getTerminalTheme(currentThemeMode),
      macOptionIsMeta: true,
    });

    const fitAddon = new FitAddon();
    const unicode11Addon = new Unicode11Addon();
    const webLinksAddon = new WebLinksAddon((_event, uri) => {
      if (uri.startsWith("http://") || uri.startsWith("https://")) {
        window.open(uri, "_blank", "noopener,noreferrer");
      }
    });

    xterm.loadAddon(fitAddon);
    xterm.loadAddon(unicode11Addon);
    xterm.loadAddon(webLinksAddon);
    xterm.unicode.activeVersion = "11";

    const runtime: TerminalRuntime = {
      sessionId: info.id,
      xterm,
      fitAddon,
      opened: false,
      container: null,
      resizeObserver: null,
      fitRafId: null,
      lastCols: info.cols,
      lastRows: info.rows,
      pendingWrites: [],
      disposed: false,
    };

    xterm.attachCustomKeyEventHandler((ev) => {
      if (ev.type !== "keydown") return true;

      // Let toggle-terminal shortcut escape xterm to the app handler
      const toggleBinding = options.getToggleShortcut();
      if (toggleBinding && matchesShortcut(ev, toggleBinding)) {
        return false;
      }

      // Ctrl+Shift+` creates a new terminal session
      if (
        ev.ctrlKey &&
        ev.shiftKey &&
        !ev.altKey &&
        !ev.metaKey &&
        ev.code === "Backquote"
      ) {
        ev.preventDefault();
        void createSession();
        return false;
      }

      // Copy / Paste / Clear shortcuts
      if (IS_MAC) {
        if (ev.metaKey && !ev.ctrlKey && !ev.altKey && !ev.shiftKey) {
          const lower = ev.key.toLowerCase();
          if (lower === "c" && xterm.hasSelection()) {
            void navigator.clipboard.writeText(xterm.getSelection());
            return false;
          }
          if (lower === "v") {
            void navigator.clipboard.readText().then((text) => {
              if (text) xterm.paste(text);
            });
            return false;
          }
          if (lower === "k") {
            xterm.clear();
            return false;
          }
        }
      } else {
        if (ev.ctrlKey && ev.shiftKey && !ev.altKey && !ev.metaKey) {
          const lower = ev.key.toLowerCase();
          if (lower === "c") {
            if (xterm.hasSelection()) {
              void navigator.clipboard.writeText(xterm.getSelection());
            }
            return false;
          }
          if (lower === "v") {
            void navigator.clipboard.readText().then((text) => {
              if (text) xterm.paste(text);
            });
            return false;
          }
        }
      }

      return true;
    });

    xterm.onData((data) => {
      if (runtime.disposed) return;
      api()?.write(info.id, data);
    });

    xterm.onTitleChange((title) => {
      const cleaned = title.trim();
      if (!cleaned) return;
      setSessionRecords((draft) => {
        const target = draft[info.id];
        if (target) target.title = cleaned;
      });
    });

    runtimes.set(info.id, runtime);
    return runtime;
  };

  const attachSession = (sessionId: string, container: HTMLDivElement) => {
    const rt = runtimes.get(sessionId);
    if (!rt || rt.disposed) return;

    rt.container = container;
    if (!rt.opened) {
      rt.xterm.open(container);
      rt.opened = true;

      if (rt.pendingWrites.length > 0) {
        const queued = rt.pendingWrites.splice(0);
        for (const chunk of queued) {
          rt.xterm.write(chunk.data, () => {
            if (chunk.bytes > 0) {
              api()?.ack(sessionId, chunk.bytes);
            }
          });
        }
      }
    } else if (
      rt.xterm.element &&
      rt.xterm.element.parentElement !== container
    ) {
      container.replaceChildren(rt.xterm.element);
    }

    rt.resizeObserver?.disconnect();
    const ro = new ResizeObserver(() => {
      scheduleFit(sessionId, false);
    });
    ro.observe(container);
    rt.resizeObserver = ro;

    if (open() && activeSessionId() === sessionId) {
      scheduleFit(sessionId, true);
    }
  };

  const detachSession = (sessionId: string, container: HTMLDivElement) => {
    const rt = runtimes.get(sessionId);
    if (!rt || rt.container !== container) return;
    rt.resizeObserver?.disconnect();
    rt.resizeObserver = null;
    rt.container = null;
  };

  const createSession = async (
    cwd?: string,
  ): Promise<TerminalSessionInfo | null> => {
    const terminalApi = api();
    if (!terminalApi) {
      setHostError("Terminal IPC bridge is unavailable.");
      return null;
    }

    setCreating(true);
    setHostError(null);
    try {
      const info = await terminalApi.create({
        cwd: cwd ?? options.getDefaultCwd(),
        cols: 80,
        rows: 24,
      });

      // Avoid duplicate runtime if already created
      if (!runtimes.has(info.id)) {
        createRuntime(info);
      }

      setSessionRecords((draft) => {
        draft[info.id] = { ...info };
      });
      setSessionIds((prev) =>
        prev.includes(info.id) ? prev : [...prev, info.id],
      );
      setActiveSessionId(info.id);
      setOpen(true);
      scheduleFit(info.id, true);
      return info;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setHostError(msg);
      return null;
    } finally {
      setCreating(false);
    }
  };

  const selectSession = (sessionId: string) => {
    if (!sessionIds().includes(sessionId)) return;
    setActiveSessionId(sessionId);
    if (open()) {
      scheduleFit(sessionId, true);
    }
  };

  const closeSession = async (sessionId: string) => {
    const prevIds = sessionIds();
    const idx = prevIds.indexOf(sessionId);
    if (idx === -1) return;

    const remainingIds = prevIds.filter((id) => id !== sessionId);
    setSessionIds(remainingIds);
    setSessionRecords((draft) => {
      delete draft[sessionId];
    });

    if (activeSessionId() === sessionId) {
      const nextId =
        remainingIds[Math.min(idx, remainingIds.length - 1)] ?? null;
      setActiveSessionId(nextId);
      if (nextId && open()) {
        scheduleFit(nextId, true);
      } else if (!nextId) {
        setOpen(false);
      }
    }

    disposeRuntime(sessionId);
    try {
      await api()?.kill(sessionId);
    } catch {
      // Ignore if already exited
    }
  };

  const restartSession = async (sessionId: string) => {
    const existing = getSession(sessionId);
    const cwd = existing?.cwd;
    const prevIds = sessionIds();
    const idx = prevIds.indexOf(sessionId);
    setSessionIds(prevIds.filter((id) => id !== sessionId));
    setSessionRecords((draft) => {
      delete draft[sessionId];
    });
    disposeRuntime(sessionId);
    try {
      await api()?.kill(sessionId);
    } catch {
      // Ignore
    }
    const created = await createSession(cwd);
    if (created && idx >= 0) {
      setSessionIds((ids) => {
        const without = ids.filter((id) => id !== created.id);
        const clamped = Math.min(idx, without.length);
        return [
          ...without.slice(0, clamped),
          created.id,
          ...without.slice(clamped),
        ];
      });
    }
  };

  const clearActiveSession = () => {
    const id = activeSessionId();
    if (!id) return;
    const rt = runtimes.get(id);
    rt?.xterm.clear();
    rt?.xterm.focus();
  };

  const openPanel = () => {
    setOpen(true);
    const current = sessions();
    if (current.length === 0) {
      void createSession();
      return;
    }
    const active = activeSessionId() ?? current[0].id;
    setActiveSessionId(active);
    scheduleFit(active, true);
  };

  const closePanel = () => {
    setOpen(false);
  };

  const togglePanel = () => {
    if (open()) {
      closePanel();
    } else {
      openPanel();
    }
  };

  const toggleMaximized = () => {
    setMaximized((prev) => !prev);
    const id = activeSessionId();
    if (id && open()) {
      scheduleFit(id, true);
    }
  };

  const setPanelHeight = (nextHeight: number) => {
    setHeight(clampHeight(nextHeight));
    const id = activeSessionId();
    if (id && open()) {
      scheduleFit(id, false);
    }
  };

  const focusActiveSession = () => {
    const id = activeSessionId();
    if (!id) return;
    runtimes.get(id)?.xterm.focus();
  };

  const applyTheme = (mode: ResolvedThemeMode) => {
    currentThemeMode = mode;
    const theme = getTerminalTheme(mode);
    for (const rt of runtimes.values()) {
      if (!rt.disposed) {
        rt.xterm.options.theme = theme;
      }
    }
  };

  const resetAllSessions = async () => {
    const allIds = Array.from(runtimes.keys());
    setSessionIds([]);
    setSessionRecords((draft) => {
      for (const key of Object.keys(draft)) {
        delete draft[key];
      }
    });
    setActiveSessionId(null);
    setHostError(null);
    for (const id of allIds) {
      disposeRuntime(id);
    }
    try {
      await api()?.killAll();
    } catch {
      // Ignore
    }
  };

  const serializeLayout = (): PersistedTerminalLayout => ({
    open: open(),
    height: height(),
    maximized: maximized(),
  });

  const restoreLayout = (saved?: PersistedTerminalLayout) => {
    if (!saved) {
      setOpen(false);
      setHeight(DEFAULT_TERMINAL_HEIGHT);
      setMaximized(false);
      return;
    }
    setHeight(clampHeight(saved.height));
    setMaximized(Boolean(saved.maximized));
    if (saved.open) {
      openPanel();
    } else {
      setOpen(false);
    }
  };

  // Subscribe to PTY events on the active transport (re-bindable on transport/capability switch)
  let unsubData: (() => void) | undefined;
  let unsubExit: (() => void) | undefined;
  let unsubHostStatus: (() => void) | undefined;

  const unsubscribeTerminalEvents = () => {
    unsubData?.();
    unsubData = undefined;
    unsubExit?.();
    unsubExit = undefined;
    unsubHostStatus?.();
    unsubHostStatus = undefined;
  };

  const subscribeTerminalEvents = () => {
    unsubscribeTerminalEvents();
    const termApi = api();
    if (!termApi) return;

    unsubData = termApi.onData((ev) => {
      const rt = runtimes.get(ev.sessionId);
      if (!rt || rt.disposed) {
        if (ev.bytes > 0) api()?.ack(ev.sessionId, ev.bytes);
        return;
      }
      if (!rt.opened) {
        rt.pendingWrites.push({ data: ev.data, bytes: ev.bytes });
        return;
      }
      rt.xterm.write(ev.data, () => {
        if (ev.bytes > 0) {
          api()?.ack(ev.sessionId, ev.bytes);
        }
      });
    });

    unsubExit = termApi.onExit((ev) => {
      setSessionRecords((draft) => {
        const target = draft[ev.sessionId];
        if (target) {
          target.status = "exited";
          target.exitCode = ev.exitCode;
          target.signal = ev.signal;
        }
      });
      const rt = runtimes.get(ev.sessionId);
      if (rt && !rt.disposed && rt.opened) {
        const codeStr =
          ev.exitCode !== null
            ? `exit code ${ev.exitCode}`
            : ev.signal
              ? `signal ${ev.signal}`
              : "closed";
        rt.xterm.writeln(`\r\n\x1b[90m[Process exited with ${codeStr}]\x1b[0m`);
      }
    });

    unsubHostStatus = termApi.onHostStatus((status) => {
      if (status.state === "error" && status.message) {
        setHostError(status.message);
      } else if (status.state === "ready") {
        setHostError(null);
      }
    });
  };

  subscribeTerminalEvents();

  const rebindTransport = () => {
    setOpen(false);
    setMaximized(false);
    setSessionIds([]);
    setSessionRecords((draft) => {
      for (const key of Object.keys(draft)) {
        delete draft[key];
      }
    });
    setActiveSessionId(null);
    setHostError(null);
    for (const id of Array.from(runtimes.keys())) {
      disposeRuntime(id);
    }
    subscribeTerminalEvents();
  };

  const dispose = () => {
    unsubscribeTerminalEvents();
    for (const id of Array.from(runtimes.keys())) {
      disposeRuntime(id);
    }
  };

  return {
    open,
    height,
    maximized,
    sessionIds,
    sessions,
    getSession,
    activeSessionId,
    hostError,
    creating,
    openPanel,
    closePanel,
    togglePanel,
    toggleMaximized,
    setPanelHeight,
    createSession,
    selectSession,
    closeSession,
    restartSession,
    clearActiveSession,
    attachSession,
    detachSession,
    focusActiveSession,
    applyTheme,
    resetAllSessions,
    serializeLayout,
    restoreLayout,
    rebindTransport,
    dispose,
  };
}

export type TerminalController = ReturnType<typeof createTerminalController>;
