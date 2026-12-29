import { stat } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { app, BrowserWindow, dialog, ipcMain, protocol, shell } from "electron";
import {
  IPC_CHANNELS,
  type ExternalMemoryFileInput,
  type ImportExternalOptions,
  type ListAllFilesOptions,
  type PickVaultIconResult,
  type VaultAppearance,
  type VaultRailItem,
  type VaultSearchOptions,
  type WorkspaceInitResult,
  type WorkspaceSessionState,
  type WorkspaceSettings,
  type WorkspaceSnapshot,
} from "@shared/ipc";
import type { LspManager } from "../core/lsp";
import { readVaultIconFileAsDataUrl } from "../core/vaultIcons";
import { hydrateRecentWorkspaces } from "../core/vaultState";
import {
  handleWorkspaceAssetRequest,
  isDirectory,
  resolveInsideRoot,
  streamLocalFileResponse,
  WorkspaceCore,
} from "../core/workspaceCore";

function findCliWorkspaceDir(): string | null {
  const args = process.argv.slice(app.isPackaged ? 1 : 2);
  for (const arg of args) {
    if (!arg || arg.startsWith("-")) continue;
    return resolve(arg);
  }
  return null;
}

export class WorkspaceService extends WorkspaceCore {
  constructor(lspManager?: LspManager, onRootChange?: () => void) {
    super({
      lspManager,
      dataDir: () => app.getPath("userData"),
      onRootChange,
      trashFn: (abs) => shell.trashItem(abs),
      readOnly: false,
      enableGit: true,
      blockSensitivePaths: false,
      emitter: {
        onWorkspaceChanged: (event) => {
          for (const win of BrowserWindow.getAllWindows()) {
            win.webContents.send(IPC_CHANNELS.WORKSPACE_CHANGED, event);
          }
        },
        onGitChanged: () => {
          for (const win of BrowserWindow.getAllWindows()) {
            win.webContents.send(IPC_CHANNELS.WORKSPACE_GIT_CHANGED);
          }
        },
      },
    });
  }

  async getInitialWorkspace(): Promise<WorkspaceInitResult> {
    const cliDir = findCliWorkspaceDir();
    if (cliDir && (await isDirectory(cliDir))) {
      const snapshot = await this.openWorkspace(cliDir);
      if (snapshot) {
        return {
          workspace: snapshot,
          recent: snapshot.recent,
          railItems: snapshot.railItems,
        };
      }
    }

    await this.waitForRecentStateQueue();
    const state = await this.loadPersistedState();
    if (state.lastOpened && (await isDirectory(state.lastOpened))) {
      const snapshot = await this.openWorkspace(state.lastOpened);
      if (snapshot) {
        return {
          workspace: snapshot,
          recent: snapshot.recent,
          railItems: snapshot.railItems,
        };
      }
    }

    const hydratedRecent = await hydrateRecentWorkspaces(state.recent);
    return {
      workspace: null,
      recent: hydratedRecent,
      railItems: state.railItems,
    };
  }

  async pickWorkspaceFolder(): Promise<WorkspaceSnapshot | null> {
    const win = BrowserWindow.getFocusedWindow() ?? undefined;
    const options: Electron.OpenDialogOptions = {
      properties: ["openDirectory", "createDirectory"],
      title: "Add vault",
    };
    const result = win
      ? await dialog.showOpenDialog(win, options)
      : await dialog.showOpenDialog(options);

    if (result.canceled || result.filePaths.length === 0) {
      return null;
    }
    return this.openWorkspace(result.filePaths[0]);
  }

  async pickVaultIconImage(): Promise<PickVaultIconResult> {
    const win = BrowserWindow.getFocusedWindow() ?? undefined;
    const options: Electron.OpenDialogOptions = {
      properties: ["openFile"],
      title: "Choose vault icon",
      filters: [
        {
          name: "Icon images",
          extensions: ["svg", "png", "jpg", "jpeg", "webp", "ico"],
        },
      ],
    };
    const result = win
      ? await dialog.showOpenDialog(win, options)
      : await dialog.showOpenDialog(options);

    if (result.canceled || result.filePaths.length === 0) {
      return { kind: "canceled" };
    }

    const pickedPath = result.filePaths[0];
    const readResult = await readVaultIconFileAsDataUrl(pickedPath);
    if (!readResult.ok) {
      return { kind: "error", message: readResult.reason };
    }
    return {
      kind: "selected",
      path: pickedPath,
      dataUrl: readResult.dataUrl,
    };
  }

