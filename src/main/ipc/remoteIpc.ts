import { app, ipcMain, safeStorage, session } from "electron";
import {
  IPC_CHANNELS,
  type SaveRemoteVaultInput,
  type TestRemoteConnectionInput,
} from "@shared/ipc";
import {
  applyOriginScopedAuthHeader,
  applyOriginScopedCorsHeaders,
  isAllowedRemoteRequestUrl,
  RemoteVaultController,
  RemoteVaultStore,
  type TokenCipher,
} from "../remoteVaults";

function createElectronSafeStorageCipher(): TokenCipher {
  return {
    isEncryptionAvailable(): boolean {
      try {
        return safeStorage.isEncryptionAvailable();
      } catch {
        return false;
      }
    },
    encrypt(plaintext: string): string {
      return safeStorage.encryptString(plaintext).toString("base64");
    },
    decrypt(ciphertext: string): string {
      return safeStorage.decryptString(Buffer.from(ciphertext, "base64"));
    },
  };
}

export interface RemoteIpcHandle {
  controller: RemoteVaultController;
  dispose: () => void;
}

/**
 * Registers Electron main-process remote vault IPC handlers and installs
 * single-origin webRequest security hooks:
 * - `onBeforeRequest`: only permits plain `http:`/`ws:`/`wss:` traffic to the
 *   currently active remote origin (plus Electron dev server when in dev).
 * - `onBeforeSendHeaders`: injects `Authorization: Bearer <token>` ONLY for
 *   the exact active remote origin (HTTP API, static assets, Notist ESM, PDF,
 *   OOXML, and WebSocket upgrades) and NEVER leaks tokens to any other origin.
 * - `onHeadersReceived`: injects CORS headers ONLY for the active remote origin
 *   so renderer cross-origin fetch/ESM import succeeds cleanly.
 */
export function registerRemoteIpc(options?: {
  devRendererUrl?: string;
}): RemoteIpcHandle {
  const store = new RemoteVaultStore({
    dataDir: () => app.getPath("userData"),
    cipher: createElectronSafeStorageCipher(),
  });

  const controller = new RemoteVaultController({ store });

  const allowedDevOrigins: string[] = [];
  if (options?.devRendererUrl) {
    try {
      allowedDevOrigins.push(new URL(options.devRendererUrl).origin);
    } catch {
      // ignore invalid dev URL
    }
  }

  const defaultSession = session.defaultSession;
  const webRequest = defaultSession.webRequest;

  const filter = {
    urls: ["http://*/*", "https://*/*", "ws://*/*", "wss://*/*"],
  };

  webRequest.onBeforeRequest(filter, (details, callback) => {
    const activeOrigin = controller.getActiveSession()?.origin ?? null;
    if (
      isAllowedRemoteRequestUrl(details.url, activeOrigin, allowedDevOrigins)
    ) {
      callback({ cancel: false });
      return;
    }
    callback({ cancel: true });
  });

  webRequest.onBeforeSendHeaders(filter, (details, callback) => {
    const active = controller.getActiveSession();
    const requestHeaders = applyOriginScopedAuthHeader(
      details.url,
      details.requestHeaders,
      active,
    );
    callback({ requestHeaders });
  });

  webRequest.onHeadersReceived(filter, (details, callback) => {
    const activeOrigin = controller.getActiveSession()?.origin ?? null;
    const responseHeaders = details.responseHeaders
      ? applyOriginScopedCorsHeaders(
          details.url,
          details.responseHeaders,
          activeOrigin,
          allowedDevOrigins[0],
        )
      : details.responseHeaders;
    callback({ responseHeaders });
  });

  ipcMain.handle(IPC_CHANNELS.REMOTE_LIST_VAULTS, () =>
    controller.listVaults(),
  );
  ipcMain.handle(
    IPC_CHANNELS.REMOTE_SAVE_VAULT,
    (_event, input: SaveRemoteVaultInput) => controller.saveVault(input),
  );
  ipcMain.handle(IPC_CHANNELS.REMOTE_REMOVE_VAULT, (_event, id: string) =>
    controller.removeVault(id),
  );
  ipcMain.handle(
    IPC_CHANNELS.REMOTE_TEST_CONNECTION,
    (_event, input: TestRemoteConnectionInput) =>
      controller.testConnection(input),
  );
  ipcMain.handle(IPC_CHANNELS.REMOTE_CONNECT_VAULT, (_event, id: string) =>
    controller.connectVault(id),
  );
  ipcMain.handle(IPC_CHANNELS.REMOTE_DISCONNECT_VAULT, () => {
    controller.disconnectVault();
  });

  return {
    controller,
    dispose: () => {
      controller.disconnectVault();
      webRequest.onBeforeRequest(null);
      webRequest.onBeforeSendHeaders(null);
      webRequest.onHeadersReceived(null);
    },
  };
}
