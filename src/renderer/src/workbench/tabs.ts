import { createMemo, createSignal } from "solid-js";
import { isDocDirty, type WorkspaceState } from "../store/workspace";
import type { NoteDocument } from "../types";
import type {
  EditorProviderDefinition,
  StatusItem,
  TabInstance,
} from "./types";

export function createTabManager(
  providers: readonly EditorProviderDefinition[],
  workspace: WorkspaceState,
  initialDocIds: readonly string[] = [],
) {
  const providerMap = new Map<string, EditorProviderDefinition>();
  const sortedProviders = [...providers].sort(
    (a, b) => b.priority - a.priority,
  );
  for (const p of sortedProviders) {
    providerMap.set(p.id, p);
  }

  let tabSeq = 1;

  const getProvider = (
    editorId: string,
  ): EditorProviderDefinition | undefined => providerMap.get(editorId);

  /** Returns all providers capable of opening `doc`, sorted by priority descending. */
  const getMatchingProviders = (
    doc: NoteDocument,
  ): EditorProviderDefinition[] =>
    sortedProviders.filter((p) => p.canOpen(doc));

  /** Resolves the highest-priority matching provider (falling back to universal fallback). */
  const resolveDefaultProvider = (
    doc: NoteDocument,
  ): EditorProviderDefinition | undefined => {
    const matched = getMatchingProviders(doc);
    if (matched.length > 0) return matched[0];
    return sortedProviders.find((p) => p.isFallback) ?? sortedProviders[0];
  };

  const makeInitialTabs = (): TabInstance[] => {
    const list: TabInstance[] = [];
    for (const docId of initialDocIds) {
      const doc = workspace.getDocument(docId);
      if (!doc) continue;
      const provider = resolveDefaultProvider(doc);
      if (!provider) continue;
      list.push({
        id: `tab-${tabSeq++}`,
        editorId: provider.id,
        target: { kind: "file", docId },
      });
    }
    return list;
  };

  const seedTabs = makeInitialTabs();
  const [tabs, setTabs] = createSignal<TabInstance[]>(seedTabs);
  const [activeTabId, setActiveTabId] = createSignal<string | null>(
    seedTabs[0]?.id ?? null,
  );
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
      return providerMap.get(tab.editorId);
    },
  );

  const activeDocId = createMemo<string | null>(
    () => activeTab()?.target.docId ?? null,
  );

  const activateTab = (tabId: string) => {
    if (activeTabId() === tabId) return;
    setActiveTabId(tabId);
  };

  /**
   * Opens a file using the highest-priority matching editor (or `preferredEditorId`
   * if explicitly requested). Reuses an existing tab for the file when appropriate.
   */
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
      const provider = resolveDefaultProvider(doc);
      if (!provider) return;
      const nextTab: TabInstance = {
        id: `tab-${tabSeq++}`,
        editorId: provider.id,
        target: { kind: "file", docId },
      };
      setTabs((prev) => [...prev, nextTab]);
      setActiveTabId(nextTab.id);
      return;
    }

    const provider = providerMap.get(preferredEditorId);
    if (!provider) return;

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

    const nextTab: TabInstance = {
      id: `tab-${tabSeq++}`,
      editorId: preferredEditorId,
      target: { kind: "file", docId },
    };
    setTabs((prev) => [...prev, nextTab]);
    setActiveTabId(nextTab.id);
  };

  /** Switches the editor provider backing an existing tab in place. */
  const switchTabEditor = (tabId: string, editorId: string) => {
    if (!providerMap.has(editorId)) return;
    setTabs((prev) =>
      prev.map((t) => (t.id === tabId ? { ...t, editorId } : t)),
    );
  };

  /** Cycles through all compatible editors for the currently active tab. */
  const cycleActiveTabEditor = () => {
    const tab = activeTab();
    const doc = activeDoc();
    if (!tab || !doc) return;
    const candidates = getMatchingProviders(doc);
    if (candidates.length <= 1) return;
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
        setActiveTabId(nextTabs[nextIndex].id);
      }
    }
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

  /**
   * Re-evaluates default editor when a file's extension changes on rename,
   * if its current editor can no longer open the renamed file or a higher-priority
   * editor now matches (e.g. renaming notes.txt -> notes.md).
   */
  const handleFileRenamed = (docId: string) => {
    const doc = workspace.getDocument(docId);
    if (!doc) return;
    const defaultProvider = resolveDefaultProvider(doc);
    if (!defaultProvider) return;

    setTabs((prev) =>
      prev.map((t) => {
        if (t.target.docId !== docId) return t;
        const currentProvider = providerMap.get(t.editorId);
        if (
          !currentProvider ||
          !currentProvider.canOpen(doc) ||
          currentProvider.isFallback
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
      workspace.saveDocument(doc.id);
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
    statusItems,
    setStatusItems,
    getProvider,
    getMatchingProviders,
    resolveDefaultProvider,
    activateTab,
    openFile,
    switchTabEditor,
    cycleActiveTabEditor,
    closeTab,
    closeTabsForDocs,
    handleFileRenamed,
    registerSaveHandler,
    saveActiveTab,
    isTabDirty,
  };
}

export type TabManager = ReturnType<typeof createTabManager>;
