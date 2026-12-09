import { createMemo, createSignal } from "solid-js";
import type { PersistedTabState } from "@shared/ipc";
import {
  getDocPath,
  isDocDirty,
  type WorkspaceState,
} from "../store/workspace";
import type { NoteDocument } from "../types";
import type {
  EditorLocationTarget,
  EditorProviderDefinition,
  EditorResolver,
  StatusItem,
  TabInstance,
} from "./types";

export interface OpenFileOptions {
  editorId?: string;
  preview?: boolean;
}

export function createTabManager(
  resolver: EditorResolver,
  workspace: WorkspaceState,
) {
  let tabSeq = 1;
  let locationSeq = 1;

  const [tabs, setTabs] = createSignal<TabInstance[]>([]);
  const [activeTabId, setActiveTabId] = createSignal<string | null>(null);
  const [statusItems, setStatusItems] = createSignal<StatusItem[]>([]);
  const [pendingLocation, setPendingLocation] =
    createSignal<EditorLocationTarget | null>(null);

  let activeSaveHandler: (() => void) | null = null;

  const activeTab = createMemo<TabInstance | undefined>(() => {
    const id = activeTabId();
    if (!id) return undefined;
    return tabs().find((t) => t.id === id);
  });

  const activeDoc = createMemo<NoteDocument | undefined>(() => {
    const tab = activeTab();
    if (!tab) return undefined;
    return workspace.getDocument(tab.target.docId);
  });

  const activeProvider = createMemo<EditorProviderDefinition | undefined>(
    () => {
      const tab = activeTab();
      if (!tab) return undefined;
      return resolver.getProvider(tab.editorId);
    },
  );

  const activeAvailableEditors = createMemo<EditorProviderDefinition[]>(() => {
    const doc = activeDoc();
    return doc ? resolver.getAvailableEditors(doc) : [];
  });

  const activeDocId = createMemo<string | null>(
    () => activeTab()?.target.docId ?? null,
  );

  const getAvailableEditors = (doc: NoteDocument) =>
    resolver.getAvailableEditors(doc);

  const ensureLoadedForProvider = (docId: string, editorId: string) => {
    const provider = resolver.getProvider(editorId);
    if (provider?.loadsText !== false) {
      void workspace.ensureDocumentLoaded(docId);
    }
  };

  const activateTab = (tabId: string) => {
    const tab = tabs().find((t) => t.id === tabId);
    if (tab) {
      ensureLoadedForProvider(tab.target.docId, tab.editorId);
    }
    if (activeTabId() === tabId) return;
    setActiveTabId(tabId);
  };

  const pinTab = (tabId: string) => {
    setTabs((prev) =>
      prev.map((t) =>
        t.id === tabId && t.preview ? { ...t, preview: false } : t,
      ),
    );
  };

  const pinTabsForDoc = (docId: string) => {
    setTabs((prev) => {
      const hasPreview = prev.some(
        (t) => t.target.docId === docId && t.preview,
      );
      if (!hasPreview) return prev;
      return prev.map((t) =>
        t.target.docId === docId && t.preview ? { ...t, preview: false } : t,
      );
    });
  };

  const openFile = (docId: string, options: OpenFileOptions = {}) => {
    const doc = workspace.getDocument(docId);
    if (!doc) return;

    const preview = options.preview ?? false;
    const preferredEditorId = options.editorId;
    const currentTabs = tabs();

    // Check if the document is already open in a tab
    const existing = preferredEditorId
      ? (currentTabs.find(
          (t) => t.target.docId === docId && t.editorId === preferredEditorId,
        ) ?? currentTabs.find((t) => t.target.docId === docId))
      : currentTabs.find((t) => t.target.docId === docId);

    if (existing) {
      if (
        preferredEditorId &&
        resolver.getProvider(preferredEditorId) &&
        existing.editorId !== preferredEditorId
      ) {
        switchTabEditor(existing.id, preferredEditorId);
      }
      if (!preview && existing.preview) {
        pinTab(existing.id);
      }
      activateTab(existing.id);
      return;
    }

    const provider = preferredEditorId
      ? resolver.getProvider(preferredEditorId)
      : resolver.resolveDefault(doc);
    if (!provider) return;

    ensureLoadedForProvider(docId, provider.id);

    const nextTab: TabInstance = {
      id: `tab-${tabSeq++}`,
      editorId: provider.id,
      target: { kind: "file", docId },
      preview,
    };

    // Single-click preview replaces an existing preview tab in place
    if (preview) {
      const previewIndex = currentTabs.findIndex((t) => t.preview);
      if (previewIndex !== -1) {
        setTabs((prev) =>
          prev.map((t, idx) => (idx === previewIndex ? nextTab : t)),
        );
        setActiveTabId(nextTab.id);
        return;
      }
    }

    setTabs((prev) => [...prev, nextTab]);
    setActiveTabId(nextTab.id);
  };

  const openLocation = (relPath: string, line: number, character: number) => {
    void workspace.ensureDocumentByPath(relPath).then((doc) => {
      if (!doc) return;
      openFile(doc.id, { preview: false });
      setPendingLocation({
        docId: doc.id,
        line,
        character,
        seq: locationSeq++,
      });
    });
  };

  const clearPendingLocation = (seq: number) => {
    setPendingLocation((prev) => (prev && prev.seq === seq ? null : prev));
  };

  const switchTabEditor = (tabId: string, editorId: string) => {
    if (!resolver.getProvider(editorId)) return;
    const targetTab = tabs().find((t) => t.id === tabId);
    if (targetTab) {
      ensureLoadedForProvider(targetTab.target.docId, editorId);
    }
    setTabs((prev) =>
      prev.map((t) => (t.id === tabId ? { ...t, editorId } : t)),
    );
  };

  const cycleActiveTabEditor = () => {
    const tab = activeTab();
    const candidates = activeAvailableEditors();
    if (!tab || candidates.length <= 1) return;
    const idx = candidates.findIndex((p) => p.id === tab.editorId);
    const next = candidates[(idx + 1) % candidates.length];
    switchTabEditor(tab.id, next.id);
  };

  const closeTab = (tabId: string) => {
    const current = tabs();
    const index = current.findIndex((t) => t.id === tabId);
    if (index === -1) return;

    const nextTabs = current.filter((t) => t.id !== tabId);
    setTabs(nextTabs);

    if (activeTabId() === tabId) {
      if (nextTabs.length === 0) {
        setActiveTabId(null);
        setStatusItems([]);
        activeSaveHandler = null;
      } else {
        const nextIndex = Math.min(index, nextTabs.length - 1);
        const nextTab = nextTabs[nextIndex];
        setActiveTabId(nextTab.id);
        ensureLoadedForProvider(nextTab.target.docId, nextTab.editorId);
      }
    }
  };

  const closeOtherTabs = (keepTabId: string) => {
    const target = tabs().find((t) => t.id === keepTabId);
    if (!target) return;
    setTabs([target]);
    activateTab(target.id);
  };

  const closeTabsToRight = (tabId: string) => {
    const current = tabs();
    const index = current.findIndex((t) => t.id === tabId);
    if (index === -1 || index === current.length - 1) return;

    const nextTabs = current.slice(0, index + 1);
    setTabs(nextTabs);

    const active = activeTabId();
    if (active && !nextTabs.some((t) => t.id === active)) {
      activateTab(tabId);
    }
  };

  const closeSavedTabs = () => {
    const current = tabs();
    const dirtyTabs = current.filter((t) => isTabDirty(t));
    if (dirtyTabs.length === current.length) return;

    setTabs(dirtyTabs);
    const active = activeTabId();
    if (dirtyTabs.length === 0) {
      setActiveTabId(null);
      setStatusItems([]);
      activeSaveHandler = null;
    } else if (active && !dirtyTabs.some((t) => t.id === active)) {
      activateTab(dirtyTabs[dirtyTabs.length - 1].id);
    }
  };

  const closeAllTabs = () => {
    setTabs([]);
    setActiveTabId(null);
    setStatusItems([]);
    activeSaveHandler = null;
  };

  const closeTabsForDocs = (docIds: readonly string[]) => {
    if (docIds.length === 0) return;
    const removedSet = new Set(docIds);
    const toClose = tabs()
      .filter((t) => removedSet.has(t.target.docId))
      .map((t) => t.id);
    for (const id of toClose) {
      closeTab(id);
    }
  };

  const handleFileRenamed = (docId: string) => {
    const doc = workspace.getDocument(docId);
    if (!doc) return;
    const defaultProvider = resolver.resolveDefault(doc);
    if (!defaultProvider) return;

    setTabs((prev) =>
      prev.map((t) => {
        if (t.target.docId !== docId) return t;
        const current = resolver.getProvider(t.editorId);
        if (
          !current ||
          !resolver.canOpenWith(t.editorId, doc) ||
          current.role === "fallback"
        ) {
          return t.editorId === defaultProvider.id
            ? t
            : { ...t, editorId: defaultProvider.id };
        }
        return t;
      }),
    );
  };

  const registerSaveHandler = (handler: (() => void) | null) => {
    activeSaveHandler = handler;
  };

  const saveActiveTab = () => {
    if (activeSaveHandler) {
      activeSaveHandler();
      return;
    }
    const doc = activeDoc();
    if (doc) {
      void workspace.saveDocument(doc.id);
    }
  };

  const isTabDirty = (tab: TabInstance): boolean => {
    const doc = workspace.getDocument(tab.target.docId);
    return doc ? isDocDirty(doc) : false;
  };

  const serializeTabs = (): {
    tabs: PersistedTabState[];
    activeTabPath: string | null;
  } => {
    const currentTabs = tabs();
    const persisted: PersistedTabState[] = [];
    let activeTabPath: string | null = null;
    const currentActiveId = activeTabId();

    for (const tab of currentTabs) {
      const doc = workspace.getDocument(tab.target.docId);
      if (!doc) continue;
      const docPath = getDocPath(doc);
      persisted.push({
        path: docPath,
        editorId: tab.editorId,
        preview: tab.preview,
      });
      if (tab.id === currentActiveId) {
        activeTabPath = docPath;
      }
    }

    return { tabs: persisted, activeTabPath };
  };

  const restoreTabs = (
    savedTabs: readonly PersistedTabState[],
    activeTabPath: string | null,
  ) => {
    const docByPath = new Map<string, NoteDocument>();
    for (const doc of workspace.documents) {
      docByPath.set(getDocPath(doc), doc);
    }

    const restored: TabInstance[] = [];
    const seenDocIds = new Set<string>();
    let nextActive: TabInstance | null = null;

    for (const entry of savedTabs) {
      const doc = docByPath.get(entry.path);
      if (!doc || seenDocIds.has(doc.id)) continue;

      const resolvedProvider =
        entry.editorId && resolver.canOpenWith(entry.editorId, doc)
          ? resolver.getProvider(entry.editorId)
          : resolver.resolveDefault(doc);
      if (!resolvedProvider) continue;

      seenDocIds.add(doc.id);
      const tab: TabInstance = {
        id: `tab-${tabSeq++}`,
        editorId: resolvedProvider.id,
        target: { kind: "file", docId: doc.id },
        preview: entry.preview,
      };
      restored.push(tab);
      if (activeTabPath && entry.path === activeTabPath) {
        nextActive = tab;
      }
    }

    if (!nextActive && restored.length > 0) {
      nextActive = restored[0];
    }

    setTabs(restored);
    setStatusItems([]);
    activeSaveHandler = null;
    setActiveTabId(nextActive?.id ?? null);

    if (nextActive) {
      ensureLoadedForProvider(nextActive.target.docId, nextActive.editorId);
    }
  };

  return {
    tabs,
    activeTabId,
    activeTab,
    activeDoc,
    activeDocId,
    activeProvider,
    activeAvailableEditors,
    statusItems,
    setStatusItems,
    getAvailableEditors,
    activateTab,
    pinTab,
    pinTabsForDoc,
    openFile,
    openLocation,
    pendingLocation,
    clearPendingLocation,
    switchTabEditor,
    cycleActiveTabEditor,
    closeTab,
    closeOtherTabs,
    closeTabsToRight,
    closeSavedTabs,
    closeAllTabs,
    closeTabsForDocs,
    handleFileRenamed,
    registerSaveHandler,
    saveActiveTab,
    isTabDirty,
    serializeTabs,
    restoreTabs,
  };
}

export type TabManager = ReturnType<typeof createTabManager>;
