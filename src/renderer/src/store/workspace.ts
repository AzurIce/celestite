import { createMemo, createSignal, createStore } from "solid-js";
import {
  DEFAULT_SHORTCUTS,
  DEFAULT_WORKSPACE_SETTINGS,
  EMPTY_WORKSPACE_SESSION_STATE,
  type GitFileStatus,
  type GitStatusSnapshot,
  type RecentWorkspace,
  type WorkspaceEntry,
  type WorkspaceSessionState,
  type WorkspaceSettings,
  type WorkspaceSnapshot,
} from "@shared/ipc";
import type { DragPayload, NoteDocument, TreeFolder, TreeNode } from "../types";

const EMPTY_GIT: GitStatusSnapshot = {
  isRepo: false,
  statuses: {},
  ignoredDirs: [],
  untrackedDirs: [],
};

export function getDocPath(doc: NoteDocument): string {
  return doc.folder ? `${doc.folder}/${doc.name}` : doc.name;
}

export function getFileExtension(fileName: string): string {
  const dot = fileName.lastIndexOf(".");
  if (dot <= 0 || dot === fileName.length - 1) return "";
  return fileName.slice(dot + 1).toLowerCase();
}

export function getParentFolder(path: string): string {
  const idx = path.lastIndexOf("/");
  return idx === -1 ? "" : path.slice(0, idx);
}

export function getBaseName(path: string): string {
  const idx = path.lastIndexOf("/");
  return idx === -1 ? path : path.slice(idx + 1);
}

export function isDocDirty(doc: NoteDocument): boolean {
  return doc.loaded && doc.content !== doc.savedContent;
}

const IS_CASE_INSENSITIVE_FS =
  typeof navigator !== "undefined" &&
  /Mac|Win/i.test(navigator.platform || navigator.userAgent);

