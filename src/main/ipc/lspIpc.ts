import { BrowserWindow, ipcMain } from "electron";
import { IPC_CHANNELS } from "../../shared/ipc";
import type { LspManager } from "../../core/lsp";

export function registerLspIpc(lspManager: LspManager): void {
  lspManager.setEmitter({
    onNotification: (event) => {
      for (const win of BrowserWindow.getAllWindows()) {
        win.webContents.send(IPC_CHANNELS.LSP_NOTIFICATION, event);
      }
    },
    onStatusChanged: (status) => {
      for (const win of BrowserWindow.getAllWindows()) {
        win.webContents.send(IPC_CHANNELS.LSP_STATUS_CHANGED, status);
      }
    },
    onLog: (entry) => {
      for (const win of BrowserWindow.getAllWindows()) {
        win.webContents.send(IPC_CHANNELS.LSP_LOG, entry);
      }
    },
  });

  ipcMain.handle(IPC_CHANNELS.LSP_LIST_STATUS, () => lspManager.listStatus());
  ipcMain.handle(IPC_CHANNELS.LSP_ENSURE_STARTED, (_event, serverId: string) =>
    lspManager.ensureStarted(serverId),
  );
  ipcMain.handle(
    IPC_CHANNELS.LSP_REQUEST,
    (_event, serverId: string, method: string, params?: unknown) =>
      lspManager.request(serverId, method, params),
  );
  ipcMain.handle(
    IPC_CHANNELS.LSP_NOTIFY,
    (_event, serverId: string, method: string, params?: unknown) =>
      lspManager.notify(serverId, method, params),
  );
  ipcMain.handle(IPC_CHANNELS.LSP_RESTART, (_event, serverId: string) =>
    lspManager.restart(serverId),
  );
  ipcMain.handle(IPC_CHANNELS.LSP_STOP, (_event, serverId: string) =>
    lspManager.stop(serverId),
  );
  ipcMain.handle(IPC_CHANNELS.LSP_GET_LOGS, (_event, serverId?: string) =>
    lspManager.getLogs(serverId),
  );
  ipcMain.handle(IPC_CHANNELS.LSP_CLEAR_LOGS, (_event, serverId?: string) =>
    lspManager.clearLogs(serverId),
  );
}