  async openExternal(relPath: string): Promise<void> {
    const abs = await resolveInsideRoot(this.requireRoot(), relPath, true);
    const errMsg = await shell.openPath(abs);
    if (errMsg) {
      throw new Error(errMsg);
    }
  }

  async revealInFileManager(relPath: string): Promise<void> {
    const root = this.requireRoot();
    const abs = await resolveInsideRoot(root, relPath, true);
    if (abs === root) {
      const errMsg = await shell.openPath(abs);
      if (errMsg) {
        throw new Error(errMsg);
      }
      return;
    }
    shell.showItemInFolder(abs);
  }
}

export function registerWorkspaceIpc(service: WorkspaceService): void {
  ipcMain.handle(IPC_CHANNELS.WORKSPACE_INIT, () =>
    service.getInitialWorkspace(),
  );
  ipcMain.handle(IPC_CHANNELS.WORKSPACE_PICK_FOLDER, () =>
    service.pickWorkspaceFolder(),
  );
  ipcMain.handle(IPC_CHANNELS.WORKSPACE_OPEN, (_event, dirPath: string) =>
    service.openWorkspace(dirPath),
  );
  ipcMain.handle(IPC_CHANNELS.WORKSPACE_CLOSE, () => service.closeWorkspace());
  ipcMain.handle(
    IPC_CHANNELS.WORKSPACE_REMOVE_RECENT,
    (_event, dirPath: string) => service.removeRecentWorkspace(dirPath),
  );
  ipcMain.handle(
    IPC_CHANNELS.WORKSPACE_UPDATE_VAULT_APPEARANCE,
    (_event, dirPath: string, appearance: VaultAppearance) =>
      service.updateVaultAppearance(dirPath, appearance),
  );
  ipcMain.handle(
    IPC_CHANNELS.WORKSPACE_SAVE_RAIL_ITEMS,
    (_event, railItems: VaultRailItem[]) =>
      service.saveVaultRailItems(railItems),
  );
  ipcMain.handle(IPC_CHANNELS.WORKSPACE_PICK_VAULT_ICON, () =>
    service.pickVaultIconImage(),
  );
  ipcMain.handle(IPC_CHANNELS.WORKSPACE_GIT_STATUS, () =>
    service.getGitStatus(),
  );
  ipcMain.handle(
    IPC_CHANNELS.WORKSPACE_SAVE_SETTINGS,
    (_event, settings: WorkspaceSettings) => service.saveSettings(settings),
  );
  ipcMain.handle(
    IPC_CHANNELS.WORKSPACE_SAVE_STATE,
    (_event, rootPath: string, state: WorkspaceSessionState) =>
      service.saveWorkspaceState(rootPath, state),
  );
  ipcMain.on(
    IPC_CHANNELS.WORKSPACE_SAVE_STATE,
    (_event, rootPath: string, state: WorkspaceSessionState) => {
      void service.saveWorkspaceState(rootPath, state);
    },
  );
  ipcMain.handle(
    IPC_CHANNELS.WORKSPACE_WATCH_DIRS,
    (_event, relDirs: string[]) => service.setWatchedDirs(relDirs),
  );
  ipcMain.handle(IPC_CHANNELS.FS_LIST_DIR, (_event, relFolder: string) =>
    service.listDir(relFolder),
  );
  ipcMain.handle(
    IPC_CHANNELS.FS_LIST_ALL_FILES,
    (_event, scopeOrOptions?: string | ListAllFilesOptions) =>
      service.listAllFiles(scopeOrOptions),
  );
  ipcMain.handle(
    IPC_CHANNELS.FS_SEARCH_VAULT,
    (_event, query: string, options?: VaultSearchOptions) =>
      service.searchVault(query, options),
  );
  ipcMain.handle(IPC_CHANNELS.FS_SEARCH_CANCEL, (_event, queryId: string) => {
    service.cancelSearch(queryId);
  });
  ipcMain.handle(IPC_CHANNELS.FS_STAT_FILE, (_event, relPath: string) =>
    service.statFile(relPath),
  );
  ipcMain.handle(IPC_CHANNELS.FS_READ_FILE, (_event, relPath: string) =>
    service.readFileContent(relPath),
  );
  ipcMain.handle(
    IPC_CHANNELS.FS_SAVE_PASTED_IMAGE,
    (
      _event,
      rootPath: string,
      folder: string,
      mime: string,
      bytes: Uint8Array,
    ) => service.savePastedImage(rootPath, folder, mime, bytes),
  );
  ipcMain.handle(
    IPC_CHANNELS.FS_IMPORT_EXTERNAL_PATHS,
    (
      _event,
      rootPath: string,
      targetFolder: string,
      sourcePaths: string[],
      options?: ImportExternalOptions,
    ) =>
      service.importExternalPaths(rootPath, targetFolder, sourcePaths, options),
  );
  ipcMain.handle(
    IPC_CHANNELS.FS_IMPORT_EXTERNAL_FILES,
    (
      _event,
      rootPath: string,
      targetFolder: string,
      files: ExternalMemoryFileInput[],
    ) => service.importExternalFiles(rootPath, targetFolder, files),
  );
  ipcMain.handle(
    IPC_CHANNELS.FS_WRITE_FILE,
    (_event, relPath: string, content: string) =>
      service.writeFileContent(relPath, content),
  );
  ipcMain.handle(IPC_CHANNELS.FS_CREATE_FILE, (_event, relPath: string) =>
    service.createEmptyFile(relPath),
  );
  ipcMain.handle(IPC_CHANNELS.FS_CREATE_FOLDER, (_event, relPath: string) =>
    service.createDirectory(relPath),
  );
  ipcMain.handle(
    IPC_CHANNELS.FS_RENAME_ENTRY,
    (_event, oldRelPath: string, newRelPath: string) =>
      service.renameOrMoveEntry(oldRelPath, newRelPath),
  );
  ipcMain.handle(IPC_CHANNELS.FS_DELETE_ENTRY, (_event, relPath: string) =>
    service.deleteEntry(relPath),
  );
  ipcMain.handle(IPC_CHANNELS.FS_OPEN_EXTERNAL, (_event, relPath: string) =>
    service.openExternal(relPath),
  );
  ipcMain.handle(
    IPC_CHANNELS.FS_REVEAL_IN_FILE_MANAGER,
    (_event, relPath: string) => service.revealInFileManager(relPath),
  );
}