function sameFsName(a: string, b: string): boolean {
  return IS_CASE_INSENSITIVE_FS ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function normalizeName(raw: string): string {
  return raw.trim();
}

function isValidSegment(name: string): boolean {
  return (
    name.length > 0 &&
    name !== "." &&
    name !== ".." &&
    !name.includes("/") &&
    !name.includes("\\")
  );
}

function isSameOrDescendant(path: string, ancestor: string): boolean {
  return path === ancestor || path.startsWith(`${ancestor}/`);
}

function buildTree(
  folders: readonly string[],
  documents: readonly NoteDocument[],
  showHiddenFiles: boolean,
): TreeNode[] {
  const isHiddenPath = (path: string) =>
    !showHiddenFiles && path.split("/").some((seg) => seg.startsWith("."));

  const folderMap = new Map<string, TreeFolder>();
  const rootFiles: TreeNode[] = [];

  const ensureFolder = (folderPath: string): TreeFolder => {
    const existing = folderMap.get(folderPath);
    if (existing) return existing;

    const segments = folderPath.split("/").filter(Boolean);
    let currentPath = "";
    let currentFolder!: TreeFolder;

    for (const seg of segments) {
      const parentPath = currentPath;
      currentPath = currentPath ? `${currentPath}/${seg}` : seg;
      let node = folderMap.get(currentPath);
      if (!node) {
        node = {
          kind: "folder",
          path: currentPath,
          name: seg,
          children: [],
        };
        folderMap.set(currentPath, node);
        if (parentPath) {
          folderMap.get(parentPath)?.children.push(node);
        }
      }
      currentFolder = node;
    }

    return currentFolder;
  };

  for (const folderPath of folders) {
    if (folderPath && !isHiddenPath(folderPath)) ensureFolder(folderPath);
  }

  for (const doc of documents) {
    const docPath = getDocPath(doc);
    if (isHiddenPath(docPath)) continue;
    const fileNode: TreeNode = {
      kind: "file",
      docId: doc.id,
      name: doc.name,
      folder: doc.folder,
      path: docPath,
    };
    if (!doc.folder) {
      rootFiles.push(fileNode);
    } else {
      ensureFolder(doc.folder).children.push(fileNode);
    }
  }

  const topLevelFolders = Array.from(folderMap.values()).filter(
    (f) => !f.path.includes("/"),
  );

  const sortNodes = (nodes: TreeNode[]): TreeNode[] =>
    [...nodes]
      .sort((a, b) => {
        if (a.kind !== b.kind) return a.kind === "folder" ? -1 : 1;
        return a.name.localeCompare(b.name);
      })
      .map((node) =>
        node.kind === "folder"
          ? { ...node, children: sortNodes(node.children) }
          : node,
      );

  return sortNodes([...topLevelFolders, ...rootFiles]);
}

export function createWorkspaceState() {
  const [rootPath, setRootPath] = createSignal<string | null>(null);
  const [workspaceName, setWorkspaceName] = createSignal<string>("");
  const [workspaceDisplayPath, setWorkspaceDisplayPath] =
    createSignal<string>("");
  const [recentWorkspaces, setRecentWorkspaces] = createSignal<
    RecentWorkspace[]
  >([]);
  const [gitStatus, setGitStatus] = createSignal<GitStatusSnapshot>(EMPTY_GIT);
  const [settings, setSettings] = createSignal<WorkspaceSettings>({
    ...DEFAULT_WORKSPACE_SETTINGS,
    shortcuts: { ...DEFAULT_SHORTCUTS },
  });
  const [initialized, setInitialized] = createSignal(false);

  const [folders, setFolders] = createSignal<string[]>([]);
  const [documents, setDocuments] = createStore<NoteDocument[]>([]);
  const [expandedFolders, setExpandedFolders] = createSignal<
    Record<string, boolean>
  >({});

  let docSeq = 1;
  const loadedFolders = new Set<string>();
  const inflightDirLoads = new Map<string, Promise<void>>();
  const inflightFileLoads = new Map<string, Promise<void>>();
  const autoSaveTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const workspaceChangeListeners = new Set<
    (payload: { rootPath: string; sessionState: WorkspaceSessionState }) => void
  >();
  const removedDocsListeners = new Set<(docIds: string[]) => void>();
  const editedDocListeners = new Set<(docId: string) => void>();

  const clearAutoSaveTimer = (docId: string) => {
    const timer = autoSaveTimers.get(docId);
    if (timer) {
      clearTimeout(timer);
      autoSaveTimers.delete(docId);
    }
  };

  const clearAllAutoSaveTimers = () => {
    for (const timer of autoSaveTimers.values()) {
      clearTimeout(timer);
    }
    autoSaveTimers.clear();
  };

  const themeMode = () => settings().theme;

  const onWorkspaceSwitched = (
    listener: (payload: {
      rootPath: string;
      sessionState: WorkspaceSessionState;
    }) => void,
  ) => {
    workspaceChangeListeners.add(listener);
    return () => workspaceChangeListeners.delete(listener);
  };

  const onDocsRemoved = (listener: (docIds: string[]) => void) => {
    removedDocsListeners.add(listener);
    return () => removedDocsListeners.delete(listener);
  };

  const onDocEdited = (listener: (docId: string) => void) => {
    editedDocListeners.add(listener);
    return () => editedDocListeners.delete(listener);
  };

  const fileTree = createMemo<TreeNode[]>(() =>
    buildTree(folders(), documents, settings().showHiddenFiles),
  );

  const getDocument = (docId: string): NoteDocument | undefined =>
    documents.find((d) => d.id === docId);

  const getDirtyDocuments = (): NoteDocument[] =>
    documents.filter((d) => isDocDirty(d));

  const getGitStatus = (relPath: string): GitFileStatus | undefined => {
    if (!settings().showGitStatus) return undefined;
    const git = gitStatus();
    if (!git.isRepo) return undefined;

    const direct = git.statuses[relPath];
    if (direct) return direct;

    for (const dir of git.ignoredDirs) {
      if (isSameOrDescendant(relPath, dir)) return "ignored";
    }
    for (const dir of git.untrackedDirs) {
      if (isSameOrDescendant(relPath, dir)) return "added";
    }
    return undefined;
  };

  const refreshGitStatus = async (): Promise<void> => {
    if (!rootPath()) return;
    try {
      const next = await window.celestite.getGitStatus();
      setGitStatus(next);
    } catch {
      // Ignore transient git errors (e.g. index.lock during external git command)
    }
  };

  /**
   * Reconciles direct children of `parentFolder` with fresh `listDir` entries,
   * preserving nested loaded subtrees, doc IDs, and unsaved buffers.
   */
  const mergeDirectoryEntries = (
    parentFolder: string,
    entries: WorkspaceEntry[],
  ) => {
    const nextDirectFolders = new Set<string>();
    const nextDirectFiles = new Map<string, WorkspaceEntry>();

    for (const entry of entries) {
      if (entry.kind === "folder") {
        nextDirectFolders.add(entry.path);
      } else {
        nextDirectFiles.set(entry.path, entry);
      }
    }

    const removedFolders: string[] = [];
    setFolders((prev) => {
      const kept: string[] = [];
      for (const existing of prev) {
        if (getParentFolder(existing) === parentFolder) {
          if (nextDirectFolders.has(existing)) {
            kept.push(existing);
          } else {
            removedFolders.push(existing);
          }
        } else {
          kept.push(existing);
        }
      }

      const filtered =
        removedFolders.length > 0
          ? kept.filter(
              (f) => !removedFolders.some((rf) => isSameOrDescendant(f, rf)),
            )
          : kept;

      const existingSet = new Set(filtered);
      for (const f of nextDirectFolders) {
        if (!existingSet.has(f)) {
          filtered.push(f);
        }
      }
      return filtered;
    });

    const existingDirectDocsByPath = new Map<string, NoteDocument>();
    const removedDocIds: string[] = [];
    const nextDocs: NoteDocument[] = [];

    for (const doc of documents) {
      if (
        removedFolders.length > 0 &&
        removedFolders.some((rf) => isSameOrDescendant(doc.folder, rf))
      ) {
        removedDocIds.push(doc.id);
        continue;
      }

      if (doc.folder === parentFolder) {
        const docPath = getDocPath(doc);
        if (nextDirectFiles.has(docPath)) {
          existingDirectDocsByPath.set(docPath, doc);
          nextDocs.push({ ...doc });
        } else {
          removedDocIds.push(doc.id);
        }
      } else {
        nextDocs.push({ ...doc });
      }
    }

    for (const [filePath, entry] of nextDirectFiles) {
      if (!existingDirectDocsByPath.has(filePath)) {
        nextDocs.push({
          id: `doc-${docSeq++}`,
          name: entry.name,
          folder: entry.folder,
          loaded: false,
          savedContent: "",
          content: "",
        });
      }
    }

    setDocuments(() => nextDocs);
    loadedFolders.add(parentFolder);

    if (removedFolders.length > 0) {
      for (const lf of Array.from(loadedFolders)) {
        if (removedFolders.some((rf) => isSameOrDescendant(lf, rf))) {
          loadedFolders.delete(lf);
        }
      }
    }

    if (removedDocIds.length > 0) {
      for (const listener of removedDocsListeners) {
        listener(removedDocIds);
      }
    }
  };

  const loadFolder = async (
    folderPath: string,
    force = false,
  ): Promise<void> => {
    if (!rootPath()) return;
    if (!force && loadedFolders.has(folderPath)) return;

    const inflight = inflightDirLoads.get(folderPath);
    if (inflight) return inflight;

    const expectedRoot = rootPath();
    const task = window.celestite
      .listDir(folderPath)
      .then((entries) => {
        if (rootPath() !== expectedRoot) return;
        mergeDirectoryEntries(folderPath, entries);
      })
      .catch((err) => {
        console.error("Failed to list folder:", folderPath, err);
      })
      .finally(() => {
        inflightDirLoads.delete(folderPath);
      });

    inflightDirLoads.set(folderPath, task);
    return task;
  };

  const applyWorkspaceSnapshot = (snapshot: WorkspaceSnapshot) => {
    clearAllAutoSaveTimers();
    inflightDirLoads.clear();
    inflightFileLoads.clear();
    loadedFolders.clear();
    loadedFolders.add("");

    const rootFolders: string[] = [];
    const rootDocs: NoteDocument[] = [];
    for (const entry of snapshot.entries) {
      if (entry.kind === "folder") {
        rootFolders.push(entry.path);
      } else {
        rootDocs.push({
          id: `doc-${docSeq++}`,
          name: entry.name,
          folder: entry.folder,
          loaded: false,
          savedContent: "",
          content: "",
        });
      }
    }

    setRootPath(snapshot.rootPath);
    setWorkspaceName(snapshot.name);
    setWorkspaceDisplayPath(snapshot.displayPath);
    setRecentWorkspaces(snapshot.recent);
    setGitStatus(snapshot.git);
    setSettings({
      ...DEFAULT_WORKSPACE_SETTINGS,
      ...snapshot.settings,
      shortcuts: {
        ...DEFAULT_SHORTCUTS,
        ...snapshot.settings?.shortcuts,
      },
    });
    setFolders(rootFolders);
    setDocuments(() => rootDocs);
    setExpandedFolders({});

    const sessionState: WorkspaceSessionState = snapshot.sessionState ?? {
      ...EMPTY_WORKSPACE_SESSION_STATE,
      expandedFolders: [],
      tabs: [],
    };
    for (const listener of workspaceChangeListeners) {
      listener({ rootPath: snapshot.rootPath, sessionState });
    }
  };

  const updateSettings = async (
    patch: Partial<WorkspaceSettings>,
  ): Promise<void> => {
    const current = settings();
    const next: WorkspaceSettings = {
      ...current,
      ...patch,
      shortcuts: patch.shortcuts
        ? { ...current.shortcuts, ...patch.shortcuts }
        : current.shortcuts,
    };
    setSettings(next);
    if (next.autoSave === "off") {
      clearAllAutoSaveTimers();
    }
    if (!rootPath()) return;
    const hadConfigDir = folders().includes(".celestite");
    try {
      await window.celestite.saveWorkspaceSettings(next);
      if (!hadConfigDir) {
        void loadFolder("", true);
        void refreshGitStatus();
      }
    } catch (err) {
      console.error("Failed to save workspace settings:", err);
    }
  };

  const initialize = async () => {
    try {
      const result = await window.celestite.getInitialWorkspace();
      setRecentWorkspaces(result.recent);
      if (result.workspace) {
        applyWorkspaceSnapshot(result.workspace);
      }
    } finally {
      setInitialized(true);
    }
  };

  const pickWorkspaceFolder = async (): Promise<boolean> => {
    const snapshot = await window.celestite.pickWorkspaceFolder();
    if (!snapshot) return false;
    applyWorkspaceSnapshot(snapshot);
    return true;
  };

  const openWorkspace = async (dirPath: string): Promise<boolean> => {
    const snapshot = await window.celestite.openWorkspace(dirPath);
    if (!snapshot) return false;
    applyWorkspaceSnapshot(snapshot);
    return true;
  };

  const removeRecentWorkspace = async (dirPath: string): Promise<void> => {
    const updated = await window.celestite.removeRecentWorkspace(dirPath);
    setRecentWorkspaces(updated);
  };

  const refreshFromDisk = async (): Promise<void> => {
    if (!rootPath()) return;
    const dirsToRefresh = [
      "",
      ...Object.entries(expandedFolders())
        .filter(([, isOpen]) => isOpen)
        .map(([dir]) => dir),
    ];
    await Promise.all([
      ...dirsToRefresh.map((dir) => loadFolder(dir, true)),
      refreshGitStatus(),
    ]);
  };

  const ensureDocumentLoaded = async (docId: string): Promise<void> => {
    const doc = getDocument(docId);
    if (!doc || doc.loaded) return;

    const inflight = inflightFileLoads.get(docId);
    if (inflight) return inflight;

    const relPath = getDocPath(doc);
    const task = window.celestite
      .readFile(relPath)
      .then((content) => {
        setDocuments((draft) => {
          const target = draft.find((d) => d.id === docId);
          if (target && !target.loaded) {
            target.savedContent = content;
            target.content = content;
            target.loaded = true;
          }
        });
      })
      .catch((err) => {
        console.error("Failed to read file:", relPath, err);
      })
      .finally(() => {
        inflightFileLoads.delete(docId);
      });

    inflightFileLoads.set(docId, task);
    return task;
  };

  const hasFileCollision = (
    folder: string,
    name: string,
    ignoreDocId?: string,
  ): boolean => {
    const targetPath = folder ? `${folder}/${name}` : name;
    return (
      documents.some(
        (d) =>
          d.id !== ignoreDocId &&
          d.folder === folder &&
          sameFsName(d.name, name),
      ) || folders().some((f) => sameFsName(f, targetPath))
    );
  };

  const hasFolderCollision = (path: string, ignorePath?: string): boolean =>
    folders().some((f) => f !== ignorePath && sameFsName(f, path)) ||
    documents.some((d) => sameFsName(getDocPath(d), path));

  const expandAncestors = (folderPath: string) => {
    if (!folderPath) return;
    const parts = folderPath.split("/").filter(Boolean);
    const toLoad: string[] = [];
    setExpandedFolders((prev) => {
      const next = { ...prev };
      let acc = "";
      for (const part of parts) {
        acc = acc ? `${acc}/${part}` : part;
        next[acc] = true;
        toLoad.push(acc);
      }
      return next;
    });
    for (const dir of toLoad) {
      void loadFolder(dir);
    }
  };

  const createFile = async (
    folder: string,
    rawName: string,
  ): Promise<string | null> => {
    if (!rootPath()) return null;
    const cleaned = normalizeName(rawName);
    if (!isValidSegment(cleaned)) return null;

    const name = cleaned.includes(".") ? cleaned : `${cleaned}.md`;
    if (hasFileCollision(folder, name)) return null;

    const relPath = folder ? `${folder}/${name}` : name;
    try {
      await window.celestite.createFile(relPath);
    } catch {
      return null;
    }

    const id = `doc-${docSeq++}`;
    const newDoc: NoteDocument = {
      id,
      name,
      folder,
      loaded: true,
      savedContent: "",
      content: "",
    };

    if (folder && !folders().includes(folder)) {
      setFolders((prev) => [...prev, folder]);
    }
    setDocuments((draft) => {
      draft.push(newDoc);
    });
    expandAncestors(folder);
    void refreshGitStatus();
    return id;
  };

  const createFolder = async (
    parentFolder: string,
    rawName: string,
  ): Promise<boolean> => {
    if (!rootPath()) return false;
    const cleaned = normalizeName(rawName);
    if (!isValidSegment(cleaned)) return false;

    const nextPath = parentFolder ? `${parentFolder}/${cleaned}` : cleaned;
    if (hasFolderCollision(nextPath)) return false;

    try {
      await window.celestite.createFolder(nextPath);
    } catch {
      return false;
    }

    setFolders((prev) => [...prev, nextPath]);
    loadedFolders.add(nextPath);
    expandAncestors(nextPath);
    void refreshGitStatus();
    return true;
  };

  const renameFile = async (
    docId: string,
    rawName: string,
  ): Promise<boolean> => {
    if (!rootPath()) return false;
    const target = documents.find((d) => d.id === docId);
    if (!target) return false;

    const cleaned = normalizeName(rawName);
    if (!isValidSegment(cleaned)) return false;
    if (cleaned === target.name) return true;
    if (hasFileCollision(target.folder, cleaned, docId)) return false;

    const oldPath = getDocPath(target);
    const newPath = target.folder ? `${target.folder}/${cleaned}` : cleaned;

    try {
      await window.celestite.renameEntry(oldPath, newPath);
    } catch {
      return false;
    }

    setDocuments((draft) => {
      const doc = draft.find((d) => d.id === docId);
      if (doc) doc.name = cleaned;
    });
    void refreshGitStatus();
    return true;
  };

  const rewriteFolderPrefix = (oldPath: string, newPath: string) => {
    const prefix = `${oldPath}/`;
    const rewrite = (path: string): string => {
      if (path === oldPath) return newPath;
      if (path.startsWith(prefix)) {
        return `${newPath}/${path.slice(prefix.length)}`;
      }
      return path;
    };

    setFolders((prev) => prev.map(rewrite));
    setDocuments((draft) => {
      for (const doc of draft) {
        if (doc.folder === oldPath || doc.folder.startsWith(prefix)) {
          doc.folder = rewrite(doc.folder);
        }
      }
    });
    setExpandedFolders((prev) => {
      const next: Record<string, boolean> = {};
      for (const [key, val] of Object.entries(prev)) {
        next[rewrite(key)] = val;
      }
      return next;
    });

    const nextLoaded = Array.from(loadedFolders).map(rewrite);
    loadedFolders.clear();
    for (const item of nextLoaded) loadedFolders.add(item);
  };

  const renameFolder = async (
    oldPath: string,
    rawName: string,
  ): Promise<boolean> => {
    if (!rootPath()) return false;
    const cleaned = normalizeName(rawName);
    if (!isValidSegment(cleaned)) return false;

    const parent = getParentFolder(oldPath);
    const newPath = parent ? `${parent}/${cleaned}` : cleaned;
    if (newPath === oldPath) return true;
    if (hasFolderCollision(newPath, oldPath)) return false;

    try {
      await window.celestite.renameEntry(oldPath, newPath);
    } catch {
      return false;
    }

    rewriteFolderPrefix(oldPath, newPath);
    void refreshGitStatus();
    return true;
  };

  const deleteFile = async (docId: string): Promise<string[]> => {
    if (!rootPath()) return [];
    const target = documents.find((d) => d.id === docId);
    if (!target) return [];

    try {
      await window.celestite.deleteEntry(getDocPath(target));
    } catch {
      return [];
    }

    setDocuments((draft) => draft.filter((d) => d.id !== docId));
    void refreshGitStatus();
    return [docId];
  };

  const deleteFolder = async (folderPath: string): Promise<string[]> => {
    if (!rootPath()) return [];
    try {
      await window.celestite.deleteEntry(folderPath);
    } catch {
      return [];
    }

    const removedIds = documents
      .filter((d) => isSameOrDescendant(d.folder, folderPath))
      .map((d) => d.id);

    setDocuments((draft) =>
      draft.filter((d) => !isSameOrDescendant(d.folder, folderPath)),
    );
    setFolders((prev) =>
      prev.filter((f) => !isSameOrDescendant(f, folderPath)),
    );
    setExpandedFolders((prev) => {
      const next: Record<string, boolean> = {};
      for (const [key, val] of Object.entries(prev)) {
        if (!isSameOrDescendant(key, folderPath)) next[key] = val;
      }
      return next;
    });
    for (const lf of Array.from(loadedFolders)) {
      if (isSameOrDescendant(lf, folderPath)) loadedFolders.delete(lf);
    }
    void refreshGitStatus();
    return removedIds;
  };

  const canMoveItem = (drag: DragPayload, targetFolder: string): boolean => {
    if (drag.kind === "file") {
      const doc = documents.find((d) => d.id === drag.docId);
      if (!doc) return false;
      if (doc.folder === targetFolder) return false;
      if (hasFileCollision(targetFolder, doc.name, doc.id)) return false;
      return true;
    }

    const oldPath = drag.path;
    if (isSameOrDescendant(targetFolder, oldPath)) {
      return false;
    }
    if (getParentFolder(oldPath) === targetFolder) return false;

    const folderName = getBaseName(oldPath);
    const newPath = targetFolder ? `${targetFolder}/${folderName}` : folderName;
    if (hasFolderCollision(newPath, oldPath)) return false;
    return true;
  };

  const moveItem = async (
    drag: DragPayload,
    targetFolder: string,
  ): Promise<boolean> => {
    if (!rootPath() || !canMoveItem(drag, targetFolder)) return false;

    if (drag.kind === "file") {
      const doc = documents.find((d) => d.id === drag.docId);
      if (!doc) return false;
      const oldPath = getDocPath(doc);
      const newPath = targetFolder ? `${targetFolder}/${doc.name}` : doc.name;
      try {
        await window.celestite.renameEntry(oldPath, newPath);
      } catch {
        return false;
      }
      setDocuments((draft) => {
        const target = draft.find((d) => d.id === drag.docId);
        if (target) target.folder = targetFolder;
      });
      expandAncestors(targetFolder);
      void refreshGitStatus();
      return true;
    }

    const oldPath = drag.path;
    const folderName = getBaseName(oldPath);
    const newPath = targetFolder ? `${targetFolder}/${folderName}` : folderName;
    try {
      await window.celestite.renameEntry(oldPath, newPath);
    } catch {
      return false;
    }

    rewriteFolderPrefix(oldPath, newPath);
    expandAncestors(targetFolder);
    void refreshGitStatus();
    return true;
  };

  const deduplicateDragItems = (
    items: readonly DragPayload[],
  ): DragPayload[] => {
    const selectedFolderPaths = items
      .filter(
        (item): item is { kind: "folder"; path: string } =>
          item.kind === "folder",
      )
      .map((item) => item.path);

    const uniqueFolders = Array.from(new Set(selectedFolderPaths)).filter(
      (folderPath) =>
        !selectedFolderPaths.some(
          (other) => other !== folderPath && folderPath.startsWith(`${other}/`),
        ),
    );

    const seenDocIds = new Set<string>();
    const result: DragPayload[] = uniqueFolders.map((path) => ({
      kind: "folder",
      path,
    }));

    for (const item of items) {
      if (item.kind !== "file") continue;
      if (seenDocIds.has(item.docId)) continue;
      const doc = getDocument(item.docId);
      if (!doc) continue;
      if (
        uniqueFolders.some((folderPath) =>
          isSameOrDescendant(doc.folder, folderPath),
        )
      ) {
        continue;
      }
      seenDocIds.add(item.docId);
      result.push(item);
    }

    return result;
  };

  const canMoveItems = (
    items: readonly DragPayload[],
    targetFolder: string,
  ): boolean => {
    const topLevel = deduplicateDragItems(items);
    if (topLevel.length === 0) return false;

    for (const item of topLevel) {
      if (
        item.kind === "folder" &&
        isSameOrDescendant(targetFolder, item.path)
      ) {
        return false;
      }
    }

    return topLevel.some((item) => canMoveItem(item, targetFolder));
  };

  const moveItems = async (
    items: readonly DragPayload[],
    targetFolder: string,
  ): Promise<boolean> => {
    if (!rootPath() || !canMoveItems(items, targetFolder)) return false;
    const topLevel = deduplicateDragItems(items);
    let movedAny = false;
    for (const item of topLevel) {
      if (!canMoveItem(item, targetFolder)) continue;
      const ok = await moveItem(item, targetFolder);
      if (ok) movedAny = true;
    }
    return movedAny;
  };

  const deleteItems = async (
    items: readonly DragPayload[],
  ): Promise<string[]> => {
    if (!rootPath()) return [];
    const topLevel = deduplicateDragItems(items);
    const removedIds: string[] = [];
    for (const item of topLevel) {
      if (item.kind === "folder") {
        const ids = await deleteFolder(item.path);
        removedIds.push(...ids);
      } else {
        const ids = await deleteFile(item.docId);
        removedIds.push(...ids);
      }
    }
    return removedIds;
  };

  const updateContent = (docId: string, content: string) => {
    setDocuments((draft) => {
      const target = draft.find((d) => d.id === docId);
      if (target) target.content = content;
    });
    for (const listener of editedDocListeners) {
      listener(docId);
    }
    const currentSettings = settings();
    if (currentSettings.autoSave === "afterDelay") {
      clearAutoSaveTimer(docId);
      const timer = setTimeout(() => {
        autoSaveTimers.delete(docId);
        void saveDocument(docId);
      }, currentSettings.autoSaveDelayMs);
      autoSaveTimers.set(docId, timer);
    }
  };

  const discardDocument = (docId: string) => {
    clearAutoSaveTimer(docId);
    setDocuments((draft) => {
      const target = draft.find((d) => d.id === docId);
      if (target && target.loaded) {
        target.content = target.savedContent;
      }
    });
  };

  const saveDocument = async (docId: string): Promise<boolean> => {
    clearAutoSaveTimer(docId);
    const doc = getDocument(docId);
    if (!doc || !doc.loaded || !rootPath()) return false;
    const contentToSave = doc.content;
    try {
      await window.celestite.writeFile(getDocPath(doc), contentToSave);
    } catch (err) {
      console.error("Failed to save file:", getDocPath(doc), err);
      return false;
    }
    setDocuments((draft) => {
      const target = draft.find((d) => d.id === docId);
      if (target) target.savedContent = contentToSave;
    });
    void refreshGitStatus();
    return true;
  };

  const saveAllDirtyDocuments = async (): Promise<boolean> => {
    const dirty = getDirtyDocuments();
    const results = await Promise.all(dirty.map((d) => saveDocument(d.id)));
    return results.every(Boolean);
  };

  const toggleFolder = (folderPath: string) => {
    const willExpand = !expandedFolders()[folderPath];
    setExpandedFolders((prev) => ({
      ...prev,
      [folderPath]: willExpand,
    }));
    if (willExpand) {
      void loadFolder(folderPath);
    }
  };

  const collapseAllFolders = () => {
    setExpandedFolders({});
  };

  const getExpandedFolderPaths = (): string[] =>
    Object.entries(expandedFolders())
      .filter(([, isOpen]) => isOpen)
      .map(([dir]) => dir);

  /**
   * Lazily loads all ancestor/target folders required to restore expanded
   * folders and previously opened tabs, walking level-by-level so deleted
   * folders are skipped cleanly.
   */
  const restoreExpandedAndPreload = async (
    expanded: readonly string[],
    extraFoldersToLoad: readonly string[],
  ): Promise<boolean> => {
    const expectedRoot = rootPath();
    if (!expectedRoot) return false;

    const byDepth = new Map<number, Set<string>>();
    const addWithAncestors = (folderPath: string) => {
      const parts = folderPath.split("/").filter(Boolean);
      let acc = "";
      for (let i = 0; i < parts.length; i++) {
        acc = acc ? `${acc}/${parts[i]}` : parts[i];
        const depth = i + 1;
        let bucket = byDepth.get(depth);
        if (!bucket) {
          bucket = new Set<string>();
          byDepth.set(depth, bucket);
        }
        bucket.add(acc);
      }
    };

    for (const dir of expanded) addWithAncestors(dir);
    for (const dir of extraFoldersToLoad) addWithAncestors(dir);

    const depths = Array.from(byDepth.keys()).sort((a, b) => a - b);
    for (const depth of depths) {
      if (rootPath() !== expectedRoot) return false;
      const existing = new Set(folders());
      const targets = Array.from(byDepth.get(depth) ?? []).filter((dir) =>
        existing.has(dir),
      );
      if (targets.length === 0) continue;
      await Promise.all(targets.map((dir) => loadFolder(dir)));
    }

    if (rootPath() !== expectedRoot) return false;

    const existingFolders = new Set(folders());
    const nextExpanded: Record<string, boolean> = {};
    for (const dir of expanded) {
      if (existingFolders.has(dir)) {
        nextExpanded[dir] = true;
      }
    }
    setExpandedFolders(nextExpanded);
    return true;
  };

  const cycleTheme = () => {
    const current = settings().theme;
    const next =
      current === "system" ? "light" : current === "light" ? "dark" : "system";
    void updateSettings({ theme: next });
  };

  return {
    rootPath,
    workspaceName,
    workspaceDisplayPath,
    recentWorkspaces,
    gitStatus,
    getGitStatus,
    settings,
    updateSettings,
    initialized,
    folders,
    documents,
    fileTree,
    expandedFolders,
    themeMode,
    initialize,
    pickWorkspaceFolder,
    openWorkspace,
    removeRecentWorkspace,
    refreshFromDisk,
    refreshGitStatus,
    loadFolder,
    ensureDocumentLoaded,
    onWorkspaceSwitched,
    onDocsRemoved,
    onDocEdited,
    getDocument,
    getDirtyDocuments,
    createFile,
    createFolder,
    renameFile,
    renameFolder,
    deleteFile,
    deleteFolder,
    deleteItems,
    canMoveItem,
    canMoveItems,
    moveItem,
    moveItems,
    updateContent,
    discardDocument,
    saveDocument,
    saveAllDirtyDocuments,
    toggleFolder,
    collapseAllFolders,
    getExpandedFolderPaths,
    restoreExpandedAndPreload,
    expandAncestors,
    cycleTheme,
  };
}

export type WorkspaceState = ReturnType<typeof createWorkspaceState>;
