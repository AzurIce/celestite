import type { ChangeSet } from "@codemirror/state";
import {
  createMemo,
  createSignal,
  createStore,
  flush,
  getOwner,
  onCleanup,
} from "solid-js";
import {
  createGitStatusIndex,
  EMPTY_GIT_STATUS,
  sameGitStatusSnapshot,
} from "../../../shared/gitStatus";
import {
  DEFAULT_SHORTCUTS,
  DEFAULT_WORKSPACE_SETTINGS,
  EMPTY_WORKSPACE_SESSION_STATE,
  type GitFileStatus,
  type GitStatusSnapshot,
  type PickVaultIconResult,
  type RecentWorkspace,
  type ScopeViewMode,
  type VaultAppearance,
  type VaultRailItem,
  type VaultScope,
  type WorkspaceChangeEvent,
  type WorkspaceEntry,
  type WorkspaceSessionState,
  type WorkspaceSettings,
  type WorkspaceSnapshot,
} from "../../../shared/ipc";
import {
  getVaultDisplayName,
  normalizeVaultRailItems,
} from "../../../shared/vaultRail";
import { getLspClient } from "../lsp/client";
import { parseNotistVirtualUri } from "../lsp/virtualUri";
import {
  isExternalNotistWatchPath,
  isNotistDependencyPath,
} from "../notist/protocol";
import { getNotistClient } from "../notist/client";
import { getTransport, isRemoteFileConflictError } from "../transport";
import type { DragPayload, NoteDocument, TreeFolder, TreeNode } from "../types";
import {
  decideDraftRestore,
  getUnsavedDraft,
  hasUnsavedDraft as hasStoredUnsavedDraft,
  removeUnsavedDraft,
  removeUnsavedDraftsUnderFolder,
  renameUnsavedDraft,
  renameUnsavedDraftsUnderFolder,
  syncLoadedDocumentDrafts,
  type DraftStorageLike,
} from "./draftStorage";
import {
  buildPrioritizedWatchedDirs,
  decideExternalReconcile,
  evaluateAutomaticReloadSafety,
  isDocPathAffectedByEvent,
  isFileNotFoundError,
  type ExternalReloadGuard,
} from "./externalSync";

export interface ResolvedScope extends VaultScope {
  isRoot: boolean;
}

export interface DocChangeBroadcast {
  docId: string;
  sourceTabId?: string;
  changes?: ChangeSet;
  content: string;
  /** True when the change originated from an external disk reload rather than a user edit. */
  externalReload?: boolean;
  /** True for explicit user-initiated reloads/discards that bypass automatic-reload guards. */
  force?: boolean;
  /** Expected clean editor text before applying an automatic external reload. */
  expectedPrevContent?: string;
}

export interface UpdateContentOptions {
  sourceTabId?: string;
  changes?: ChangeSet;
}

export interface ScopeTreeNode {
  scope: ResolvedScope;
  /** Parent scope ID ("root" for top-level custom scopes under All, null for All itself) */
  parentId: string | null;
  /** Path relative to the parent scope node (e.g. "scopes/ai" under All, "ai" under scopes) */
  relativePath: string;
  children: ScopeTreeNode[];
}

function buildScopeTree(scopes: readonly ResolvedScope[]): ScopeTreeNode[] {
  const rootScope = scopes.find((s) => s.isRoot);
  const custom = scopes.filter((s) => !s.isRoot);
  const nodeMap = new Map<string, ScopeTreeNode>();

  for (const scope of custom) {
    nodeMap.set(scope.id, {
      scope,
      parentId: rootScope ? rootScope.id : null,
      relativePath: scope.path,
      children: [],
    });
  }

  const rootChildren: ScopeTreeNode[] = [];

  for (const scope of custom) {
    let bestParent: ResolvedScope | null = null;
    for (const candidate of custom) {
      if (candidate.id === scope.id) continue;
      if (
        scope.path.startsWith(`${candidate.path}/`) &&
        (!bestParent || candidate.path.length > bestParent.path.length)
      ) {
        bestParent = candidate;
      }
    }

    const node = nodeMap.get(scope.id)!;
    if (bestParent) {
      node.parentId = bestParent.id;
      node.relativePath = scope.path.slice(bestParent.path.length + 1);
      nodeMap.get(bestParent.id)?.children.push(node);
    } else {
      rootChildren.push(node);
    }
  }

  if (rootScope) {
    return [
      {
        scope: rootScope,
        parentId: null,
        relativePath: "",
        children: rootChildren,
      },
    ];
  }

  return rootChildren;
}

export function normalizeScopePath(raw: string): string {
  const trimmed = raw
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\/+|\/+$/g, "");
  if (!trimmed) return "";
  const parts = trimmed.split("/");
  if (parts.some((seg) => !seg || seg === "." || seg === "..")) return "";
  return parts.join("/");
}

function findFolderNode(
  nodes: readonly TreeNode[],
  targetPath: string,
): TreeFolder | null {
  for (const node of nodes) {
    if (node.kind !== "folder") continue;
    if (node.path === targetPath) return node;
    if (targetPath.startsWith(`${node.path}/`)) {
      return findFolderNode(node.children, targetPath);
    }
  }
  return null;
}

export interface WorkspacePathRenameEvent {
  oldPath: string;
  newPath: string;
  isFolder: boolean;
}

export interface WorkspacePathDeleteEvent {
  path: string;
  isFolder: boolean;
}

export function getDocPath(doc: NoteDocument): string {
  return doc.folder ? `${doc.folder}/${doc.name}` : doc.name;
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
  if (doc.readOnly || doc.virtualUri) return false;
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

export function buildTree(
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
    if (doc.virtualUri || doc.deletedOnDisk) continue;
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

export interface CreateWorkspaceStateOptions {
  /** Override backing storage for unsaved draft persistence (defaults to window.sessionStorage). */
  draftStorage?: DraftStorageLike | null;
  /** Debounce delay (ms) for persisting dirty drafts during typing. */
  draftPersistDelayMs?: number;
}

const activeDraftFlushers = new Set<() => void>();

if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    for (const flushDrafts of activeDraftFlushers) {
      flushDrafts();
    }
  });
}

