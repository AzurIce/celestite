import { ipcMain, type WebContents } from "electron";
import {
  buildTerminalEnv,
  findPtyHostBinary,
  getPtyHostBinaryName,
  resolveDefaultShell,
  resolvePtyHostBinaryCandidates,
  TerminalManager as CoreTerminalManager,
  type TerminalSessionSink,
} from "../core/terminal";
import { IPC_CHANNELS } from "../shared/ipc";
import type {
  TerminalCreateOptions,
  TerminalSessionInfo,
} from "../shared/terminal";

export {
  buildTerminalEnv,
  findPtyHostBinary,
  getPtyHostBinaryName,
  resolveDefaultShell,
  resolvePtyHostBinaryCandidates,
  type TerminalSessionSink,
};

function createWebContentsSink(wc: WebContents): TerminalSessionSink {
  return {
    clientId: String(wc.id),
    isAlive: () => !wc.isDestroyed(),
    sendData: (event) => {
      if (!wc.isDestroyed()) {
        wc.send(IPC_CHANNELS.TERMINAL_DATA, event);
      }
    },
    sendExit: (event) => {
      if (!wc.isDestroyed()) {
        wc.send(IPC_CHANNELS.TERMINAL_EXIT, event);
      }
    },
    sendHostStatus: (status) => {
      if (!wc.isDestroyed()) {
        wc.send(IPC_CHANNELS.TERMINAL_HOST_STATUS, status);
      }
    },
  };
}

/**
 * Thin Electron adapter around `src/core/terminal.ts`'s `TerminalManager`.
 * Tracks `WebContents` lifecycle events so PTY sessions are cleaned up when
 * windows close, crash, or reload.
 */
export class TerminalManager {
  private readonly core: CoreTerminalManager;
  private readonly watchedWebContents = new Set<number>();

  constructor(getWorkspaceRoot: () => string | null, appVersion = "0.1.0") {
    this.core = new CoreTerminalManager(getWorkspaceRoot, appVersion);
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

  create(
    webContents: WebContents,
    options: TerminalCreateOptions = {},
  ): Promise<TerminalSessionInfo> {
    this.watchWebContents(webContents);
    return this.core.create(createWebContentsSink(webContents), options);
  }

  list(webContentsId: number): TerminalSessionInfo[] {
    return this.core.list(String(webContentsId));
  }

  write(webContentsId: number, sessionId: string, data: string): void {
    this.core.write(String(webContentsId), sessionId, data);
  }

  resize(
    webContentsId: number,
    sessionId: string,
    cols: number,
    rows: number,
  ): void {
    this.core.resize(String(webContentsId), sessionId, cols, rows);
  }

  ack(webContentsId: number, sessionId: string, bytes: number): void {
    this.core.ack(String(webContentsId), sessionId, bytes);
  }

  kill(webContentsId: number, sessionId: string): Promise<void> {
    return this.core.kill(String(webContentsId), sessionId);
  }

  killAll(webContentsId: number): Promise<void> {
    return this.core.killAll(String(webContentsId));
  }

  dispose(): void {
    this.watchedWebContents.clear();
    this.core.dispose();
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
