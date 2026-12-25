import { SlidesPreview } from "./slides";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  app,
  BrowserWindow,
  ipcMain,
  Menu,
  nativeTheme,
  protocol,
  shell,
} from "electron";
import {
  DESKTOP_LOCAL_CAPABILITIES,
  type TransportCapabilities,
} from "@shared/capabilities";
import { IPC_CHANNELS, type AppVersions } from "@shared/ipc";
import { isAllowedAppNavigation } from "./externalImport";
import { LspManager, registerLspIpc } from "./lsp";
import { registerRemoteIpc, type RemoteIpcHandle } from "./ipc/remoteIpc";
import {
  CelestiteMcpServer,
  createElectronMcpRendererAdapter,
} from "./mcpServer";
import { OrcaBridgeService, registerOrcaIpc } from "./orcaBridge";
import { OrcaCardStore } from "./orcaCardStore";
import { registerTerminalIpc, TerminalManager } from "./terminal";
import {
  registerMediaProtocol,
  registerWorkspaceIpc,
  WorkspaceService,
} from "./workspace";

const isDev = !app.isPackaged;
const lspManager = new LspManager();
const workspaceService: WorkspaceService = new WorkspaceService(
  lspManager,
  () => {
    slides.stop();
    void mcpServer.syncVaultRoot();
  },
);
const orcaAttachmentsDir = join(app.getPath("userData"), "orca-attachments");
const orcaCardsDir = join(app.getPath("userData"), "orca-cards");
const orcaCardStore = new OrcaCardStore(orcaCardsDir);
const orcaBridge = new OrcaBridgeService({
  sessionsFilePath: join(app.getPath("userData"), "orca-sessions.json"),
  attachmentsDir: orcaAttachmentsDir,
});
const mcpServer = new CelestiteMcpServer({
  workspace: workspaceService,
  lsp: lspManager,
  renderer: createElectronMcpRendererAdapter(),
  cardStore: orcaCardStore,
});
const slides = new SlidesPreview(
  (path) => workspaceService.resolveWorkspaceFile(path),
  (state) => {
    for (const win of BrowserWindow.getAllWindows())
      win.webContents.send(IPC_CHANNELS.SLIDES_STATE, state);
  },
  () => lspManager.resolveWorkspaceTool("notist"),
  (url) => shell.openExternal(url),
  (cursor) => {
    for (const win of BrowserWindow.getAllWindows())
      win.webContents.send(IPC_CHANNELS.SLIDES_CURSOR, cursor);
  },
);
const terminalManager = new TerminalManager(
  () => workspaceService.getRootPath(),
  app.getVersion(),
);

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

let remoteIpcHandle: RemoteIpcHandle | null = null;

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

  ipcMain.handle(
    IPC_CHANNELS.GET_CAPABILITIES,
    (): TransportCapabilities => DESKTOP_LOCAL_CAPABILITIES,
  );

  ipcMain.handle(IPC_CHANNELS.SLIDES_START, (_, path: string) =>
    slides.start(path),
  );
  ipcMain.on(IPC_CHANNELS.SLIDES_CURSOR, (_, cursor) => slides.locate(cursor));
  ipcMain.handle(IPC_CHANNELS.SLIDES_STOP, () => slides.stop());
  ipcMain.handle(IPC_CHANNELS.SLIDES_OPEN, () => slides.open());
  ipcMain.handle(IPC_CHANNELS.SLIDES_UNAVAILABLE, () => slides.unavailable());
  ipcMain.handle(IPC_CHANNELS.SLIDES_STATE, () => slides.snapshot());
  registerWorkspaceIpc(workspaceService);
  registerLspIpc(lspManager);
  registerTerminalIpc(terminalManager);
  registerOrcaIpc(orcaBridge);
  remoteIpcHandle = registerRemoteIpc({
    devRendererUrl: isDev ? process.env["ELECTRON_RENDERER_URL"] : undefined,
  });
  ipcMain.handle(IPC_CHANNELS.ORCA_LIST_CARDS, (_event, vaultRoot?: string) =>
    orcaCardStore.listCards(vaultRoot ? { vaultRoot } : undefined),
  );
  ipcMain.handle(IPC_CHANNELS.ORCA_GET_CARD, (_event, cardId: string) =>
    orcaCardStore.getCard(cardId),
  );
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

  mainWindow.on("closed", () => slides.stop());
  mainWindow.on("focus", () => {
    void mcpServer.markFocused();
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
  ipcMain.handle(IPC_CHANNELS.APP_CONFIRM_CLOSE, async () => {
    await workspaceService.flushSessionSaves();
    allowClose = true;
    mainWindow.close();
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    void shell.openExternal(url);
    return { action: "deny" };
  });

  const rendererEntryPath = join(import.meta.dirname, "../renderer/index.html");
  const allowedRendererUrl =
    isDev && process.env["ELECTRON_RENDERER_URL"]
      ? process.env["ELECTRON_RENDERER_URL"]
      : pathToFileURL(rendererEntryPath).href;

  mainWindow.webContents.on("will-navigate", (event, targetUrl) => {
    if (isAllowedAppNavigation(targetUrl, allowedRendererUrl)) {
      return;
    }
    event.preventDefault();
  });

  if (isDev) {
    mainWindow.webContents.on("before-input-event", (event, input) => {
      if (input.type !== "keyDown") return;
      const isDevToolsToggle =
        input.key === "F12" ||
        ((input.control || input.meta) &&
          input.shift &&
          input.key.toLowerCase() === "i");
      if (isDevToolsToggle) {
        event.preventDefault();
        mainWindow.webContents.toggleDevTools();
      }
    });
  }

  if (isDev && process.env["ELECTRON_RENDERER_URL"]) {
    void mainWindow.loadURL(process.env["ELECTRON_RENDERER_URL"]);
  } else {
    void mainWindow.loadFile(rendererEntryPath);
  }

  return mainWindow;
}

function configureApplicationMenu(): void {
  if (process.platform === "darwin") {
    const template: Electron.MenuItemConstructorOptions[] = [
      { role: "appMenu" },
      { role: "editMenu" },
    ];
    Menu.setApplicationMenu(Menu.buildFromTemplate(template));
  } else {
    // Avoid default Electron menu accelerators (e.g. Ctrl+W, Ctrl+R) hijacking
    // customizable renderer shortcuts on Linux/Windows.
    Menu.setApplicationMenu(null);
  }
}

void app.whenReady().then(() => {
  configureApplicationMenu();
  registerMediaProtocol(workspaceService);
  registerIpcHandlers();
  void mcpServer.start().catch((err) => {
    console.error("Failed to start Celestite MCP server:", err);
  });
  createMainWindow();

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createMainWindow();
    }
  });
});

app.on("before-quit", () => {
  remoteIpcHandle?.dispose();
  remoteIpcHandle = null;
  slides.stop();
  orcaBridge.dispose();
  void mcpServer.stop();
  terminalManager.dispose();
  lspManager.dispose();
  workspaceService.dispose();
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    app.quit();
  }
});
