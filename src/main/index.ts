import { join } from "node:path";
import {
  app,
  BrowserWindow,
  ipcMain,
  nativeTheme,
  protocol,
  shell,
} from "electron";
import { IPC_CHANNELS, type AppVersions } from "@shared/ipc";
import {
  registerMediaProtocol,
  registerWorkspaceIpc,
  WorkspaceService,
} from "./workspace";

const isDev = !app.isPackaged;
const workspaceService = new WorkspaceService();

protocol.registerSchemesAsPrivileged([
  {
    scheme: "celestite-file",
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      stream: true,
    },
  },
]);

function registerIpcHandlers(): void {
  ipcMain.handle(IPC_CHANNELS.PING, (_event, message: string): string => {
    return `pong: ${message}`;
  });

  ipcMain.handle(IPC_CHANNELS.GET_VERSIONS, (): AppVersions => {
    return {
      electron: process.versions.electron,
      chrome: process.versions.chrome,
      node: process.versions.node,
      platform: process.platform,
    };
  });

  registerWorkspaceIpc(workspaceService);
}

function createMainWindow(): BrowserWindow {
  let allowClose = false;

  const mainWindow = new BrowserWindow({
    width: 1200,
    height: 780,
    minWidth: 760,
    minHeight: 500,
    title: "Celestite",
    backgroundColor: nativeTheme.shouldUseDarkColors ? "#161617" : "#ffffff",
    show: false,
    autoHideMenuBar: true,
    webPreferences: {
      preload: join(import.meta.dirname, "../preload/index.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  mainWindow.on("ready-to-show", () => {
    mainWindow.show();
  });

  mainWindow.on("close", (event) => {
    if (
      !allowClose &&
      mainWindow.isVisible() &&
      !mainWindow.webContents.isLoading()
    ) {
      event.preventDefault();
      mainWindow.webContents.send(IPC_CHANNELS.APP_CLOSE_REQUESTED);
    }
  });

  ipcMain.removeHandler(IPC_CHANNELS.APP_CONFIRM_CLOSE);
  ipcMain.handle(IPC_CHANNELS.APP_CONFIRM_CLOSE, () => {
    allowClose = true;
    mainWindow.close();
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    void shell.openExternal(url);
    return { action: "deny" };
  });

  if (isDev && process.env["ELECTRON_RENDERER_URL"]) {
    void mainWindow.loadURL(process.env["ELECTRON_RENDERER_URL"]);
  } else {
    void mainWindow.loadFile(
      join(import.meta.dirname, "../renderer/index.html"),
    );
  }

  return mainWindow;
}

void app.whenReady().then(() => {
  registerMediaProtocol(workspaceService);
  registerIpcHandlers();
  createMainWindow();

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createMainWindow();
    }
  });
});

app.on("before-quit", () => {
  workspaceService.dispose();
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    app.quit();
  }
});
