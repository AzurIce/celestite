import { contextBridge, ipcRenderer } from "electron";
import { IPC_CHANNELS, type CelestiteApi } from "@shared/ipc";

const api: CelestiteApi = {
  ping: (message) => ipcRenderer.invoke(IPC_CHANNELS.PING, message),
  getVersions: () => ipcRenderer.invoke(IPC_CHANNELS.GET_VERSIONS),
};

contextBridge.exposeInMainWorld("celestite", api);
