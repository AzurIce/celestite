import { createMemo, createSignal } from "solid-js";
import { isDocDirty, type WorkspaceState } from "../store/workspace";
import type { NoteDocument } from "../types";
import type {
  EditorProviderDefinition,
  EditorResolver,
  StatusItem,
  TabInstance,
} from "./types";

export function createTabManager(
  resolver: EditorResolver,
  workspace: WorkspaceState,
) {
  let tabSeq = 1;

  const [tabs, setTabs] = createSignal<TabInstance[]>([]);
  const [activeTabId, setActiveTabId] = createSignal<string | null>(null);
  const [statusItems, setStatusItems] = createSignal<StatusItem[]>([]);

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

  const openFile = (docId: string, preferredEditorId?: string) => {
    const doc = workspace.getDocument(docId);
    if (!doc) return;

    const currentTabs = tabs();

    if (!preferredEditorId) {
      const existing = currentTabs.find((t) => t.target.docId === docId);
      if (existing) {
        activateTab(existing.id);
        return;
      }
      const provider = resolver.resolveDefault(doc);
      if (!provider) return;
      ensureLoadedForProvider(docId, provider.id);
      const nextTab: TabInstance = {
        id: `tab-${tabSeq++}`,
        editorId: provider.id,
        target: { kind: "file", docId },
      };
      setTabs((prev) => [...prev, nextTab]);
      setActiveTabId(nextTab.id);
      return;
    }

    if (!resolver.getProvider(preferredEditorId)) return;

    const exact = currentTabs.find(
      (t) => t.target.docId === docId && t.editorId === preferredEditorId,
    );
    if (exact) {
      activateTab(exact.id);
      return;
    }

    const sameDoc = currentTabs.find((t) => t.target.docId === docId);
    if (sameDoc) {
      switchTabEditor(sameDoc.id, preferredEditorId);
      activateTab(sameDoc.id);
      return;
    }

    ensureLoadedForProvider(docId, preferredEditorId);
    const nextTab: TabInstance = {
      id: `tab-${tabSeq++}`,
      editorId: preferredEditorId,
      target: { kind: "file", docId },
    };
    setTabs((prev) => [...prev, nextTab]);
    setActiveTabId(nextTab.id);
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
    openFile,
    switchTabEditor,
    cycleActiveTabEditor,
    closeTab,
    closeAllTabs,
    closeTabsForDocs,
    handleFileRenamed,
    registerSaveHandler,
    saveActiveTab,
    isTabDirty,
  };
}

export type TabManager = ReturnType<typeof createTabManager>;