const PDFJS_ASSET_DIRS = new Set(["cmaps", "standard_fonts", "wasm", "iccs"]);
const OOXML_ASSET_FILES = new Set([
  "docx_parser_bg.wasm",
  "pptx_parser_bg.wasm",
  "xlsx_parser_bg.wasm",
]);

async function resolvePdfJsAsset(relPath: string): Promise<string | null> {
  const parts = relPath.split("/").filter(Boolean);
  if (parts.length < 2 || !PDFJS_ASSET_DIRS.has(parts[0]!)) {
    return null;
  }
  if (parts.some((seg) => seg === "." || seg === ".." || seg.includes("\\"))) {
    return null;
  }

  const candidateRoots = [
    join(import.meta.dirname, "../renderer/pdfjs"),
    join(app.getAppPath(), "node_modules/pdfjs-dist"),
    join(process.cwd(), "node_modules/pdfjs-dist"),
  ];

  for (const root of candidateRoots) {
    const resolvedRoot = resolve(root);
    const candidate = resolve(resolvedRoot, ...parts);
    if (
      candidate !== resolvedRoot &&
      !candidate.startsWith(resolvedRoot + sep)
    ) {
      continue;
    }
    try {
      const info = await stat(candidate);
      if (info.isFile()) {
        return candidate;
      }
    } catch {
      // Try next root
    }
  }
  return null;
}

async function resolveOoxmlAsset(relPath: string): Promise<string | null> {
  const parts = relPath.split("/").filter(Boolean);
  if (parts.length !== 1 || !OOXML_ASSET_FILES.has(parts[0]!)) {
    return null;
  }
  const fileName = parts[0]!;

  const candidateRoots = [
    join(import.meta.dirname, "../renderer/ooxml"),
    join(app.getAppPath(), "node_modules/@silurus/ooxml/dist"),
    join(process.cwd(), "node_modules/@silurus/ooxml/dist"),
  ];

  for (const root of candidateRoots) {
    const resolvedRoot = resolve(root);
    const candidate = resolve(resolvedRoot, fileName);
    if (
      candidate !== resolvedRoot &&
      !candidate.startsWith(resolvedRoot + sep)
    ) {
      continue;
    }
    try {
      const info = await stat(candidate);
      if (info.isFile()) {
        return candidate;
      }
    } catch {
      // Try next root
    }
  }
  return null;
}

