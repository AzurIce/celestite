import { contextBridge, ipcRenderer } from "electron";
import { IPC_CHANNELS, type CelestiteApi } from "@shared/ipc";

const api: CelestiteApi = {
  ping: (message) => ipcRenderer.invoke(IPC_CHANNELS.PING, message),
  getVersions: () => ipcRenderer.invoke(IPC_CHANNELS.GET_VERSIONS),
  onCloseRequested: (listener) => {
    const handler = () => listener();
    ipcRenderer.on(IPC_CHANNELS.APP_CLOSE_REQUESTED, handler);
    return () => {
      ipcRenderer.off(IPC_CHANNELS.APP_CLOSE_REQUESTED, handler);
    };
  },
  confirmCloseWindow: () => ipcRenderer.invoke(IPC_CHANNELS.APP_CONFIRM_CLOSE),
  getInitialWorkspace: () => ipcRenderer.invoke(IPC_CHANNELS.WORKSPACE_INIT),
  pickWorkspaceFolder: () =>
    ipcRenderer.invoke(IPC_CHANNELS.WORKSPACE_PICK_FOLDER),
  openWorkspace: (dirPath) =>
    ipcRenderer.invoke(IPC_CHANNELS.WORKSPACE_OPEN, dirPath),
  closeWorkspace: () => ipcRenderer.invoke(IPC_CHANNELS.WORKSPACE_CLOSE),
  removeRecentWorkspace: (dirPath) =>
    ipcRenderer.invoke(IPC_CHANNELS.WORKSPACE_REMOVE_RECENT, dirPath),
  getGitStatus: () => ipcRenderer.invoke(IPC_CHANNELS.WORKSPACE_GIT_STATUS),
  saveWorkspaceSettings: (settings) =>
    ipcRenderer.invoke(IPC_CHANNELS.WORKSPACE_SAVE_SETTINGS, settings),
  saveWorkspaceState: (rootPath, state) =>
    ipcRenderer.invoke(IPC_CHANNELS.WORKSPACE_SAVE_STATE, rootPath, state),
  saveWorkspaceStateSync: (rootPath, state) => {
    ipcRenderer.send(IPC_CHANNELS.WORKSPACE_SAVE_STATE, rootPath, state);
  },
  onWorkspaceChanged: (listener) => {
    const handler = () => listener();
    ipcRenderer.on(IPC_CHANNELS.WORKSPACE_CHANGED, handler);
    return () => {
      ipcRenderer.off(IPC_CHANNELS.WORKSPACE_CHANGED, handler);
    };
  },
  onGitChanged: (listener) => {
    const handler = () => listener();
    ipcRenderer.on(IPC_CHANNELS.WORKSPACE_GIT_CHANGED, handler);
    return () => {
      ipcRenderer.off(IPC_CHANNELS.WORKSPACE_GIT_CHANGED, handler);
    };
  },
  setWatchedDirs: (relDirs) =>
    ipcRenderer.invoke(IPC_CHANNELS.WORKSPACE_WATCH_DIRS, relDirs),
  listDir: (relFolder) =>
    ipcRenderer.invoke(IPC_CHANNELS.FS_LIST_DIR, relFolder),
  statFile: (relPath) => ipcRenderer.invoke(IPC_CHANNELS.FS_STAT_FILE, relPath),
  readFile: (relPath) => ipcRenderer.invoke(IPC_CHANNELS.FS_READ_FILE, relPath),
  writeFile: (relPath, content) =>
    ipcRenderer.invoke(IPC_CHANNELS.FS_WRITE_FILE, relPath, content),
  createFile: (relPath) =>
    ipcRenderer.invoke(IPC_CHANNELS.FS_CREATE_FILE, relPath),
  createFolder: (relPath) =>
    ipcRenderer.invoke(IPC_CHANNELS.FS_CREATE_FOLDER, relPath),
  renameEntry: (oldRelPath, newRelPath) =>
    ipcRenderer.invoke(IPC_CHANNELS.FS_RENAME_ENTRY, oldRelPath, newRelPath),
  deleteEntry: (relPath) =>
    ipcRenderer.invoke(IPC_CHANNELS.FS_DELETE_ENTRY, relPath),
};

contextBridge.exposeInMainWorld("celestite", api);
