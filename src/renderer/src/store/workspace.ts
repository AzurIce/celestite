import { createMemo, createSignal, createStore } from "solid-js";
import {
  SEED_DOCUMENTS,
  SEED_FOLDERS,
  WORKSPACE_NAME,
} from "../data/seedWorkspace";
import type {
  CursorPosition,
  DragPayload,
  NoteDocument,
  ThemeMode,
  TreeFolder,
  TreeNode,
} from "../types";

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
  return doc.content !== doc.savedContent;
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

function buildTree(
  folders: readonly string[],
  documents: readonly NoteDocument[],
): TreeNode[] {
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
    if (folderPath) ensureFolder(folderPath);
  }

  for (const doc of documents) {
    const fileNode: TreeNode = {
      kind: "file",
      docId: doc.id,
      name: doc.name,
      folder: doc.folder,
      path: getDocPath(doc),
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
  const [folders, setFolders] = createSignal<string[]>([...SEED_FOLDERS]);
  const [documents, setDocuments] = createStore<NoteDocument[]>(
    SEED_DOCUMENTS.map((d) => ({ ...d })),
  );
  const [openTabs, setOpenTabs] = createSignal<string[]>([
    "readme",
    "architecture",
  ]);
  const [activeTabId, setActiveTabId] = createSignal<string | null>("readme");
  const [expandedFolders, setExpandedFolders] = createSignal<
    Record<string, boolean>
  >({
    notes: true,
    journal: true,
  });

  const [sidebarOpen, setSidebarOpen] = createSignal(true);
  const [sidebarWidth, setSidebarWidth] = createSignal(244);
  const [themeMode, setThemeMode] = createSignal<ThemeMode>("system");
  const [cursor, setCursor] = createSignal<CursorPosition>({
    line: 1,
    column: 1,
  });

  let docSeq = 1;

  const activeDoc = createMemo<NoteDocument | undefined>(() => {
    const id = activeTabId();
    if (!id) return undefined;
    return documents.find((d) => d.id === id);
  });

  const fileTree = createMemo<TreeNode[]>(() =>
    buildTree(folders(), documents),
  );

  const openDocument = (docId: string) => {
    setOpenTabs((tabs) => (tabs.includes(docId) ? tabs : [...tabs, docId]));
    setActiveTabId(docId);
    setCursor({ line: 1, column: 1 });
  };

  const closeTab = (docId: string) => {
    const tabs = openTabs();
    const index = tabs.indexOf(docId);
    if (index === -1) return;

    const nextTabs = tabs.filter((id) => id !== docId);
    setOpenTabs(nextTabs);

    if (activeTabId() === docId) {
      if (nextTabs.length === 0) {
        setActiveTabId(null);
      } else {
        const nextIndex = Math.min(index, nextTabs.length - 1);
        setActiveTabId(nextTabs[nextIndex]);
      }
    }
  };

  const hasFileCollision = (
    folder: string,
    name: string,
    ignoreDocId?: string,
  ): boolean =>
    documents.some(
      (d) =>
        d.id !== ignoreDocId &&
        d.folder === folder &&
        d.name.toLowerCase() === name.toLowerCase(),
    );

  const hasFolderCollision = (path: string, ignorePath?: string): boolean =>
    folders().some(
      (f) => f !== ignorePath && f.toLowerCase() === path.toLowerCase(),
    );

  const expandAncestors = (folderPath: string) => {
    if (!folderPath) return;
    const parts = folderPath.split("/").filter(Boolean);
    setExpandedFolders((prev) => {
      const next = { ...prev };
      let acc = "";
      for (const part of parts) {
        acc = acc ? `${acc}/${part}` : part;
        next[acc] = true;
      }
      return next;
    });
  };

  const createFile = (folder: string, rawName: string): boolean => {
    const cleaned = normalizeName(rawName);
    if (!isValidSegment(cleaned)) return false;

    const name = cleaned.includes(".") ? cleaned : `${cleaned}.md`;
    if (hasFileCollision(folder, name)) return false;

    const stem = name.replace(/\.[^.]+$/, "") || name;
    const id = `doc-${Date.now()}-${docSeq++}`;
    const format: NoteDocument["format"] =
      name.endsWith(".md") || name.endsWith(".markdown")
        ? "Markdown"
        : "Plain text";

    const newDoc: NoteDocument = {
      id,
      name,
      folder,
      title: stem,
      savedContent: "",
      content: "",
      format,
    };

    if (folder && !folders().includes(folder)) {
      setFolders((prev) => [...prev, folder]);
    }
    setDocuments((draft) => {
      draft.push(newDoc);
    });
    expandAncestors(folder);
    openDocument(id);
    return true;
  };

  const createFolder = (parentFolder: string, rawName: string): boolean => {
    const cleaned = normalizeName(rawName);
    if (!isValidSegment(cleaned)) return false;

    const nextPath = parentFolder ? `${parentFolder}/${cleaned}` : cleaned;
    if (hasFolderCollision(nextPath)) return false;

    setFolders((prev) => [...prev, nextPath]);
    expandAncestors(nextPath);
    return true;
  };

  const renameFile = (docId: string, rawName: string): boolean => {
    const target = documents.find((d) => d.id === docId);
    if (!target) return false;

    const cleaned = normalizeName(rawName);
    if (!isValidSegment(cleaned)) return false;
    if (cleaned === target.name) return true;
    if (hasFileCollision(target.folder, cleaned, docId)) return false;

    const format: NoteDocument["format"] =
      cleaned.endsWith(".md") || cleaned.endsWith(".markdown")
        ? "Markdown"
        : "Plain text";

    setDocuments((draft) => {
      const doc = draft.find((d) => d.id === docId);
      if (doc) {
        doc.name = cleaned;
        doc.format = format;
      }
    });
    return true;
  };

  const renameFolder = (oldPath: string, rawName: string): boolean => {
    const cleaned = normalizeName(rawName);
    if (!isValidSegment(cleaned)) return false;

    const parent = getParentFolder(oldPath);
    const newPath = parent ? `${parent}/${cleaned}` : cleaned;
    if (newPath === oldPath) return true;
    if (hasFolderCollision(newPath, oldPath)) return false;

    const prefix = `${oldPath}/`;
    const rewrite = (path: string): string => {
      if (path === oldPath) return newPath;
      if (path.startsWith(prefix))
        return `${newPath}/${path.slice(prefix.length)}`;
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
    return true;
  };

  const deleteFile = (docId: string) => {
    closeTab(docId);
    setDocuments((draft) => draft.filter((d) => d.id !== docId));
  };

  const deleteFolder = (folderPath: string) => {
    const prefix = `${folderPath}/`;
    const isInside = (path: string) =>
      path === folderPath || path.startsWith(prefix);

    const affectedDocIds = documents
      .filter((d) => isInside(d.folder))
      .map((d) => d.id);

    for (const id of affectedDocIds) {
      closeTab(id);
    }

    setDocuments((draft) => draft.filter((d) => !isInside(d.folder)));
    setFolders((prev) => prev.filter((f) => !isInside(f)));
    setExpandedFolders((prev) => {
      const next: Record<string, boolean> = {};
      for (const [key, val] of Object.entries(prev)) {
        if (!isInside(key)) next[key] = val;
      }
      return next;
    });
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
    if (targetFolder === oldPath || targetFolder.startsWith(`${oldPath}/`)) {
      return false;
    }
    if (getParentFolder(oldPath) === targetFolder) return false;

    const folderName = getBaseName(oldPath);
    const newPath = targetFolder ? `${targetFolder}/${folderName}` : folderName;
    if (hasFolderCollision(newPath, oldPath)) return false;
    return true;
  };

  const moveItem = (drag: DragPayload, targetFolder: string): boolean => {
    if (!canMoveItem(drag, targetFolder)) return false;

    if (drag.kind === "file") {
      setDocuments((draft) => {
        const doc = draft.find((d) => d.id === drag.docId);
        if (doc) doc.folder = targetFolder;
      });
      expandAncestors(targetFolder);
      return true;
    }

    const oldPath = drag.path;
    const folderName = getBaseName(oldPath);
    const newPath = targetFolder ? `${targetFolder}/${folderName}` : folderName;
    const prefix = `${oldPath}/`;

    const rewrite = (path: string): string => {
      if (path === oldPath) return newPath;
      if (path.startsWith(prefix))
        return `${newPath}/${path.slice(prefix.length)}`;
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
    expandAncestors(targetFolder);
    return true;
  };

  const updateContent = (docId: string, content: string) => {
    setDocuments((draft) => {
      const target = draft.find((d) => d.id === docId);
      if (target) target.content = content;
    });
  };

  const updateTitle = (docId: string, title: string) => {
    setDocuments((draft) => {
      const target = draft.find((d) => d.id === docId);
      if (target) target.title = title;
    });
  };

  const saveDocument = (docId?: string) => {
    const id = docId ?? activeTabId();
    if (!id) return;
    setDocuments((draft) => {
      const target = draft.find((d) => d.id === id);
      if (target) target.savedContent = target.content;
    });
  };

  const toggleFolder = (folderPath: string) => {
    setExpandedFolders((prev) => ({
      ...prev,
      [folderPath]: !prev[folderPath],
    }));
  };

  const collapseAllFolders = () => {
    setExpandedFolders({});
  };

  const toggleSidebar = () => {
    setSidebarOpen((v) => !v);
  };

  const cycleTheme = () => {
    setThemeMode((current) => {
      if (current === "system") return "light";
      if (current === "light") return "dark";
      return "system";
    });
  };

  return {
    workspaceName: WORKSPACE_NAME,
    folders,
    documents,
    openTabs,
    activeTabId,
    activeDoc,
    fileTree,
    expandedFolders,
    sidebarOpen,
    setSidebarOpen,
    sidebarWidth,
    setSidebarWidth,
    themeMode,
    cursor,
    setCursor,
    openDocument,
    closeTab,
    createFile,
    createFolder,
    renameFile,
    renameFolder,
    deleteFile,
    deleteFolder,
    canMoveItem,
    moveItem,
    updateContent,
    updateTitle,
    saveDocument,
    toggleFolder,
    collapseAllFolders,
    expandAncestors,
    toggleSidebar,
    cycleTheme,
  };
}

export type WorkspaceState = ReturnType<typeof createWorkspaceState>;