export function createWorkspaceState(options?: CreateWorkspaceStateOptions) {
  const draftStorage = options?.draftStorage;
  const draftPersistDelayMs = options?.draftPersistDelayMs ?? 200;
  const [rootPath, setRootPath] = createSignal<string | null>(null);
  const [workspaceName, setWorkspaceName] = createSignal<string>("");
  const [workspaceDisplayPath, setWorkspaceDisplayPath] =
    createSignal<string>("");
  const [recentWorkspaces, setRecentWorkspaces] = createSignal<
    RecentWorkspace[]
  >([]);
  const [vaultRailItems, setVaultRailItems] = createSignal<VaultRailItem[]>([]);
  const [gitStatus, setGitStatus] =
    createSignal<GitStatusSnapshot>(EMPTY_GIT_STATUS);
  const [settings, setSettings] = createSignal<WorkspaceSettings>({
    ...DEFAULT_WORKSPACE_SETTINGS,
    shortcuts: { ...DEFAULT_SHORTCUTS },
    scopes: [],
  });
  const [initialized, setInitialized] = createSignal(false);

  const [folders, setFolders] = createSignal<string[]>([]);
  const [documents, setDocuments] = createStore<NoteDocument[]>([]);
  const [expandedFolders, setExpandedFolders] = createSignal<
    Record<string, boolean>
  >({});
  const [activeScopePath, setActiveScopePath] = createSignal<string>("");
  const [scopeViewMode, setScopeViewMode] =
    createSignal<ScopeViewMode>("pills");
  const [scopeTreeCollapsed, setScopeTreeCollapsed] =
    createSignal<boolean>(false);
  const [dirLoadTick, setDirLoadTick] = createSignal(0);

  let docSeq = 1;
  const loadedFolders = new Set<string>();
  const inflightDirLoads = new Map<string, Promise<void>>();
  const inflightFileLoads = new Map<string, Promise<void>>();
  const inflightReconciles = new Map<string, Promise<void>>();
  const pendingReconciles = new Set<string>();
  const inflightSaves = new Map<string, Promise<boolean>>();
  const localEditVersions = new Map<string, number>();
  const externalReloadGuards = new Map<string, Set<ExternalReloadGuard>>();
  const lastKnownMediaStat = new Map<
    string,
    { size: number; mtimeMs: number }
  >();
  let openDocIdsProvider: (() => ReadonlySet<string>) | null = null;
  const autoSaveTimers = new Map<string, ReturnType<typeof setTimeout>>();
  let draftPersistTimer: ReturnType<typeof setTimeout> | null = null;

  const clearDraftPersistTimer = () => {
    if (draftPersistTimer !== null) {
      clearTimeout(draftPersistTimer);
      draftPersistTimer = null;
    }
  };

  const flushUnsavedDraftsNow = () => {
    clearDraftPersistTimer();
    const currentRoot = rootPath();
    if (!currentRoot) return;
    const loadedDocs = documents
      .filter((d) => d.loaded && !d.virtualUri && !d.readOnly)
      .map((d) => ({
        path: getDocPath(d),
        content: d.content,
        savedContent: d.savedContent,
        dirty: isDocDirty(d),
      }));
    syncLoadedDocumentDrafts(currentRoot, loadedDocs, draftStorage);
  };

  const scheduleDraftPersist = () => {
    clearDraftPersistTimer();
    draftPersistTimer = setTimeout(() => {
      draftPersistTimer = null;
      flushUnsavedDraftsNow();
    }, draftPersistDelayMs);
  };

  const hasUnsavedDraft = (relPath: string): boolean => {
    const currentRoot = rootPath();
    if (!currentRoot || !relPath) return false;
    return hasStoredUnsavedDraft(currentRoot, relPath, draftStorage);
  };

  activeDraftFlushers.add(flushUnsavedDraftsNow);
  if (getOwner()) {
    onCleanup(() => {
      clearDraftPersistTimer();
      clearAllAutoSaveTimers();
      activeDraftFlushers.delete(flushUnsavedDraftsNow);
    });
  }

  const registerExternalReloadGuard = (
    docId: string,
    guard: ExternalReloadGuard,
  ): (() => void) => {
    let bucket = externalReloadGuards.get(docId);
    if (!bucket) {
      bucket = new Set();
      externalReloadGuards.set(docId, bucket);
    }
    bucket.add(guard);
    return () => {
      const current = externalReloadGuards.get(docId);
      if (!current) return;
      current.delete(guard);
      if (current.size === 0) {
        externalReloadGuards.delete(docId);
      }
    };
  };

  const markExternalReloadConflict = (
    docId: string,
    diskContent: string,
    localContent?: string,
  ): void => {
    clearAutoSaveTimer(docId);
    setDocuments((draft) => {
      const target = draft.find((d) => d.id === docId);
      if (!target || target.virtualUri) return;
      if (localContent !== undefined && localContent !== target.content) {
        target.content = localContent;
      }
      target.externalConflictContent = diskContent;
      target.deletedOnDisk = false;
    });
    scheduleDraftPersist();
  };

  const setOpenDocIdsProvider = (provider: () => ReadonlySet<string>) => {
    openDocIdsProvider = provider;
  };

  const isDocOpenInTab = (docId: string): boolean =>
    Boolean(openDocIdsProvider?.().has(docId));
  const workspaceChangeListeners = new Set<
    (payload: { rootPath: string; sessionState: WorkspaceSessionState }) => void
  >();
  const workspaceCloseListeners = new Set<() => void>();
  const removedDocsListeners = new Set<(docIds: string[]) => void>();
  const pathsRenamedListeners = new Set<
    (event: WorkspacePathRenameEvent) => void
  >();
  const pathsDeletedListeners = new Set<
    (event: WorkspacePathDeleteEvent) => void
  >();
  const editedDocListeners = new Set<(docId: string) => void>();
  const docContentChangeListeners = new Set<
    (event: DocChangeBroadcast) => void
  >();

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

  const onWorkspaceClosed = (listener: () => void) => {
    workspaceCloseListeners.add(listener);
    return () => workspaceCloseListeners.delete(listener);
  };

  const onDocsRemoved = (listener: (docIds: string[]) => void) => {
    removedDocsListeners.add(listener);
    return () => removedDocsListeners.delete(listener);
  };

  const onPathsRenamed = (
    listener: (event: WorkspacePathRenameEvent) => void,
  ) => {
    pathsRenamedListeners.add(listener);
    return () => pathsRenamedListeners.delete(listener);
  };

  const onPathsDeleted = (
    listener: (event: WorkspacePathDeleteEvent) => void,
  ) => {
    pathsDeletedListeners.add(listener);
    return () => pathsDeletedListeners.delete(listener);
  };

  const onDocEdited = (listener: (docId: string) => void) => {
    editedDocListeners.add(listener);
    return () => editedDocListeners.delete(listener);
  };

  const onDocContentChanged = (
    listener: (event: DocChangeBroadcast) => void,
  ) => {
    docContentChangeListeners.add(listener);
    return () => {
      docContentChangeListeners.delete(listener);
    };
  };

  const fileTree = createMemo<TreeNode[]>(() =>
    buildTree(folders(), documents, settings().showHiddenFiles),
  );

  const scopes = createMemo<ResolvedScope[]>(() => [
    { id: "root", name: "All", path: "", isRoot: true },
    ...(settings().scopes ?? []).map((s) => ({ ...s, isRoot: false })),
  ]);

  const scopeTree = createMemo<ScopeTreeNode[]>(() => buildScopeTree(scopes()));

  const activeScope = createMemo<ResolvedScope>(() => {
    const currentPath = activeScopePath();
    if (!currentPath) return scopes()[0];
    return scopes().find((s) => s.path === currentPath) ?? scopes()[0];
  });

  const scopedFileTree = createMemo<TreeNode[]>(() => {
    const scopePath = activeScopePath();
    if (!scopePath) return fileTree();
    const folderNode = findFolderNode(fileTree(), scopePath);
    return folderNode ? folderNode.children : [];
  });

  const findScopeByPath = (folderPath: string): VaultScope | undefined => {
    const normalized = normalizeScopePath(folderPath);
    if (!normalized) return undefined;
    return (settings().scopes ?? []).find((s) => s.path === normalized);
  };

  const getDocument = (docId: string): NoteDocument | undefined =>
    documents.find((d) => d.id === docId);

  const getDirtyDocuments = (): NoteDocument[] =>
    documents.filter((d) => isDocDirty(d));

  const gitStatusIndex = createMemo(() => createGitStatusIndex(gitStatus()));

  const getGitStatus = (relPath: string): GitFileStatus | undefined => {
    if (!settings().showGitStatus) return undefined;
    return gitStatusIndex().get(relPath);
  };

  let gitRefreshInflight: Promise<void> | null = null;
  let gitRefreshPending = false;

  const refreshGitStatus = async (): Promise<void> => {
    const expectedRoot = rootPath();
    if (!expectedRoot) return;
    if (gitRefreshInflight) {
      gitRefreshPending = true;
      return gitRefreshInflight;
    }

    const run = (async () => {
      do {
        gitRefreshPending = false;
        const activeRoot = rootPath();
        if (!activeRoot) break;
        try {
          const next = await getTransport().getGitStatus();
          if (rootPath() === activeRoot) {
            setGitStatus((prev) =>
              sameGitStatusSnapshot(prev, next) ? prev : next,
            );
          }
        } catch {
          // Ignore transient git errors (e.g. index.lock during external git command)
        }
      } while (gitRefreshPending && rootPath() !== null);
    })().finally(() => {
      gitRefreshInflight = null;
    });

    gitRefreshInflight = run;
    return run;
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
      let addedFolder = false;
      for (const f of nextDirectFolders) {
        if (!existingSet.has(f)) {
          filtered.push(f);
          addedFolder = true;
        }
      }
      if (removedFolders.length === 0 && !addedFolder) {
        return prev;
      }
      return filtered;
    });

    const existingDirectDocsByPath = new Map<string, NoteDocument>();
    const removedDocIds: string[] = [];
    const removedDocIdSet = new Set<string>();
    const markedDeletedDocIds = new Set<string>();
    const restoredDocIds = new Set<string>();

    for (const doc of documents) {
      if (doc.virtualUri) continue;
      if (
        removedFolders.length > 0 &&
        removedFolders.some((rf) => isSameOrDescendant(doc.folder, rf))
      ) {
        if (isDocOpenInTab(doc.id)) {
          markedDeletedDocIds.add(doc.id);
          clearAutoSaveTimer(doc.id);
        } else {
          removedDocIds.push(doc.id);
          removedDocIdSet.add(doc.id);
        }
        continue;
      }

      if (doc.folder === parentFolder) {
        const docPath = getDocPath(doc);
        if (nextDirectFiles.has(docPath)) {
          existingDirectDocsByPath.set(docPath, doc);
          if (doc.deletedOnDisk) {
            restoredDocIds.add(doc.id);
          }
        } else if (isDocOpenInTab(doc.id)) {
          if (!doc.deletedOnDisk) {
            markedDeletedDocIds.add(doc.id);
          }
          clearAutoSaveTimer(doc.id);
        } else {
          removedDocIds.push(doc.id);
          removedDocIdSet.add(doc.id);
        }
      }
    }

    const addedDocs: NoteDocument[] = [];
    for (const [filePath, entry] of nextDirectFiles) {
      if (!existingDirectDocsByPath.has(filePath)) {
        addedDocs.push({
          id: `doc-${docSeq++}`,
          name: entry.name,
          folder: entry.folder,
          loaded: false,
          savedContent: "",
          content: "",
        });
      }
    }

    if (
      removedDocIdSet.size > 0 ||
      addedDocs.length > 0 ||
      markedDeletedDocIds.size > 0 ||
      restoredDocIds.size > 0
    ) {
      setDocuments((draft) => {
        if (removedDocIdSet.size > 0) {
          for (let i = draft.length - 1; i >= 0; i--) {
            if (removedDocIdSet.has(draft[i].id)) {
              draft.splice(i, 1);
            }
          }
        }
        if (markedDeletedDocIds.size > 0 || restoredDocIds.size > 0) {
          for (const item of draft) {
            if (markedDeletedDocIds.has(item.id)) {
              item.deletedOnDisk = true;
              item.externalConflictContent = null;
            } else if (restoredDocIds.has(item.id)) {
              item.deletedOnDisk = false;
            }
          }
        }
        if (addedDocs.length > 0) {
          draft.push(...addedDocs);
        }
      });
    }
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

  const isFolderLoading = (folderPath: string): boolean => {
    dirLoadTick();
    const normalized = normalizeScopePath(folderPath);
    if (!normalized) return inflightDirLoads.has("");
    const parts = normalized.split("/");
    let acc = "";
    for (const part of parts) {
      acc = acc ? `${acc}/${part}` : part;
      if (inflightDirLoads.has(acc)) return true;
    }
    return false;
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
    const task = getTransport()
      .listDir(folderPath)
      .then((entries) => {
        if (rootPath() !== expectedRoot) return;
        mergeDirectoryEntries(folderPath, entries);
      })
      .catch((err) => {
        console.error("Failed to list folder:", folderPath, err);
      })
      .finally(() => {
        if (inflightDirLoads.get(folderPath) === task) {
          inflightDirLoads.delete(folderPath);
          setDirLoadTick((n) => n + 1);
        }
      });

    inflightDirLoads.set(folderPath, task);
    setDirLoadTick((n) => n + 1);
    return task;
  };

  const applyWorkspaceSnapshot = (snapshot: WorkspaceSnapshot) => {
    clearAllAutoSaveTimers();
    clearDraftPersistTimer();
    inflightDirLoads.clear();
    inflightFileLoads.clear();
    inflightReconciles.clear();
    pendingReconciles.clear();
    inflightSaves.clear();
    localEditVersions.clear();
    lastKnownMediaStat.clear();
    loadedFolders.clear();
    loadedFolders.add("");
    setDirLoadTick((n) => n + 1);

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

    const transportMode = getTransport().capabilities.mode;
    const preserveLocalRail =
      transportMode === "desktop-remote" && snapshot.recent.length === 0;
    const effectiveRecent = preserveLocalRail
      ? recentWorkspaces()
      : snapshot.recent;
    const activeRecent = effectiveRecent.find(
      (item) => item.path === snapshot.rootPath,
    );
    setRootPath(snapshot.rootPath);
    setWorkspaceName(
      activeRecent ? getVaultDisplayName(activeRecent) : snapshot.name,
    );
    setWorkspaceDisplayPath(snapshot.displayPath);
    if (!preserveLocalRail) {
      setRecentWorkspaces(snapshot.recent);
      setVaultRailItems(
        normalizeVaultRailItems(snapshot.railItems, snapshot.recent),
      );
    }
    setGitStatus(snapshot.git);
    setSettings({
      ...DEFAULT_WORKSPACE_SETTINGS,
      ...snapshot.settings,
      shortcuts: {
        ...DEFAULT_SHORTCUTS,
        ...snapshot.settings?.shortcuts,
      },
      scopes: snapshot.settings?.scopes ?? [],
      notistComponentsDir: normalizeScopePath(
        snapshot.settings?.notistComponentsDir ?? "",
      ),
    });
    setFolders(rootFolders);
    setDocuments(() => rootDocs);
    setExpandedFolders({});

    const sessionState: WorkspaceSessionState = snapshot.sessionState ?? {
      ...EMPTY_WORKSPACE_SESSION_STATE,
      expandedFolders: [],
      tabs: [],
    };
    const savedScope = normalizeScopePath(sessionState.activeScopePath ?? "");
    const validScope =
      savedScope &&
      (snapshot.settings?.scopes ?? []).some((s) => s.path === savedScope)
        ? savedScope
        : "";
    setActiveScopePath(validScope);
    setScopeViewMode(sessionState.scopeViewMode === "tree" ? "tree" : "pills");
    setScopeTreeCollapsed(Boolean(sessionState.scopeTreeCollapsed));

    // SolidJS 2 defers signal updates until flush; flush before notifying
    // listeners so workspace.rootPath(), folders(), and activeScopePath()
    // immediately reflect the newly opened vault.
    flush();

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
      scopes: patch.scopes ?? current.scopes ?? [],
      notistComponentsDir:
        patch.notistComponentsDir !== undefined
          ? normalizeScopePath(patch.notistComponentsDir)
          : current.notistComponentsDir,
    };
    setSettings(next);
    if (next.autoSave === "off") {
      clearAllAutoSaveTimers();
    }
    if (!rootPath()) return;
    const hadConfigDir = folders().includes(".celestite");
    try {
      await getTransport().saveWorkspaceSettings(next);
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
      const result = await getTransport().getInitialWorkspace();
      setRecentWorkspaces(result.recent);
      setVaultRailItems(
        normalizeVaultRailItems(result.railItems, result.recent),
      );
      if (result.workspace) {
        applyWorkspaceSnapshot(result.workspace);
      }
    } finally {
      setInitialized(true);
    }
  };

  const pickWorkspaceFolder = async (): Promise<boolean> => {
    const snapshot = await getTransport().pickWorkspaceFolder();
    if (!snapshot) return false;
    applyWorkspaceSnapshot(snapshot);
    return true;
  };

  const openWorkspace = async (dirPath: string): Promise<boolean> => {
    const snapshot = await getTransport().openWorkspace(dirPath);
    if (!snapshot) return false;
    applyWorkspaceSnapshot(snapshot);
    return true;
  };

  /**
   * Loads the active workspace from the currently bound remote `HttpWsTransport`
   * while preserving local `recentWorkspaces` and `vaultRailItems` on desktop.
   */
  const loadActiveTransportWorkspace = async (options?: {
    displayNameOverride?: string;
    displayPathOverride?: string;
  }): Promise<boolean> => {
    const result = await getTransport().getInitialWorkspace();
    if (!result.workspace) return false;
    const snapshot: WorkspaceSnapshot = {
      ...result.workspace,
      ...(options?.displayNameOverride
        ? { name: options.displayNameOverride }
        : {}),
      ...(options?.displayPathOverride
        ? { displayPath: options.displayPathOverride }
        : {}),
    };
    applyWorkspaceSnapshot(snapshot);
    return true;
  };

  const applyVaultRailSnapshot = (snapshot: {
    recent: RecentWorkspace[];
    railItems: VaultRailItem[];
  }) => {
    setRecentWorkspaces(snapshot.recent);
    setVaultRailItems(
      normalizeVaultRailItems(snapshot.railItems, snapshot.recent),
    );
    const activeRoot = rootPath();
    if (activeRoot) {
      const activeVault = snapshot.recent.find((v) => v.path === activeRoot);
      if (activeVault) {
        setWorkspaceName(getVaultDisplayName(activeVault));
      }
    }
  };

  const removeRecentWorkspace = async (dirPath: string): Promise<void> => {
    const updated = await getTransport().removeRecentWorkspace(dirPath);
    applyVaultRailSnapshot(updated);
  };

  const updateVaultAppearance = async (
    dirPath: string,
    appearance: VaultAppearance,
  ): Promise<void> => {
    // Optimistically update local recentWorkspaces for instant UI feedback
    setRecentWorkspaces((prev) =>
      prev.map((item) => {
        if (item.path !== dirPath) return item;
        const next: RecentWorkspace = {
          path: item.path,
          name: item.name,
          displayPath: item.displayPath,
          lastOpenedAt: item.lastOpenedAt,
          autoIconDataUrl: item.autoIconDataUrl,
          ...(appearance.icon?.kind === "image" &&
          item.icon?.kind === "image" &&
          appearance.icon.path === item.icon.path
            ? { customIconDataUrl: item.customIconDataUrl }
            : {}),
          ...appearance,
        };
        return next;
      }),
    );
    if (dirPath === rootPath()) {
      const current = recentWorkspaces().find((v) => v.path === dirPath);
      if (current) {
        setWorkspaceName(
          getVaultDisplayName({ name: current.name, alias: appearance.alias }),
        );
      }
    }
    try {
      const updated = await getTransport().updateVaultAppearance(
        dirPath,
        appearance,
      );
      applyVaultRailSnapshot(updated);
    } catch (err) {
      console.error("Failed to update vault appearance:", err);
    }
  };

  const saveVaultRailItems = async (
    nextItems: VaultRailItem[],
  ): Promise<void> => {
    const normalized = normalizeVaultRailItems(nextItems, recentWorkspaces());
    setVaultRailItems(normalized);
    try {
      const updated = await getTransport().saveVaultRailItems(normalized);
      applyVaultRailSnapshot(updated);
    } catch (err) {
      console.error("Failed to save vault rail items:", err);
    }
  };

  const pickVaultIconImage = async (): Promise<PickVaultIconResult> => {
    return getTransport().pickVaultIconImage();
  };

  const closeWorkspace = async (): Promise<void> => {
    clearAllAutoSaveTimers();
    clearDraftPersistTimer();
    inflightDirLoads.clear();
    inflightFileLoads.clear();
    inflightReconciles.clear();
    pendingReconciles.clear();
    inflightSaves.clear();
    localEditVersions.clear();
    lastKnownMediaStat.clear();
    loadedFolders.clear();
    setDirLoadTick((n) => n + 1);
    await getTransport().closeWorkspace();
    setRootPath(null);
    setWorkspaceName("");
    setWorkspaceDisplayPath("");
    setGitStatus(EMPTY_GIT_STATUS);
    setFolders([]);
    setDocuments(() => []);
    setExpandedFolders({});
    setActiveScopePath("");
    setScopeViewMode("pills");
    setScopeTreeCollapsed(false);
    for (const listener of workspaceCloseListeners) {
      listener();
    }
  };

  const preloadFolderChain = async (folderPath: string): Promise<void> => {
    const normalized = normalizeScopePath(folderPath);
    if (!normalized || !rootPath()) return;
    const expectedRoot = rootPath();
    const parts = normalized.split("/");
    let acc = "";
    for (const part of parts) {
      if (rootPath() !== expectedRoot) return;
      acc = acc ? `${acc}/${part}` : part;
      await loadFolder(acc);
    }
  };

  const setActiveScope = (scopePath: string) => {
    const normalized = normalizeScopePath(scopePath);
    setActiveScopePath(normalized);
    if (normalized) {
      void preloadFolderChain(normalized);
    }
  };

  const addScope = async (
    rawFolderPath: string,
    customName?: string,
    activate = true,
  ): Promise<string | null> => {
    if (!rootPath()) return null;
    const normalized = normalizeScopePath(rawFolderPath);
    if (!normalized) return null;

    const currentScopes = settings().scopes ?? [];
    const existing = currentScopes.find((s) => s.path === normalized);
    if (existing) {
      if (activate) setActiveScope(existing.path);
      return existing.id;
    }

    const id = `scope:${normalized}:${Date.now().toString(36)}`;
    const name = customName?.trim() || getBaseName(normalized) || normalized;
    const nextScopes: VaultScope[] = [
      ...currentScopes,
      { id, name, path: normalized },
    ];
    await updateSettings({ scopes: nextScopes });
    if (activate) {
      setActiveScope(normalized);
    }
    return id;
  };

  const renameScope = async (
    scopeId: string,
    rawName: string,
  ): Promise<boolean> => {
    if (!rootPath() || scopeId === "root") return false;
    const cleaned = rawName.trim();
    if (!cleaned) return false;
    const currentScopes = settings().scopes ?? [];
    if (!currentScopes.some((s) => s.id === scopeId)) return false;
    const nextScopes = currentScopes.map((s) =>
      s.id === scopeId ? { ...s, name: cleaned } : s,
    );
    await updateSettings({ scopes: nextScopes });
    return true;
  };

  const removeScope = async (scopeId: string): Promise<boolean> => {
    if (!rootPath() || scopeId === "root") return false;
    const currentScopes = settings().scopes ?? [];
    const target = currentScopes.find((s) => s.id === scopeId);
    if (!target) return false;
    const nextScopes = currentScopes.filter((s) => s.id !== scopeId);
    if (activeScopePath() === target.path) {
      setActiveScopePath("");
    }
    await updateSettings({ scopes: nextScopes });
    return true;
  };

  const reorderScope = async (
    draggedId: string,
    targetId: string,
    position: "before" | "after",
  ): Promise<boolean> => {
    if (!rootPath() || draggedId === "root" || targetId === "root") {
      return false;
    }
    if (draggedId === targetId) return false;

    const currentScopes = [...(settings().scopes ?? [])];
    const fromIdx = currentScopes.findIndex((s) => s.id === draggedId);
    const targetIdx = currentScopes.findIndex((s) => s.id === targetId);
    if (fromIdx === -1 || targetIdx === -1) return false;

    const [moved] = currentScopes.splice(fromIdx, 1);
    const adjustedTargetIdx = currentScopes.findIndex((s) => s.id === targetId);
    if (adjustedTargetIdx === -1) return false;

    const insertIdx =
      position === "before" ? adjustedTargetIdx : adjustedTargetIdx + 1;
    currentScopes.splice(insertIdx, 0, moved);
    await updateSettings({ scopes: currentScopes });
    return true;
  };

  const toggleScopeViewMode = () => {
    setScopeViewMode((prev) => (prev === "pills" ? "tree" : "pills"));
  };

  const toggleScopeTreeCollapsed = () => {
    setScopeTreeCollapsed((prev) => !prev);
  };

  const getWatchedDirPaths = (
    extraOpenDocPaths?: readonly string[],
    referencedAssetDirs?: readonly string[],
  ): string[] => {
    const openDocPaths: string[] = [];
    const openIds = openDocIdsProvider?.();
    for (const doc of documents) {
      if (doc.virtualUri) continue;
      if (doc.loaded || openIds?.has(doc.id)) {
        openDocPaths.push(getDocPath(doc));
      }
    }
    if (extraOpenDocPaths) {
      for (const path of extraOpenDocPaths) {
        if (path) openDocPaths.push(path);
      }
    }
    return buildPrioritizedWatchedDirs({
      openDocPaths,
      referencedAssetDirs,
      expandedFolders: expandedFolders(),
      activeScopePath: activeScopePath(),
    });
  };

  const reconcileDocumentFromDisk = async (
    docId: string,
    options?: { forceMediaBump?: boolean },
  ): Promise<void> => {
    const expectedRoot = rootPath();
    if (!expectedRoot) return;

    const existingInflight = inflightReconciles.get(docId);
    if (existingInflight) {
      pendingReconciles.add(docId);
      return existingInflight;
    }

    let forceMediaBump = Boolean(options?.forceMediaBump);

    const run = (async () => {
      do {
        pendingReconciles.delete(docId);
        if (rootPath() !== expectedRoot) break;

        const doc = getDocument(docId);
        if (!doc || doc.virtualUri) break;

        const relPath = getDocPath(doc);
        if (doc.loaded) {
          // Wait for any in-flight save on this document to finish first so a
          // self-save watcher echo for version N never races with newer edits
          // N+1 or observes a stale savedContent baseline.
          const inflightSave = inflightSaves.get(docId);
          if (inflightSave) {
            await inflightSave.catch(() => false);
            if (rootPath() !== expectedRoot) break;
          }

          const preReadDoc = getDocument(docId);
          if (!preReadDoc || preReadDoc.virtualUri || !preReadDoc.loaded) break;
          const editVersionBeforeRead = localEditVersions.get(docId) ?? 0;
          const prevSavedContent = preReadDoc.savedContent;

          let diskContent: string;
          try {
            diskContent = await getTransport().readFile(relPath);
          } catch (err) {
            if (rootPath() !== expectedRoot) break;
            if (isFileNotFoundError(err)) {
              if (isDocOpenInTab(docId)) {
                clearAutoSaveTimer(docId);
                setDocuments((draft) => {
                  const target = draft.find((d) => d.id === docId);
                  if (target) {
                    target.deletedOnDisk = true;
                    target.externalConflictContent = null;
                  }
                });
              }
            }
            continue;
          }

          if (rootPath() !== expectedRoot) break;

          // If a save started while readFile() was in flight, wait for it and
          // re-run reconciliation rather than acting on a stale disk snapshot.
          const postReadSave = inflightSaves.get(docId);
          if (postReadSave) {
            await postReadSave.catch(() => false);
            pendingReconciles.add(docId);
            continue;
          }

          const latest = getDocument(docId);
          if (!latest || latest.virtualUri || !latest.loaded) break;

          // If a save completed while readFile() was in flight, our baseline
          // advanced past the disk read; re-read instead of acting on stale data.
          if (latest.savedContent !== prevSavedContent) {
            pendingReconciles.add(docId);
            continue;
          }

          const decision = decideExternalReconcile(latest, diskContent);
          if (decision.action === "reload") {
            const guards = externalReloadGuards.get(docId);
            const guardSnapshots = guards
              ? Array.from(guards).map((guard) => guard())
              : [];
            const safety = evaluateAutomaticReloadSafety({
              dirty: isDocDirty(latest),
              editVersionBeforeRead,
              editVersionAfterRead: localEditVersions.get(docId) ?? 0,
              prevSavedContent: latest.savedContent,
              guardSnapshots,
            });
            if (!safety.allow) {
              clearAutoSaveTimer(docId);
              setDocuments((draft) => {
                const target = draft.find((d) => d.id === docId);
                if (target) {
                  if (
                    safety.latestEditorText !== undefined &&
                    safety.latestEditorText !== target.content
                  ) {
                    target.content = safety.latestEditorText;
                  }
                  target.externalConflictContent = decision.content;
                  target.deletedOnDisk = false;
                }
              });
              scheduleDraftPersist();
              continue;
            }

            clearAutoSaveTimer(docId);
            setDocuments((draft) => {
              const target = draft.find((d) => d.id === docId);
              if (target) {
                target.savedContent = decision.content;
                target.content = decision.content;
                target.externalConflictContent = null;
                target.deletedOnDisk = false;
                target.diskRevision = (target.diskRevision ?? 0) + 1;
              }
            });
            removeUnsavedDraft(expectedRoot, relPath, draftStorage);
            for (const listener of docContentChangeListeners) {
              listener({
                docId,
                content: decision.content,
                externalReload: true,
              });
            }
            getLspClient().syncExternalContent(
              expectedRoot,
              relPath,
              decision.content,
              settings(),
            );
            if (isNotistDependencyPath(relPath)) {
              getNotistClient().notifyDependencyFilesChanged([relPath]);
            } else {
              getNotistClient().notifyExternalChange();
            }
          } else if (decision.action === "reconcile-clean") {
            clearAutoSaveTimer(docId);
            setDocuments((draft) => {
              const target = draft.find((d) => d.id === docId);
              if (target) {
                target.savedContent = decision.content;
                target.externalConflictContent = null;
                target.deletedOnDisk = false;
                target.diskRevision = (target.diskRevision ?? 0) + 1;
              }
            });
            removeUnsavedDraft(expectedRoot, relPath, draftStorage);
            getLspClient().syncExternalContent(
              expectedRoot,
              relPath,
              decision.content,
              settings(),
            );
          } else if (decision.action === "conflict") {
            clearAutoSaveTimer(docId);
            setDocuments((draft) => {
              const target = draft.find((d) => d.id === docId);
              if (target) {
                target.externalConflictContent = decision.diskContent;
                target.deletedOnDisk = false;
              }
            });
          } else if (decision.clearDeleted || decision.clearConflict) {
            setDocuments((draft) => {
              const target = draft.find((d) => d.id === docId);
              if (target) {
                if (decision.clearDeleted) target.deletedOnDisk = false;
                if (decision.clearConflict) {
                  target.externalConflictContent = null;
                }
              }
            });
          }
        } else if (isDocOpenInTab(docId)) {
          try {
            const info = await getTransport().statFile(relPath);
            if (rootPath() !== expectedRoot) break;
            const prev = lastKnownMediaStat.get(docId);
            lastKnownMediaStat.set(docId, info);
            const changed =
              forceMediaBump ||
              Boolean(doc.deletedOnDisk) ||
              Boolean(
                prev &&
                (prev.mtimeMs !== info.mtimeMs || prev.size !== info.size),
              );
            if (changed) {
              setDocuments((draft) => {
                const target = draft.find((d) => d.id === docId);
                if (target) {
                  target.deletedOnDisk = false;
                  target.diskRevision = (target.diskRevision ?? 0) + 1;
                }
              });
            }
          } catch (err) {
            if (rootPath() !== expectedRoot) break;
            if (isFileNotFoundError(err)) {
              setDocuments((draft) => {
                const target = draft.find((d) => d.id === docId);
                if (target) {
                  target.deletedOnDisk = true;
                }
              });
            }
          }
        }
        forceMediaBump = false;
      } while (pendingReconciles.has(docId) && rootPath() === expectedRoot);
    })().finally(() => {
      if (inflightReconciles.get(docId) === run) {
        inflightReconciles.delete(docId);
      }
    });

    inflightReconciles.set(docId, run);
    return run;
  };

  const reconcileLoadedDocumentsFromDisk = async (
    event?: WorkspaceChangeEvent,
  ): Promise<void> => {
    if (!rootPath()) return;
    const directChangedPaths = new Set(
      event && !event.hasUnknownChanges ? event.changes.map((c) => c.path) : [],
    );
    const targets: NoteDocument[] = [];
    for (const doc of documents) {
      if (doc.virtualUri) continue;
      if (!doc.loaded && !isDocOpenInTab(doc.id)) continue;
      const docPath = getDocPath(doc);
      if (isDocPathAffectedByEvent(docPath, event)) {
        targets.push(doc);
      }
    }
    if (targets.length === 0) return;
    await Promise.all(
      targets.map((d) =>
        reconcileDocumentFromDisk(d.id, {
          forceMediaBump: directChangedPaths.has(getDocPath(d)),
        }),
      ),
    );
  };

  const reloadDocumentFromDisk = async (docId: string): Promise<boolean> => {
    const expectedRoot = rootPath();
    if (!expectedRoot) return false;
    const doc = getDocument(docId);
    if (!doc || doc.virtualUri) return false;

    clearAutoSaveTimer(docId);
    const relPath = getDocPath(doc);
    let diskContent: string;
    try {
      diskContent = await getTransport().readFile(relPath);
    } catch (err) {
      if (isFileNotFoundError(err)) {
        setDocuments((draft) => {
          const target = draft.find((d) => d.id === docId);
          if (target) {
            target.deletedOnDisk = true;
            target.externalConflictContent = null;
          }
        });
      }
      return false;
    }

    if (rootPath() !== expectedRoot) return false;
    setDocuments((draft) => {
      const target = draft.find((d) => d.id === docId);
      if (target) {
        target.loaded = true;
        target.savedContent = diskContent;
        target.content = diskContent;
        target.externalConflictContent = null;
        target.deletedOnDisk = false;
        target.diskRevision = (target.diskRevision ?? 0) + 1;
      }
    });
    removeUnsavedDraft(expectedRoot, relPath, draftStorage);
    for (const listener of docContentChangeListeners) {
      listener({
        docId,
        content: diskContent,
        externalReload: true,
        force: true,
      });
    }
    getLspClient().syncExternalContent(
      expectedRoot,
      relPath,
      diskContent,
      settings(),
    );
    if (isNotistDependencyPath(relPath)) {
      getNotistClient().notifyDependencyFilesChanged([relPath]);
    } else {
      getNotistClient().notifyExternalChange();
    }
    return true;
  };

  const keepLocalDocumentEdits = (docId: string): void => {
    const existing = getDocument(docId);
    setDocuments((draft) => {
      const target = draft.find((d) => d.id === docId);
      if (!target) return;
      if (target.externalConflictContent != null) {
        target.savedContent = target.externalConflictContent;
        target.externalConflictContent = null;
      }
    });
    if (existing && !existing.virtualUri) {
      getTransport().acceptConflictBaseline?.(getDocPath(existing));
    }
    flushUnsavedDraftsNow();
  };

  const removeOrphanedDocument = (docId: string): void => {
    const doc = getDocument(docId);
    if (!doc || !doc.deletedOnDisk) return;
    clearAutoSaveTimer(docId);
    lastKnownMediaStat.delete(docId);
    setDocuments((draft) => draft.filter((d) => d.id !== docId));
  };

  let diskRefreshInflight: Promise<void> | null = null;
  let diskRefreshPending = false;
  let diskRefreshPendingEvent: WorkspaceChangeEvent | undefined;
  let diskRefreshPendingForceBroad = false;

  const refreshFromDisk = async (
    event?: WorkspaceChangeEvent,
  ): Promise<void> => {
    if (!rootPath()) return;
    if (diskRefreshInflight) {
      if (!diskRefreshPending) {
        diskRefreshPending = true;
        diskRefreshPendingEvent = event;
        diskRefreshPendingForceBroad = !event || event.hasUnknownChanges;
      } else {
        diskRefreshPendingForceBroad = true;
        diskRefreshPendingEvent = undefined;
      }
      return diskRefreshInflight;
    }

    let currentEvent = event;
    const run = (async () => {
      do {
        const activeEvent = currentEvent;
        diskRefreshPending = false;
        diskRefreshPendingEvent = undefined;
        diskRefreshPendingForceBroad = false;
        if (!rootPath()) break;

        if (
          activeEvent &&
          !activeEvent.hasUnknownChanges &&
          activeEvent.changes.length > 0 &&
          activeEvent.changes.every((c) => isExternalNotistWatchPath(c.path))
        ) {
          if (diskRefreshPending) {
            currentEvent = diskRefreshPendingForceBroad
              ? undefined
              : diskRefreshPendingEvent;
            continue;
          }
          break;
        }

        const dirSet = new Set<string>(["", ...getWatchedDirPaths()]);
        if (activeEvent && !activeEvent.hasUnknownChanges) {
          for (const change of activeEvent.changes) {
            const parent = getParentFolder(change.path);
            if (loadedFolders.has(parent)) {
              dirSet.add(parent);
            }
          }
        }
        const dirs = Array.from(dirSet);
        await Promise.all([
          ...dirs.map((dir) => loadFolder(dir, true)),
          refreshGitStatus(),
          reconcileLoadedDocumentsFromDisk(activeEvent),
        ]);
        if (!activeEvent) {
          getNotistClient().notifyExternalChange();
        }

        if (diskRefreshPending) {
          currentEvent = diskRefreshPendingForceBroad
            ? undefined
            : diskRefreshPendingEvent;
        }
      } while (diskRefreshPending && rootPath() !== null);
    })().finally(() => {
      diskRefreshInflight = null;
    });

    diskRefreshInflight = run;
    return run;
  };

  const ensureDocumentByPath = async (
    rawRelPath: string,
  ): Promise<NoteDocument | undefined> => {
    const relPath = normalizeScopePath(rawRelPath);
    if (!relPath || !rootPath()) return undefined;
    const find = () =>
      documents.find((d) => !d.virtualUri && getDocPath(d) === relPath);
    const existing = find();
    if (existing) return existing;

    const parent = getParentFolder(relPath);
    if (parent) {
      await preloadFolderChain(parent);
    } else {
      await loadFolder("");
    }
    flush();
    return find();
  };

  /**
   * Registers or refreshes an in-memory read-only virtual document backed by
   * `notist/readVirtualDocument` (`notist-builtin:///` or `notist-git:///`).
   * Virtual documents are never listed in the file tree or written to disk.
   */
  const ensureVirtualDocument = (
    uri: string,
    content: string,
    readOnly = true,
  ): NoteDocument | undefined => {
    const parsed = parseNotistVirtualUri(uri);
    if (!parsed) return undefined;

    const existing = documents.find((d) => d.virtualUri === uri);
    if (existing) {
      setDocuments((draft) => {
        const target = draft.find((d) => d.id === existing.id);
        if (target) {
          target.content = content;
          target.savedContent = content;
          target.loaded = true;
          target.readOnly = readOnly;
        }
      });
      flush();
      return documents.find((d) => d.id === existing.id);
    }

    const id = `vdoc-${docSeq++}`;
    const vdoc: NoteDocument = {
      id,
      name: parsed.name,
      folder: parsed.folder,
      loaded: true,
      savedContent: content,
      content,
      virtualUri: uri,
      readOnly,
    };
    setDocuments((draft) => {
      draft.push(vdoc);
    });
    flush();
    return documents.find((d) => d.id === id);
  };

  const ensureDocumentLoaded = async (docId: string): Promise<void> => {
    const doc = getDocument(docId);
    if (!doc || doc.loaded || doc.virtualUri) return;

    const inflight = inflightFileLoads.get(docId);
    if (inflight) return inflight;

    const expectedRoot = rootPath();
    const relPath = getDocPath(doc);
    const task = getTransport()
      .readFile(relPath)
      .then((diskContent) => {
        if (expectedRoot && rootPath() !== expectedRoot) return;
        const savedDraft =
          expectedRoot && !doc.readOnly
            ? getUnsavedDraft(expectedRoot, relPath, draftStorage)
            : null;
        let restoredContent = diskContent;
        let restoredSavedContent = diskContent;
        let restoredConflict: string | null = null;
        if (savedDraft) {
          const decision = decideDraftRestore(savedDraft, diskContent);
          if (decision.action === "clear-stale") {
            removeUnsavedDraft(expectedRoot!, relPath, draftStorage);
          } else if (decision.action === "restore-dirty") {
            restoredContent = decision.content;
            restoredSavedContent = decision.savedContent;
            restoredConflict = null;
          } else {
            restoredContent = decision.content;
            restoredSavedContent = decision.savedContent;
            restoredConflict = decision.externalConflictContent;
          }
        }
        setDocuments((draft) => {
          const target = draft.find((d) => d.id === docId);
          if (target && !target.loaded) {
            target.savedContent = restoredSavedContent;
            target.content = restoredContent;
            target.externalConflictContent = restoredConflict;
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
          !d.virtualUri &&
          d.id !== ignoreDocId &&
          d.folder === folder &&
          sameFsName(d.name, name),
      ) || folders().some((f) => sameFsName(f, targetPath))
    );
  };

  const hasFolderCollision = (path: string, ignorePath?: string): boolean =>
    folders().some((f) => f !== ignorePath && sameFsName(f, path)) ||
    documents.some((d) => !d.virtualUri && sameFsName(getDocPath(d), path));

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
      await getTransport().createFile(relPath);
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
      await getTransport().createFolder(nextPath);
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
    if (!target || target.virtualUri || target.readOnly) return false;

    const cleaned = normalizeName(rawName);
    if (!isValidSegment(cleaned)) return false;
    if (cleaned === target.name) return true;
    if (hasFileCollision(target.folder, cleaned, docId)) return false;

    const oldPath = getDocPath(target);
    const newPath = target.folder ? `${target.folder}/${cleaned}` : cleaned;

    try {
      await getTransport().renameEntry(oldPath, newPath);
    } catch {
      return false;
    }

    setDocuments((draft) => {
      const doc = draft.find((d) => d.id === docId);
      if (doc) doc.name = cleaned;
    });
    const currentRoot = rootPath();
    if (currentRoot) {
      renameUnsavedDraft(currentRoot, oldPath, newPath, draftStorage);
    }
    for (const listener of pathsRenamedListeners) {
      listener({ oldPath, newPath, isFolder: false });
    }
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
        if (doc.virtualUri) continue;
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

    const currentScope = activeScopePath();
    if (currentScope === oldPath || currentScope.startsWith(prefix)) {
      setActiveScopePath(rewrite(currentScope));
    }

    const currentScopes = settings().scopes ?? [];
    let scopesChanged = false;
    const oldBase = getBaseName(oldPath);
    const newBase = getBaseName(newPath);
    const nextScopes = currentScopes.map((scope) => {
      if (scope.path === oldPath || scope.path.startsWith(prefix)) {
        scopesChanged = true;
        const nextPath = rewrite(scope.path);
        const nextName =
          scope.path === oldPath && scope.name === oldBase
            ? newBase
            : scope.name;
        return { ...scope, path: nextPath, name: nextName };
      }
      return scope;
    });
    const { notistComponentsDir, pastedImagesDir } = settings();
    const nextComponents = rewrite(notistComponentsDir);
    const nextImages = rewrite(pastedImagesDir);
    if (
      scopesChanged ||
      nextComponents !== notistComponentsDir ||
      nextImages !== pastedImagesDir
    ) {
      void updateSettings({
        ...(scopesChanged ? { scopes: nextScopes } : {}),
        notistComponentsDir: nextComponents,
        pastedImagesDir: nextImages,
      });
    }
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
      await getTransport().renameEntry(oldPath, newPath);
    } catch {
      return false;
    }

    rewriteFolderPrefix(oldPath, newPath);
    const currentRoot = rootPath();
    if (currentRoot) {
      renameUnsavedDraftsUnderFolder(
        currentRoot,
        oldPath,
        newPath,
        draftStorage,
      );
    }
    for (const listener of pathsRenamedListeners) {
      listener({ oldPath, newPath, isFolder: true });
    }
    void refreshGitStatus();
    return true;
  };

  const deleteFile = async (docId: string): Promise<string[]> => {
    if (!rootPath()) return [];
    const target = documents.find((d) => d.id === docId);
    if (!target || target.virtualUri || target.readOnly) return [];

    const relPath = getDocPath(target);
    try {
      await getTransport().deleteEntry(relPath);
    } catch {
      return [];
    }

    const currentRoot = rootPath();
    if (currentRoot) {
      removeUnsavedDraft(currentRoot, relPath, draftStorage);
    }
    setDocuments((draft) => draft.filter((d) => d.id !== docId));
    for (const listener of pathsDeletedListeners) {
      listener({ path: relPath, isFolder: false });
    }
    void refreshGitStatus();
    return [docId];
  };

  const deleteFolder = async (folderPath: string): Promise<string[]> => {
    if (!rootPath()) return [];
    try {
      await getTransport().deleteEntry(folderPath);
    } catch {
      return [];
    }

    const currentRoot = rootPath();
    if (currentRoot) {
      removeUnsavedDraftsUnderFolder(currentRoot, folderPath, draftStorage);
    }

    const removedIds = documents
      .filter((d) => !d.virtualUri && isSameOrDescendant(d.folder, folderPath))
      .map((d) => d.id);

    setDocuments((draft) =>
      draft.filter(
        (d) =>
          Boolean(d.virtualUri) || !isSameOrDescendant(d.folder, folderPath),
      ),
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

    const currentScope = activeScopePath();
    if (currentScope && isSameOrDescendant(currentScope, folderPath)) {
      setActiveScopePath("");
    }
    const currentScopes = settings().scopes ?? [];
    const remainingScopes = currentScopes.filter(
      (s) => !isSameOrDescendant(s.path, folderPath),
    );
    if (remainingScopes.length !== currentScopes.length) {
      void updateSettings({ scopes: remainingScopes });
    }

    for (const listener of pathsDeletedListeners) {
      listener({ path: folderPath, isFolder: true });
    }
    void refreshGitStatus();
    return removedIds;
  };

  const canMoveItem = (drag: DragPayload, targetFolder: string): boolean => {
    if (drag.kind === "file") {
      const doc = documents.find((d) => d.id === drag.docId);
      if (!doc || doc.virtualUri || doc.readOnly) return false;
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
        await getTransport().renameEntry(oldPath, newPath);
      } catch {
        return false;
      }
      setDocuments((draft) => {
        const target = draft.find((d) => d.id === drag.docId);
        if (target) target.folder = targetFolder;
      });
      const currentRoot = rootPath();
      if (currentRoot) {
        renameUnsavedDraft(currentRoot, oldPath, newPath, draftStorage);
      }
      for (const listener of pathsRenamedListeners) {
        listener({ oldPath, newPath, isFolder: false });
      }
      expandAncestors(targetFolder);
      void refreshGitStatus();
      return true;
    }

    const oldPath = drag.path;
    const folderName = getBaseName(oldPath);
    const newPath = targetFolder ? `${targetFolder}/${folderName}` : folderName;
    try {
      await getTransport().renameEntry(oldPath, newPath);
    } catch {
      return false;
    }

    rewriteFolderPrefix(oldPath, newPath);
    const currentRoot = rootPath();
    if (currentRoot) {
      renameUnsavedDraftsUnderFolder(
        currentRoot,
        oldPath,
        newPath,
        draftStorage,
      );
    }
    for (const listener of pathsRenamedListeners) {
      listener({ oldPath, newPath, isFolder: true });
    }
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

  const updateContent = (
    docId: string,
    content: string,
    options?: UpdateContentOptions,
  ) => {
    const existing = getDocument(docId);
    if (!existing || existing.readOnly || existing.virtualUri) return;
    localEditVersions.set(docId, (localEditVersions.get(docId) ?? 0) + 1);
    setDocuments((draft) => {
      const target = draft.find((d) => d.id === docId);
      if (target) target.content = content;
    });
    const currentRoot = rootPath();
    if (currentRoot && existing.loaded) {
      if (content === existing.savedContent) {
        removeUnsavedDraft(currentRoot, getDocPath(existing), draftStorage);
      } else {
        scheduleDraftPersist();
      }
    }
    for (const listener of docContentChangeListeners) {
      listener({
        docId,
        sourceTabId: options?.sourceTabId,
        changes: options?.changes,
        content,
      });
    }
    for (const listener of editedDocListeners) {
      listener(docId);
    }
    const currentSettings = settings();
    if (
      currentSettings.autoSave === "afterDelay" &&
      existing.externalConflictContent == null &&
      !existing.deletedOnDisk
    ) {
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
    const existing = getDocument(docId);
    if (!existing || !existing.loaded) return;
    const restoredContent = existing.savedContent;
    const relPath = getDocPath(existing);
    setDocuments((draft) => {
      const target = draft.find((d) => d.id === docId);
      if (target && target.loaded) {
        target.content = target.savedContent;
        target.externalConflictContent = null;
      }
    });
    const currentRoot = rootPath();
    if (currentRoot && !existing.virtualUri) {
      removeUnsavedDraft(currentRoot, relPath, draftStorage);
    }
    for (const listener of docContentChangeListeners) {
      listener({
        docId,
        content: restoredContent,
        externalReload: true,
        force: true,
      });
    }
  };

  const saveDocument = async (docId: string): Promise<boolean> => {
    clearAutoSaveTimer(docId);
    const expectedRoot = rootPath();
    if (!expectedRoot) return false;

    const prevSave = inflightSaves.get(docId);
    const run = (async (): Promise<boolean> => {
      if (prevSave) {
        await prevSave.catch(() => false);
      }
      if (rootPath() !== expectedRoot) return false;
      const doc = getDocument(docId);
      if (!doc || !doc.loaded || doc.readOnly || doc.virtualUri) {
        return false;
      }
      const contentToSave = doc.content;
      const relPath = getDocPath(doc);
      const wasDeleted = Boolean(doc.deletedOnDisk);
      try {
        await getTransport().writeFile(relPath, contentToSave);
      } catch (err) {
        if (isRemoteFileConflictError(err)) {
          if (rootPath() === expectedRoot) {
            markExternalReloadConflict(docId, err.currentContent);
          }
          return false;
        }
        console.error("Failed to save file:", relPath, err);
        return false;
      }
      if (rootPath() !== expectedRoot) return false;
      let stillDirty = false;
      setDocuments((draft) => {
        const target = draft.find((d) => d.id === docId);
        if (target) {
          target.savedContent = contentToSave;
          target.externalConflictContent = null;
          target.deletedOnDisk = false;
          stillDirty = target.content !== contentToSave;
        }
      });
      if (stillDirty) {
        flushUnsavedDraftsNow();
      } else {
        removeUnsavedDraft(expectedRoot, relPath, draftStorage);
      }
      if (wasDeleted) {
        void loadFolder(doc.folder, true);
      }
      getLspClient().notifySaved(
        expectedRoot,
        relPath,
        contentToSave,
        settings(),
      );
      if (isNotistDependencyPath(relPath)) {
        getNotistClient().notifyDependencyFilesChanged([relPath]);
      }
      void refreshGitStatus();
      return true;
    })().finally(() => {
      if (inflightSaves.get(docId) === run) {
        inflightSaves.delete(docId);
      }
    });

    inflightSaves.set(docId, run);
    return run;
  };

  const saveAllDirtyDocuments = async (options?: {
    skipConflicts?: boolean;
  }): Promise<boolean> => {
    const skipConflicts = Boolean(options?.skipConflicts);
    const dirty = getDirtyDocuments().filter((d) =>
      skipConflicts
        ? d.externalConflictContent == null && !d.deletedOnDisk
        : true,
    );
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

  const collapseAllFolders = (scopeRoot = "") => {
    if (!scopeRoot) {
      setExpandedFolders({});
      return;
    }
    const prefix = `${scopeRoot}/`;
    setExpandedFolders((prev) => {
      const next: Record<string, boolean> = {};
      for (const [key, val] of Object.entries(prev)) {
        if (!key.startsWith(prefix)) {
          next[key] = val;
        }
      }
      return next;
    });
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
    expectedRootOverride?: string,
  ): Promise<boolean> => {
    flush();
    const expectedRoot = expectedRootOverride ?? rootPath();
    if (!expectedRoot || rootPath() !== expectedRoot) return false;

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
      flush();
      if (rootPath() !== expectedRoot) return false;
      const existing = new Set(folders());
      const targets = Array.from(byDepth.get(depth) ?? []).filter((dir) =>
        existing.has(dir),
      );
      if (targets.length === 0) continue;
      await Promise.all(targets.map((dir) => loadFolder(dir)));
    }

    flush();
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
    vaultRailItems,
    gitStatus,
    getGitStatus,
    settings,
    updateSettings,
    initialized,
    folders,
    documents,
    fileTree,
    scopedFileTree,
    scopes,
    scopeTree,
    activeScope,
    activeScopePath,
    scopeViewMode,
    setScopeViewMode,
    toggleScopeViewMode,
    scopeTreeCollapsed,
    setScopeTreeCollapsed,
    toggleScopeTreeCollapsed,
    setActiveScope,
    addScope,
    renameScope,
    removeScope,
    reorderScope,
    findScopeByPath,
    expandedFolders,
    themeMode,
    initialize,
    pickWorkspaceFolder,
    openWorkspace,
    loadActiveTransportWorkspace,
    closeWorkspace,
    removeRecentWorkspace,
    updateVaultAppearance,
    saveVaultRailItems,
    pickVaultIconImage,
    getWatchedDirPaths,
    setOpenDocIdsProvider,
    refreshFromDisk,
    reconcileDocumentFromDisk,
    reconcileLoadedDocumentsFromDisk,
    reloadDocumentFromDisk,
    keepLocalDocumentEdits,
    removeOrphanedDocument,
    registerExternalReloadGuard,
    markExternalReloadConflict,
    flushUnsavedDraftsNow,
    hasUnsavedDraft,
    refreshGitStatus,
    isFolderLoading,
    loadFolder,
    ensureDocumentByPath,
    ensureVirtualDocument,
    ensureDocumentLoaded,
    onWorkspaceSwitched,
    onWorkspaceClosed,
    onDocsRemoved,
    onPathsRenamed,
    onPathsDeleted,
    onDocEdited,
    onDocContentChanged,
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
