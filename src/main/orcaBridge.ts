import { BrowserWindow, ipcMain } from "electron";
import {
  OrcaBridgeService as CoreOrcaBridgeService,
  type OrcaBridgeDeps,
} from "../core/orcaBridge";
import {
  IPC_CHANNELS,
  type OrcaActiveChatPointer,
  type OrcaAddPinnedChatInput,
  type OrcaSaveAttachmentInput,
  type OrcaSendOptions,
} from "../shared/ipc";

export * from "../core/orcaBridge";

async function pickDesktopImagePaths(): Promise<string[]> {
  const { dialog } = await import("electron");
  const win = BrowserWindow.getFocusedWindow() ?? undefined;
  const dialogOptions: Electron.OpenDialogOptions = {
    properties: ["openFile", "multiSelections"],
    title: "Attach images",
    filters: [
      {
        name: "Images",
        extensions: ["png", "jpg", "jpeg", "webp", "gif"],
      },
    ],
  };
  const picked = win
    ? await dialog.showOpenDialog(win, dialogOptions)
    : await dialog.showOpenDialog(dialogOptions);
  if (picked.canceled || picked.filePaths.length === 0) {
    return [];
  }
  return picked.filePaths;
}

export class OrcaBridgeService extends CoreOrcaBridgeService {
  constructor(deps: OrcaBridgeDeps = {}) {
    super({
      ...deps,
      pickImagePaths: deps.pickImagePaths ?? pickDesktopImagePaths,
    });
  }
}

export function registerOrcaIpc(service: CoreOrcaBridgeService): void {
  service.setTurnUpdateEmitter((event) => {
    for (const win of BrowserWindow.getAllWindows()) {
      win.webContents.send(IPC_CHANNELS.ORCA_TURN_UPDATE, event);
    }
  });

  ipcMain.handle(IPC_CHANNELS.ORCA_GET_STATUS, () => service.getStatus());
  ipcMain.handle(IPC_CHANNELS.ORCA_OPEN_APP, () => service.openApp());
  ipcMain.handle(IPC_CHANNELS.ORCA_RESOLVE_BOT, (_event, botName: string) =>
    service.resolveBot(botName),
  );
  ipcMain.handle(
    IPC_CHANNELS.ORCA_LIST_SESSIONS,
    (_event, botName: string, vaultRoot: string) =>
      service.listSessions(botName, vaultRoot),
  );
  ipcMain.handle(IPC_CHANNELS.ORCA_LIST_BOT_CHATS, (_event, botName: string) =>
    service.listBotChats(botName),
  );
  ipcMain.handle(IPC_CHANNELS.ORCA_LIST_ALL_BOT_CHATS, () =>
    service.listAllBotChats(),
  );
  ipcMain.handle(
    IPC_CHANNELS.ORCA_LIST_PINNED_CHATS,
    (_event, vaultRoot: string) => service.listPinnedChats(vaultRoot),
  );
  ipcMain.handle(
    IPC_CHANNELS.ORCA_ADD_PINNED_CHAT,
    (_event, vaultRoot: string, input: OrcaAddPinnedChatInput) =>
      service.addPinnedChat(vaultRoot, input),
  );
  ipcMain.handle(
    IPC_CHANNELS.ORCA_REMOVE_PINNED_CHAT,
    (_event, vaultRoot: string, botName: string, sessionId: string) =>
      service.removePinnedChat(vaultRoot, botName, sessionId),
  );
  ipcMain.handle(
    IPC_CHANNELS.ORCA_SET_ACTIVE_PINNED_CHAT,
    (_event, vaultRoot: string, activeChat: OrcaActiveChatPointer | null) =>
      service.setActivePinnedChat(vaultRoot, activeChat),
  );
  ipcMain.handle(IPC_CHANNELS.ORCA_LIST_BOT_WORK, (_event, botName: string) =>
    service.listBotWork(botName),
  );
  ipcMain.handle(
    IPC_CHANNELS.ORCA_GET_LAST_SESSION,
    (_event, botName: string, vaultRoot: string) =>
      service.getLastSelectedSession(botName, vaultRoot),
  );
  ipcMain.handle(
    IPC_CHANNELS.ORCA_SET_LAST_SESSION,
    (_event, botName: string, vaultRoot: string, sessionId: string | null) =>
      service.setLastSelectedSession(botName, vaultRoot, sessionId),
  );
  ipcMain.handle(
    IPC_CHANNELS.ORCA_CREATE_SESSION,
    (_event, botName: string, vaultRoot: string, title?: string) =>
      service.createSession(botName, vaultRoot, title),
  );
  ipcMain.handle(
    IPC_CHANNELS.ORCA_DELETE_LOCAL_SESSION,
    (_event, sessionId: string) => service.deleteLocalSession(sessionId),
  );
  ipcMain.handle(
    IPC_CHANNELS.ORCA_READ_SESSION,
    (_event, sessionId: string, limit?: number) =>
      service.readSession(sessionId, limit),
  );
  ipcMain.handle(
    IPC_CHANNELS.ORCA_SEND_MESSAGE,
    (_event, sessionId: string, text: string, options?: OrcaSendOptions) =>
      service.sendMessage(sessionId, text, options),
  );
  ipcMain.handle(
    IPC_CHANNELS.ORCA_ENSURE_CHAT_OPEN,
    (_event, botName: string, sessionId: string) =>
      service.ensureChatOpen(botName, sessionId),
  );
  ipcMain.handle(
    IPC_CHANNELS.ORCA_OPEN_IN_ORCA,
    (_event, botName: string, sessionId: string) =>
      service.openInOrca(botName, sessionId),
  );
  ipcMain.handle(
    IPC_CHANNELS.ORCA_SAVE_ATTACHMENT,
    (_event, input: OrcaSaveAttachmentInput) => service.saveAttachment(input),
  );
  ipcMain.handle(IPC_CHANNELS.ORCA_PICK_IMAGE_ATTACHMENTS, () =>
    service.pickImageAttachments(),
  );
  ipcMain.handle(IPC_CHANNELS.ORCA_REGISTER_MCP, (_event, botName: string) =>
    service.registerMcpBridge(botName),
  );
  ipcMain.handle(IPC_CHANNELS.ORCA_UNREGISTER_MCP, (_event, botName: string) =>
    service.unregisterMcpBridge(botName),
  );
}