const NOTIST_WASM_ASSET_FILES = new Set(["notist_html_wasm_bg.wasm"]);

async function resolveNotistWasmAsset(relPath: string): Promise<string | null> {
  const parts = relPath.split("/").filter(Boolean);
  if (parts.length !== 1 || !NOTIST_WASM_ASSET_FILES.has(parts[0]!)) {
    return null;
  }
  const fileName = parts[0]!;

  const candidateRoots = [
    join(import.meta.dirname, "../renderer/notist-wasm"),
    join(app.getAppPath(), "vendor/notist-html-wasm/dist"),
    join(app.getAppPath(), "node_modules/@notist/html-wasm/dist"),
    join(process.cwd(), "vendor/notist-html-wasm/dist"),
    join(process.cwd(), "node_modules/@notist/html-wasm/dist"),
  ];

  for (const root of candidateRoots) {
    const resolvedRoot = resolve(root);
    const candidate = resolve(resolvedRoot, fileName);
    if (
      candidate !== resolvedRoot &&
      !candidate.startsWith(resolvedRoot + sep)
    ) {
      continue;
    }
    try {
      const info = await stat(candidate);
      if (info.isFile()) {
        return candidate;
      }
    } catch {
      // Try next root
    }
  }
  return null;
}

/**
 * Registers the sandboxed `celestite-file://workspace/<relPath>` protocol
 * (delegating directly to `handleWorkspaceAssetRequest`), plus
 * `celestite-file://pdfjs/*`, `celestite-file://ooxml/*`,
 * `celestite-file://notist-wasm/*`, and `celestite-file://orca-attachment/*`.
 */
export function registerMediaProtocol(service: WorkspaceService): void {
  const corsHeaders = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
    "Access-Control-Allow-Headers": "Range",
    "Access-Control-Expose-Headers":
      "Accept-Ranges, Content-Range, Content-Length",
  };

  protocol.handle("celestite-file", async (request) => {
    try {
      if (request.method === "OPTIONS") {
        return new Response(null, {
          status: 204,
          headers: corsHeaders,
        });
      }

      const url = new URL(request.url);
      const rawPath = url.pathname.replace(/^\/+/, "");

      if (url.hostname === "workspace") {
        return handleWorkspaceAssetRequest(
          service,
          rawPath,
          request.method,
          request.headers.get("range"),
          { extraHeaders: corsHeaders },
        );
      }

      const relPath = rawPath
        .split("/")
        .map((seg) => decodeURIComponent(seg))
        .join("/");

      let absPath: string;
      if (url.hostname === "pdfjs") {
        const assetPath = await resolvePdfJsAsset(relPath);
        if (!assetPath) {
          return new Response("Not found", { status: 404 });
        }
        absPath = assetPath;
      } else if (url.hostname === "ooxml") {
        const assetPath = await resolveOoxmlAsset(relPath);
        if (!assetPath) {
          return new Response("Not found", { status: 404 });
        }
        absPath = assetPath;
      } else if (url.hostname === "notist-wasm") {
        const assetPath = await resolveNotistWasmAsset(relPath);
        if (!assetPath) {
          return new Response("Not found", { status: 404 });
        }
        absPath = assetPath;
      } else if (url.hostname === "orca-attachment") {
        if (
          !relPath ||
          relPath.includes("/") ||
          relPath.includes("\\") ||
          !/^[A-Za-z0-9._-]+\.(?:png|jpe?g|webp|gif)$/i.test(relPath)
        ) {
          return new Response("Forbidden", { status: 403 });
        }
        const attachmentsRoot = resolve(
          app.getPath("userData"),
          "orca-attachments",
        );
        const candidate = resolve(attachmentsRoot, relPath);
        if (
          candidate !== attachmentsRoot &&
          !candidate.startsWith(`${attachmentsRoot}${sep}`)
        ) {
          return new Response("Forbidden", { status: 403 });
        }
        absPath = candidate;
      } else {
        return new Response("Forbidden", { status: 403 });
      }

      return streamLocalFileResponse(
        absPath,
        request.method,
        request.headers.get("range"),
        corsHeaders,
      );
    } catch {
      return new Response("Not found", { status: 404 });
    }
  });
}
