import { createMemo, createSignal } from "solid-js";
import type {
  PersistedEditorLayout,
  PersistedEditorLayoutNode,
  PersistedTabState,
  WorkspaceSessionState,
} from "@shared/ipc";
import { MAX_PERSISTED_FILE_PROVIDERS } from "../../../shared/ipc";
import { getLspClient } from "../lsp/client";
import { getNotistClient } from "../notist/client";
import {
  getDocPath,
  isDocDirty,
  type WorkspaceState,
} from "../store/workspace";
import type { NoteDocument } from "../types";
import {
  activateTabInPane,
  canDropTabOnPane,
  canDropTabOnRoot,
  canDropViewOnPane,
  closeTabsInLayout,
  countDocTabRefs,
  createInitialEditorLayout,
  equalizeSplit,
  findPaneForTab,
  focusPane as focusPaneInLayout,
  getMultiViewDocIds,
  moveTabInLayout,
  normalizeEditorLayout,
  openNewTabInPane,
  resizeSplitPair,
  splitPaneWithDuplicateTab,
  splitPaneWithNewTab,
  splitPaneWithTab,
  splitRootWithNewTab,
  splitRootWithTab,
  updatePaneTabs,
  type DropPosition,
  type EditorLayoutState,
  type EditorPaneState,
  type LayoutIdGenerator,
  type LayoutNode,
  type TabDragPayload,
  type TabDropTarget,
  type ViewDragPayload,
} from "./editorLayout";
import type {
  EditorLocationTarget,
  EditorProviderDefinition,
  EditorResolver,
  OpenLocationOptions,
  StatusItem,
  TabInstance,
} from "./types";

export const TAB_DRAG_MIME = "application/x-celestite-tab";
export const FILE_DRAG_MIME = "application/x-celestite-file";

export interface OpenFileOptions {
  editorId?: string;
  preview?: boolean;
  paneId?: string;
  /** Persist explicit `editorId` choice as the file's remembered provider (e.g. context menu "Open as ..."). */
  rememberEditor?: boolean;
}

function touchFileProviderEntry(
  prev: Record<string, string>,
  relPath: string,
  editorId: string,
  maxEntries = MAX_PERSISTED_FILE_PROVIDERS,
): Record<string, string> {
  const keys = Object.keys(prev);
  if (
    prev[relPath] === editorId &&
    keys.length > 0 &&
    keys[keys.length - 1] === relPath &&
    keys.length <= maxEntries
  ) {
    return prev;
  }
  const next: Record<string, string> = {};
  for (const k of keys) {
    if (k === relPath) continue;
    next[k] = prev[k];
  }
  next[relPath] = editorId;
  const nextKeys = Object.keys(next);
  if (nextKeys.length > maxEntries) {
    const excess = nextKeys.length - maxEntries;
    for (let i = 0; i < excess; i += 1) {
      delete next[nextKeys[i]];
    }
  }
  return next;
}

function deleteFileProviderEntry(
  prev: Record<string, string>,
  relPath: string,
): Record<string, string> {
  if (!(relPath in prev)) return prev;
  const next = { ...prev };
  delete next[relPath];
  return next;
}

function sanitizeFileProvidersMap(
  raw: Record<string, string> | undefined,
  maxEntries = MAX_PERSISTED_FILE_PROVIDERS,
): Record<string, string> {
  if (!raw) return {};
  const ordered = new Map<string, string>();
  for (const [rawPath, rawEditorId] of Object.entries(raw)) {
    const cleanPath = rawPath.trim().replace(/^\/+|\/+$/g, "");
    const cleanEditorId =
      typeof rawEditorId === "string" ? rawEditorId.trim() : "";
    if (!cleanPath || !cleanEditorId) continue;
    ordered.delete(cleanPath);
    ordered.set(cleanPath, cleanEditorId);
  }
  const entries = Array.from(ordered.entries());
  const bounded =
    entries.length > maxEntries ? entries.slice(-maxEntries) : entries;
  return Object.fromEntries(bounded);
}

export function collectPersistedTabPaths(
  sessionState: WorkspaceSessionState,
): string[] {
  const paths = new Set<string>();
  for (const t of sessionState.tabs) {
    if (t.path) paths.add(t.path);
  }
  const visit = (node: PersistedEditorLayoutNode | undefined) => {
    if (!node) return;
    if (node.type === "pane") {
      for (const t of node.tabs) {
        if (t.path) paths.add(t.path);
      }
      return;
    }
    for (const child of node.children) {
      visit(child);
    }
  };
  visit(sessionState.editorLayout?.root);
  return [...paths];
}

export function createTabManager(
  resolver: EditorResolver,
  workspace: WorkspaceState,
) {
  let tabSeq = 1;
  let locationSeq = 1;
  let paneSeq = 2;
  let splitSeq = 1;

  const idGen: LayoutIdGenerator & { nextTabId: () => string } = {
    nextPaneId: () => `pane-${paneSeq++}`,
    nextSplitId: () => `split-${splitSeq++}`,
    nextTabId: () => `tab-${tabSeq++}`,
  };

  const [pendingLocation, setPendingLocation] =
    createSignal<EditorLocationTarget | null>(null);

  const [layoutState, setLayoutState] = createSignal<EditorLayoutState>(
    createInitialEditorLayout("pane-1"),
  );
  const [fileProviders, setFileProviders] = createSignal<
    Record<string, string>
  >({});
  const [statusItemsMap, setStatusItemsMap] = createSignal<
    Record<string, StatusItem[]>
  >({});

  // Drag & drop coordination
  const [draggingTab, setDraggingTab] = createSignal<TabDragPayload | null>(
    null,
  );
  const [draggingFileDocId, setDraggingFileDocId] = createSignal<string | null>(
    null,
  );
  const [draggingView, setDraggingView] = createSignal<ViewDragPayload | null>(
    null,
  );
  const [viewDragPos, setViewDragPos] = createSignal<{
    x: number;
    y: number;
  } | null>(null);
  const [dropTarget, setDropTarget] = createSignal<TabDropTarget | null>(null);

  const saveHandlersByTab = new Map<string, () => void>();
  const viewStateByTab = new Map<string, unknown>();

  const rootNode = createMemo<LayoutNode>(() => layoutState().root);

  const paneIds = createMemo<string[]>(() => Object.keys(layoutState().panes), {
    equals: (a, b) =>
      a.length === b.length && a.every((id, idx) => id === b[idx]),
  });

  const isMultiPane = createMemo(() => paneIds().length > 1);
  const activePaneId = createMemo(() => layoutState().activePaneId);

  const activePane = createMemo<EditorPaneState | undefined>(
    () => layoutState().panes[activePaneId()],
  );

  const getPane = (paneId: string): EditorPaneState | undefined =>
    layoutState().panes[paneId];

  const getPaneActiveTab = (paneId: string): TabInstance | undefined => {
    const pane = layoutState().panes[paneId];
    if (!pane || !pane.activeTabId) return undefined;
    return pane.tabs.find((t) => t.id === pane.activeTabId);
  };

  const getPaneActiveDoc = (paneId: string): NoteDocument | undefined => {
    const tab = getPaneActiveTab(paneId);
    return tab ? workspace.getDocument(tab.target.docId) : undefined;
  };

  const getPaneActiveProvider = (
    paneId: string,
  ): EditorProviderDefinition | undefined => {
    const tab = getPaneActiveTab(paneId);
    return tab ? resolver.getProvider(tab.editorId) : undefined;
  };

  const getPaneAvailableEditors = (
    paneId: string,
  ): EditorProviderDefinition[] => {
    const doc = getPaneActiveDoc(paneId);
    return doc ? resolver.getAvailableEditors(doc) : [];
  };

  /** Tabs of the currently focused pane (keeps backwards compatibility). */
  const tabs = createMemo<TabInstance[]>(() => activePane()?.tabs ?? []);

  /** All tabs across every open pane. */
  const allTabs = createMemo<TabInstance[]>(() => {
    const list: TabInstance[] = [];
    for (const pane of Object.values(layoutState().panes)) {
      list.push(...pane.tabs);
    }
    return list;
  });

  const activeTabId = createMemo<string | null>(
    () => activePane()?.activeTabId ?? null,
  );

  const activeTab = createMemo<TabInstance | undefined>(() => {
    const pane = activePane();
    if (!pane || !pane.activeTabId) return undefined;
    return pane.tabs.find((t) => t.id === pane.activeTabId);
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

  const statusItems = createMemo<StatusItem[]>(() => {
    const id = activeTabId();
    if (!id) return [];
    return statusItemsMap()[id] ?? [];
  });

  const isDraggingAnything = createMemo(
    () =>
      draggingTab() !== null ||
      draggingFileDocId() !== null ||
      draggingView() !== null,
  );

  const multiViewDocIds = createMemo<ReadonlySet<string>>(() =>
    getMultiViewDocIds(layoutState()),
  );

  const getProviderLabel = (editorId: string): string | undefined =>
    resolver.getProvider(editorId)?.label;

  const getAvailableEditors = (doc: NoteDocument) =>
    resolver.getAvailableEditors(doc);

  const findTabById = (tabId: string): TabInstance | undefined =>
    findPaneForTab(layoutState(), tabId)?.tab;

  const ensureLoadedForProvider = (docId: string, editorId: string) => {
    const provider = resolver.getProvider(editorId);
    const doc = workspace.getDocument(docId);
    if (provider?.loadsText !== false) {
      if (doc?.loaded) {
        void workspace.reconcileDocumentFromDisk(docId);
      } else {
        void workspace.ensureDocumentLoaded(docId);
      }
    } else if (doc) {
      void workspace.reconcileDocumentFromDisk(docId);
    }
  };

  const getOpenDocIds = (): ReadonlySet<string> => {
    const ids = new Set<string>();
    for (const pane of Object.values(layoutState().panes)) {
      for (const tab of pane.tabs) {
        ids.add(tab.target.docId);
      }
    }
    return ids;
  };

  const cleanupClosedTabResources = (closedTabIds: readonly string[]) => {
    if (closedTabIds.length === 0) return;
    let statusChanged = false;
    for (const id of closedTabIds) {
      saveHandlersByTab.delete(id);
      viewStateByTab.delete(id);
      if (id in statusItemsMap()) {
        statusChanged = true;
      }
    }
    if (statusChanged) {
      setStatusItemsMap((prev) => {
        const next = { ...prev };
        for (const id of closedTabIds) {
          delete next[id];
        }
        return next;
      });
    }
  };

  const focusPane = (paneId: string) => {
    setLayoutState((prev) => focusPaneInLayout(prev, paneId));
  };

  const activateTab = (tabId: string, paneId?: string) => {
    const state = layoutState();
    const resolvedPaneId = paneId ?? findPaneForTab(state, tabId)?.pane.id;
    if (!resolvedPaneId) return;
    const pane = state.panes[resolvedPaneId];
    const tab = pane?.tabs.find((t) => t.id === tabId);
    if (tab) {
      ensureLoadedForProvider(tab.target.docId, tab.editorId);
    }
    setLayoutState((prev) => activateTabInPane(prev, resolvedPaneId, tabId));
  };

  const pinTab = (tabId: string) => {
    setLayoutState((prev) => {
      const found = findPaneForTab(prev, tabId);
      if (!found || !found.tab.preview) return prev;
      return updatePaneTabs(
        prev,
        found.pane.id,
        (pane) => ({
          ...pane,
          tabs: pane.tabs.map((t) =>
            t.id === tabId ? { ...t, preview: false } : t,
          ),
        }),
        idGen.nextPaneId,
      );
    });
  };

  const pinTabsForDoc = (docId: string) => {
    setLayoutState((prev) => {
      let changed = false;
      const nextPanes: Record<string, EditorPaneState> = { ...prev.panes };
      for (const [paneId, pane] of Object.entries(prev.panes)) {
        if (!pane.tabs.some((t) => t.target.docId === docId && t.preview)) {
          continue;
        }
        changed = true;
        nextPanes[paneId] = {
          ...pane,
          tabs: pane.tabs.map((t) =>
            t.target.docId === docId && t.preview
              ? { ...t, preview: false }
              : t,
          ),
        };
      }
      return changed ? { ...prev, panes: nextPanes } : prev;
    });
  };

  const isTextEditorTab = (editorId: string): boolean => {
    const provider = resolver.getProvider(editorId);
    return Boolean(
      provider &&
      provider.isTextEditor !== false &&
      provider.loadsText !== false,
    );
  };

  const rememberFileProvider = (doc: NoteDocument, editorId: string) => {
    if (doc.virtualUri) return;
    const relPath = getDocPath(doc);
    if (!relPath) return;
    const defaultId = resolver.resolveDefault(doc)?.id;
    if (defaultId && editorId === defaultId) {
      setFileProviders((prev) => deleteFileProviderEntry(prev, relPath));
      return;
    }
    setFileProviders((prev) => touchFileProviderEntry(prev, relPath, editorId));
  };

  const clearFileProvider = (relPath: string) => {
    if (!relPath) return;
    setFileProviders((prev) => deleteFileProviderEntry(prev, relPath));
  };

  const resolvePreferredProvider = (
    doc: NoteDocument,
    options: { preferTextEditor?: boolean; touchLru?: boolean } = {},
  ): EditorProviderDefinition | undefined => {
    if (!doc.virtualUri) {
      const relPath = getDocPath(doc);
      const rememberedId = relPath ? fileProviders()[relPath] : undefined;
      if (rememberedId) {
        if (!options.preferTextEditor || isTextEditorTab(rememberedId)) {
          if (resolver.canOpenWith(rememberedId, doc)) {
            const provider = resolver.getProvider(rememberedId);
            if (provider) {
              if (options.touchLru) {
                setFileProviders((prev) =>
                  touchFileProviderEntry(prev, relPath, rememberedId),
                );
              }
              return provider;
            }
          }
        }
      }
    }
    return resolver.resolveDefault(doc);
  };

  const openFile = (docId: string, options: OpenFileOptions = {}) => {
    const doc = workspace.getDocument(docId);
    if (!doc) return;

    const preview = options.preview ?? false;
    const preferredEditorId = options.editorId;
    const rememberEditor = options.rememberEditor ?? false;
    const state = layoutState();
    const targetPaneId =
      options.paneId && state.panes[options.paneId]
        ? options.paneId
        : state.activePaneId;
    const targetPane = state.panes[targetPaneId];
    if (!targetPane) return;

    // Deduplicate within the target pane (allows opening the same file across different panes)
    const activeInPane = targetPane.tabs.find(
      (t) => t.id === targetPane.activeTabId,
    );
    const existing = preferredEditorId
      ? (targetPane.tabs.find(
          (t) => t.target.docId === docId && t.editorId === preferredEditorId,
        ) ?? targetPane.tabs.find((t) => t.target.docId === docId))
      : activeInPane?.target.docId === docId
        ? activeInPane
        : targetPane.tabs.find((t) => t.target.docId === docId);

    if (existing) {
      if (
        preferredEditorId &&
        resolver.canOpenWith(preferredEditorId, doc) &&
        resolver.getProvider(preferredEditorId)
      ) {
        if (existing.editorId !== preferredEditorId) {
          switchTabEditor(existing.id, preferredEditorId, {
            remember: rememberEditor,
          });
        } else if (rememberEditor) {
          rememberFileProvider(doc, preferredEditorId);
        }
      }
      if (!preview && existing.preview) {
        pinTab(existing.id);
      }
      activateTab(existing.id, targetPaneId);
      return;
    }

    const explicitValid = Boolean(
      preferredEditorId &&
      resolver.canOpenWith(preferredEditorId, doc) &&
      resolver.getProvider(preferredEditorId),
    );
    const provider = explicitValid
      ? resolver.getProvider(preferredEditorId!)
      : resolvePreferredProvider(doc, { touchLru: true });
    if (!provider) return;

    if (explicitValid && rememberEditor) {
      rememberFileProvider(doc, provider.id);
    }

    ensureLoadedForProvider(docId, provider.id);

    const nextTab: TabInstance = {
      id: idGen.nextTabId(),
      editorId: provider.id,
      target: { kind: "file", docId },
      preview,
    };

    let replacedPreviewId: string | null = null;
    setLayoutState((prev) => {
      const pane = prev.panes[targetPaneId];
      if (!pane) return prev;
      let nextTabs: TabInstance[];
      if (preview) {
        const previewIdx = pane.tabs.findIndex((t) => t.preview);
        if (previewIdx !== -1) {
          replacedPreviewId = pane.tabs[previewIdx].id;
          nextTabs = pane.tabs.map((t, idx) =>
            idx === previewIdx ? nextTab : t,
          );
        } else {
          nextTabs = [...pane.tabs, nextTab];
        }
      } else {
        nextTabs = [...pane.tabs, nextTab];
      }
      const focused = focusPaneInLayout(prev, targetPaneId);
      return {
        ...focused,
        panes: {
          ...focused.panes,
          [targetPaneId]: {
            ...pane,
            tabs: nextTabs,
            activeTabId: nextTab.id,
          },
        },
      };
    });

    if (replacedPreviewId) {
      cleanupClosedTabResources([replacedPreviewId]);
    }
  };

  const openLocation = (
    relPath: string,
    line: number,
    character: number,
    paneIdOrOptions?: string | OpenLocationOptions,
  ) => {
    const opts: OpenLocationOptions =
      typeof paneIdOrOptions === "string"
        ? { paneId: paneIdOrOptions }
        : (paneIdOrOptions ?? {});
    const requestedPaneId = opts.paneId ?? activePaneId();
    void workspace.ensureDocumentByPath(relPath).then((doc) => {
      if (!doc) return;
      let targetPaneId = requestedPaneId;
      let matchedExistingTab: TabInstance | undefined;

      if (opts.preferTextEditorPane) {
        const state = layoutState();
        // Prefer a pane whose active tab already edits this doc in a text/code editor
        for (const [pId, pane] of Object.entries(state.panes)) {
          const active = pane.tabs.find((t) => t.id === pane.activeTabId);
          if (
            active &&
            active.target.docId === doc.id &&
            isTextEditorTab(active.editorId)
          ) {
            targetPaneId = pId;
            matchedExistingTab = active;
            break;
          }
        }
        if (!matchedExistingTab) {
          for (const [pId, pane] of Object.entries(state.panes)) {
            const tab = pane.tabs.find(
              (t) => t.target.docId === doc.id && isTextEditorTab(t.editorId),
            );
            if (tab) {
              targetPaneId = pId;
              matchedExistingTab = tab;
              break;
            }
          }
        }
      }

      if (matchedExistingTab) {
        activateTab(matchedExistingTab.id, targetPaneId);
      } else {
        const preferredEditorId = opts.preferTextEditorPane
          ? resolvePreferredProvider(doc, {
              preferTextEditor: true,
              touchLru: true,
            })?.id
          : undefined;
        openFile(doc.id, {
          preview: false,
          paneId: targetPaneId,
          rememberEditor: false,
          ...(preferredEditorId ? { editorId: preferredEditorId } : {}),
        });
      }

      setPendingLocation({
        docId: doc.id,
        paneId: targetPaneId,
        line,
        character,
        ...(opts.endLine !== undefined ? { endLine: opts.endLine } : {}),
        ...(opts.endCharacter !== undefined
          ? { endCharacter: opts.endCharacter }
          : {}),
        ...(opts.highlightFlash ? { highlightFlash: true } : {}),
        seq: locationSeq++,
      });
    });
  };

  const openVirtualLocation = (
    uri: string,
    line: number,
    character: number,
    paneId?: string,
  ) => {
    const targetPaneId = paneId ?? activePaneId();
    const expectedRoot = workspace.rootPath();
    void getNotistClient()
      .readVirtualDocument(uri)
      .then((res) => {
        if (workspace.rootPath() !== expectedRoot) return;
        if (!res) {
          getLspClient().flashStatusNotice(
            `Unable to read virtual document: ${uri}`,
          );
          return;
        }
        const doc = workspace.ensureVirtualDocument(
          res.uri || uri,
          res.text,
          res.readOnly,
        );
        if (!doc) return;
        openFile(doc.id, {
          editorId: "plain-text",
          preview: false,
          paneId: targetPaneId,
        });
        setPendingLocation({
          docId: doc.id,
          paneId: targetPaneId,
          line,
          character,
          seq: locationSeq++,
        });
      });
  };

  const clearPendingLocation = (seq: number) => {
    setPendingLocation((prev) => (prev && prev.seq === seq ? null : prev));
  };

  const switchTabEditor = (
    tabId: string,
    editorId: string,
    options?: { remember?: boolean },
  ) => {
    if (!resolver.getProvider(editorId)) return;
    const found = findPaneForTab(layoutState(), tabId);
    if (!found) return;
    ensureLoadedForProvider(found.tab.target.docId, editorId);
    viewStateByTab.delete(tabId);
    if (options?.remember !== false) {
      const doc = workspace.getDocument(found.tab.target.docId);
      if (doc) {
        rememberFileProvider(doc, editorId);
      }
    }
    setLayoutState((prev) =>
      updatePaneTabs(
        prev,
        found.pane.id,
        (pane) => ({
          ...pane,
          tabs: pane.tabs.map((t) => (t.id === tabId ? { ...t, editorId } : t)),
        }),
        idGen.nextPaneId,
      ),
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

  const closeTabs = (tabIds: readonly string[]) => {
    if (tabIds.length === 0) return;
    const unreferencedDocIds = getUnreferencedDocIdsAfterClose(tabIds);
    setLayoutState((prev) => closeTabsInLayout(prev, tabIds, idGen.nextPaneId));
    cleanupClosedTabResources(tabIds);
    for (const docId of unreferencedDocIds) {
      workspace.removeOrphanedDocument(docId);
    }
    // Ensure newly activated tabs across panes are loaded
    const nextState = layoutState();
    for (const pane of Object.values(nextState.panes)) {
      const nextActive = pane.tabs.find((t) => t.id === pane.activeTabId);
      if (nextActive) {
        ensureLoadedForProvider(nextActive.target.docId, nextActive.editorId);
      }
    }
  };

  const closeTab = (tabId: string) => {
    closeTabs([tabId]);
  };

  const closeOtherTabs = (keepTabId: string, paneId?: string) => {
    const state = layoutState();
    const resolvedPaneId = paneId ?? findPaneForTab(state, keepTabId)?.pane.id;
    if (!resolvedPaneId) return;
    const pane = state.panes[resolvedPaneId];
    if (!pane) return;
    const closing = pane.tabs
      .filter((t) => t.id !== keepTabId)
      .map((t) => t.id);
    if (closing.length > 0) {
      closeTabs(closing);
    }
    activateTab(keepTabId, resolvedPaneId);
  };

  const closeTabsToRight = (tabId: string, paneId?: string) => {
    const state = layoutState();
    const resolvedPaneId = paneId ?? findPaneForTab(state, tabId)?.pane.id;
    if (!resolvedPaneId) return;
    const pane = state.panes[resolvedPaneId];
    if (!pane) return;
    const idx = pane.tabs.findIndex((t) => t.id === tabId);
    if (idx === -1 || idx === pane.tabs.length - 1) return;
    const closing = pane.tabs.slice(idx + 1).map((t) => t.id);
    closeTabs(closing);
  };

  const closeSavedTabs = (paneId?: string) => {
    const state = layoutState();
    const targetPaneId = paneId ?? state.activePaneId;
    const pane = state.panes[targetPaneId];
    if (!pane) return;
    const closing = pane.tabs.filter((t) => !isTabDirty(t)).map((t) => t.id);
    if (closing.length > 0) {
      closeTabs(closing);
    }
  };

  const closeAllTabs = (paneId?: string) => {
    const state = layoutState();
    if (paneId) {
      const pane = state.panes[paneId];
      if (!pane) return;
      closeTabs(pane.tabs.map((t) => t.id));
      return;
    }
    const allIds = allTabs().map((t) => t.id);
    const allDocIds = Array.from(getOpenDocIds());
    saveHandlersByTab.clear();
    viewStateByTab.clear();
    setStatusItemsMap({});
    setLayoutState(createInitialEditorLayout("pane-1"));
    cleanupClosedTabResources(allIds);
    for (const docId of allDocIds) {
      workspace.removeOrphanedDocument(docId);
    }
  };

  const closeTabsForDocs = (docIds: readonly string[]) => {
    if (docIds.length === 0) return;
    const removedSet = new Set(docIds);
    const toClose = allTabs()
      .filter((t) => removedSet.has(t.target.docId))
      .map((t) => t.id);
    closeTabs(toClose);
  };

  /**
   * Returns dirty docIds that will have ZERO remaining open tabs after closing `tabIds`.
   * Prevents prompting "Unsaved changes" when the same dirty document stays open in another pane.
   */
  const getUnreferencedDocIdsAfterClose = (
    closingTabIds: readonly string[],
  ): string[] => {
    const state = layoutState();
    const closingSet = new Set(closingTabIds);
    const affectedDocs = new Set<string>();
    for (const pane of Object.values(state.panes)) {
      for (const tab of pane.tabs) {
        if (closingSet.has(tab.id)) {
          affectedDocs.add(tab.target.docId);
        }
      }
    }
    const unreferenced: string[] = [];
    for (const docId of affectedDocs) {
      if (countDocTabRefs(state, docId, closingSet) === 0) {
        unreferenced.push(docId);
      }
    }
    return unreferenced;
  };

  const handlePathsRenamed = (
    oldPath: string,
    newPath: string,
    isFolder: boolean,
  ) => {
    if (!oldPath || !newPath || oldPath === newPath) return;
    setFileProviders((prev) => {
      const keys = Object.keys(prev);
      if (keys.length === 0) return prev;
      const prefix = `${oldPath}/`;
      let changed = false;
      const ordered = new Map<string, string>();

      for (const key of keys) {
        const editorId = prev[key];
        let nextKey = key;
        if (!isFolder && key === oldPath) {
          nextKey = newPath;
          changed = true;
        } else if (isFolder && key.startsWith(prefix)) {
          nextKey = `${newPath}/${key.slice(prefix.length)}`;
          changed = true;
        }

        if (nextKey !== key) {
          const doc = workspace.documents.find(
            (d) => !d.virtualUri && getDocPath(d) === nextKey,
          );
          if (doc) {
            if (
              !resolver.canOpenWith(editorId, doc) ||
              editorId === resolver.resolveDefault(doc)?.id
            ) {
              continue;
            }
          }
        }

        ordered.delete(nextKey);
        ordered.set(nextKey, editorId);
      }

      return changed ? Object.fromEntries(ordered) : prev;
    });
  };

  const handlePathsDeleted = (path: string, isFolder: boolean) => {
    if (!path) return;
    setFileProviders((prev) => {
      const keys = Object.keys(prev);
      if (keys.length === 0) return prev;
      const prefix = `${path}/`;
      let changed = false;
      const next: Record<string, string> = {};
      for (const key of keys) {
        const matches = isFolder
          ? key === path || key.startsWith(prefix)
          : key === path;
        if (matches) {
          changed = true;
          continue;
        }
        next[key] = prev[key];
      }
      return changed ? next : prev;
    });
  };

  const restoreFileProviders = (saved?: Record<string, string>) => {
    setFileProviders(sanitizeFileProvidersMap(saved));
  };

  const handleFileRenamed = (docId: string) => {
    const doc = workspace.getDocument(docId);
    if (!doc) return;
    const defaultProvider = resolver.resolveDefault(doc);
    if (!defaultProvider) return;

    setLayoutState((prev) => {
      let changed = false;
      const nextPanes: Record<string, EditorPaneState> = { ...prev.panes };
      for (const [paneId, pane] of Object.entries(prev.panes)) {
        let paneChanged = false;
        const nextTabs = pane.tabs.map((t) => {
          if (t.target.docId !== docId) return t;
          const current = resolver.getProvider(t.editorId);
          if (
            !current ||
            !resolver.canOpenWith(t.editorId, doc) ||
            current.role === "fallback"
          ) {
            if (t.editorId !== defaultProvider.id) {
              paneChanged = true;
              return { ...t, editorId: defaultProvider.id };
            }
          }
          return t;
        });
        if (paneChanged) {
          changed = true;
          nextPanes[paneId] = { ...pane, tabs: nextTabs };
        }
      }
      return changed ? { ...prev, panes: nextPanes } : prev;
    });
  };

  // Multi-pane operations
  const moveTab = (
    sourcePaneId: string,
    tabId: string,
    targetPaneId: string,
    insertIndex?: number,
  ) => {
    const prevState = layoutState();
    const nextState = moveTabInLayout(
      prevState,
      sourcePaneId,
      tabId,
      targetPaneId,
      insertIndex,
      idGen.nextPaneId,
    );
    if (nextState === prevState) return;

    // If a duplicate tab was merged/removed, clean up its cached resources
    const stillExists = Boolean(findPaneForTab(nextState, tabId));
    setLayoutState(nextState);
    if (!stillExists) {
      cleanupClosedTabResources([tabId]);
    }
  };

  const splitTab = (
    paneId: string,
    tabId: string,
    position: Exclude<DropPosition, "center">,
  ) => {
    const result = splitPaneWithDuplicateTab(
      layoutState(),
      paneId,
      tabId,
      position,
      idGen,
    );
    if (!result) return;
    setLayoutState(result.state);
    const newTab = findPaneForTab(result.state, result.newTabId)?.tab;
    if (newTab) {
      ensureLoadedForProvider(newTab.target.docId, newTab.editorId);
    }
  };

  /**
   * Opens `docId` with a specific `editorId` in a split pane alongside the active
   * pane (or activates it if already open with that editor in any pane).
   */
  const openSplitEditor = (
    docId: string,
    editorId: string,
    position: Exclude<DropPosition, "center"> = "right",
  ) => {
    if (!resolver.getProvider(editorId)) return;
    const doc = workspace.getDocument(docId);
    if (!doc) return;

    const state = layoutState();
    for (const [pId, pane] of Object.entries(state.panes)) {
      const existing = pane.tabs.find(
        (t) => t.target.docId === docId && t.editorId === editorId,
      );
      if (existing) {
        activateTab(existing.id, pId);
        return;
      }
    }

    ensureLoadedForProvider(docId, editorId);
    const nextTab: TabInstance = {
      id: idGen.nextTabId(),
      editorId,
      target: { kind: "file", docId },
      preview: false,
    };
    const nextState = splitPaneWithNewTab(
      state,
      state.activePaneId,
      position,
      nextTab,
      idGen,
    );
    setLayoutState(nextState);
  };

  const resizeSplit = (
    splitId: string,
    sashIndex: number,
    deltaRatio: number,
    minFirstRatio: number,
    minSecondRatio: number,
  ) => {
    setLayoutState((prev) =>
      resizeSplitPair(
        prev,
        splitId,
        sashIndex,
        deltaRatio,
        minFirstRatio,
        minSecondRatio,
      ),
    );
  };

  const resetSplitSizes = (splitId: string) => {
    setLayoutState((prev) => equalizeSplit(prev, splitId));
  };

  // Drag & drop actions
  const startDragTab = (sourcePaneId: string, tabId: string) => {
    setDraggingFileDocId(null);
    setDraggingView(null);
    setViewDragPos(null);
    setDraggingTab({ sourcePaneId, tabId });
    setDropTarget(null);
  };

  const endDragTab = () => {
    setDraggingTab(null);
    setDropTarget(null);
  };

  const startDragFile = (docId: string) => {
    setDraggingTab(null);
    setDraggingView(null);
    setViewDragPos(null);
    setDraggingFileDocId(docId);
    setDropTarget(null);
  };

  const endDragFile = () => {
    setDraggingFileDocId(null);
    setDropTarget(null);
  };

  const startDragView = (
    payload: ViewDragPayload,
    pos?: { x: number; y: number },
  ) => {
    setDraggingTab(null);
    setDraggingFileDocId(null);
    setDraggingView(payload);
    setViewDragPos(pos ?? null);
    setDropTarget(null);
  };

  const updateViewDragPos = (pos: { x: number; y: number }) => {
    setViewDragPos(pos);
  };

  const endDragView = () => {
    setDraggingView(null);
    setViewDragPos(null);
    setDropTarget(null);
  };

  const endAllDrags = () => {
    setDraggingTab(null);
    setDraggingFileDocId(null);
    setDraggingView(null);
    setViewDragPos(null);
    setDropTarget(null);
  };

  const canDropOnPane = (
    targetPaneId: string,
    position: DropPosition,
  ): boolean => {
    const draggedTab = draggingTab();
    if (draggedTab) {
      return canDropTabOnPane(
        layoutState(),
        draggedTab.sourcePaneId,
        targetPaneId,
        position,
      );
    }
    const draggedView = draggingView();
    if (draggedView) {
      return canDropViewOnPane(
        layoutState(),
        draggedView.docId,
        draggedView.editorId,
        targetPaneId,
        position,
      );
    }
    if (draggingFileDocId()) {
      return Boolean(layoutState().panes[targetPaneId]);
    }
    return false;
  };

  const canDropOnRoot = (): boolean => {
    const draggedTab = draggingTab();
    if (draggedTab) {
      return canDropTabOnRoot(layoutState(), draggedTab.sourcePaneId);
    }
    if (draggingView()) {
      return Object.keys(layoutState().panes).length > 1;
    }
    if (draggingFileDocId()) {
      return Object.keys(layoutState().panes).length > 1;
    }
    return false;
  };

  const commitDrop = (target: TabDropTarget) => {
    const draggedTab = draggingTab();
    if (draggedTab) {
      const prevState = layoutState();
      let nextState = prevState;

      if (target.kind === "tabbar") {
        nextState = moveTabInLayout(
          prevState,
          draggedTab.sourcePaneId,
          draggedTab.tabId,
          target.paneId,
          target.insertIndex,
          idGen.nextPaneId,
        );
      } else if (target.kind === "pane") {
        if (target.position === "center") {
          nextState = moveTabInLayout(
            prevState,
            draggedTab.sourcePaneId,
            draggedTab.tabId,
            target.paneId,
            undefined,
            idGen.nextPaneId,
          );
        } else {
          nextState = splitPaneWithTab(
            prevState,
            draggedTab.sourcePaneId,
            draggedTab.tabId,
            target.paneId,
            target.position,
            idGen,
          );
        }
      } else if (target.kind === "root") {
        nextState = splitRootWithTab(
          prevState,
          draggedTab.sourcePaneId,
          draggedTab.tabId,
          target.position,
          idGen,
        );
      }

      if (nextState !== prevState) {
        const stillExists = Boolean(
          findPaneForTab(nextState, draggedTab.tabId),
        );
        setLayoutState(nextState);
        if (!stillExists) {
          cleanupClosedTabResources([draggedTab.tabId]);
        }
      }
      endAllDrags();
      return;
    }

    const draggedView = draggingView();
    if (draggedView) {
      const doc = workspace.getDocument(draggedView.docId);
      const provider = resolver.getProvider(draggedView.editorId);
      if (doc && provider && resolver.canOpenWith(provider.id, doc)) {
        ensureLoadedForProvider(doc.id, provider.id);
        const newTab: TabInstance = {
          id: idGen.nextTabId(),
          editorId: provider.id,
          target: { kind: "file", docId: doc.id },
          preview: false,
        };
        if (
          target.kind === "tabbar" ||
          (target.kind === "pane" && target.position === "center")
        ) {
          const insertIndex =
            target.kind === "tabbar" ? target.insertIndex : undefined;
          setLayoutState(
            (prev) =>
              openNewTabInPane(prev, target.paneId, newTab, insertIndex).state,
          );
        } else if (target.kind === "pane") {
          setLayoutState((prev) =>
            splitPaneWithNewTab(
              prev,
              target.paneId,
              target.position as Exclude<DropPosition, "center">,
              newTab,
              idGen,
            ),
          );
        } else if (target.kind === "root") {
          setLayoutState((prev) =>
            splitRootWithNewTab(prev, target.position, newTab, idGen),
          );
        }
      }
      endAllDrags();
      return;
    }

    const draggedDocId = draggingFileDocId();
    if (draggedDocId) {
      const doc = workspace.getDocument(draggedDocId);
      const provider = doc
        ? resolvePreferredProvider(doc, { touchLru: true })
        : undefined;
      if (doc && provider) {
        if (
          target.kind === "tabbar" ||
          (target.kind === "pane" && target.position === "center")
        ) {
          openFile(draggedDocId, {
            paneId: target.paneId,
            preview: false,
          });
        } else {
          ensureLoadedForProvider(draggedDocId, provider.id);
          const newTab: TabInstance = {
            id: idGen.nextTabId(),
            editorId: provider.id,
            target: { kind: "file", docId: draggedDocId },
            preview: false,
          };
          if (target.kind === "pane") {
            setLayoutState((prev) =>
              splitPaneWithNewTab(
                prev,
                target.paneId,
                target.position as Exclude<DropPosition, "center">,
                newTab,
                idGen,
              ),
            );
          } else if (target.kind === "root") {
            setLayoutState((prev) =>
              splitRootWithNewTab(prev, target.position, newTab, idGen),
            );
          }
        }
      }
      endAllDrags();
    }
  };

  // Per-tab status / save / viewState hooks
  const setTabStatusItems = (tabId: string, items: StatusItem[]) => {
    setStatusItemsMap((prev) => {
      if (items.length === 0) {
        if (!(tabId in prev)) return prev;
        const next = { ...prev };
        delete next[tabId];
        return next;
      }
      return { ...prev, [tabId]: items };
    });
  };

  const setStatusItems = (items: StatusItem[]) => {
    const id = activeTabId();
    if (!id) return;
    setTabStatusItems(id, items);
  };

  const registerTabSaveHandler = (
    tabId: string,
    handler: (() => void) | null,
  ) => {
    if (handler) {
      saveHandlersByTab.set(tabId, handler);
    } else {
      saveHandlersByTab.delete(tabId);
    }
  };

  const registerSaveHandler = (handler: (() => void) | null) => {
    const id = activeTabId();
    if (!id) return;
    registerTabSaveHandler(id, handler);
  };

  const getTabViewState = <T>(tabId: string): T | undefined =>
    viewStateByTab.get(tabId) as T | undefined;

  const setTabViewState = <T>(tabId: string, state: T) => {
    viewStateByTab.set(tabId, state);
  };

  const saveActiveTab = () => {
    const id = activeTabId();
    const customHandler = id ? saveHandlersByTab.get(id) : undefined;
    if (customHandler) {
      customHandler();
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
    editorLayout: PersistedEditorLayout;
  } => {
    const state = layoutState();

    const serializeNode = (node: LayoutNode): PersistedEditorLayoutNode => {
      if (node.type === "pane") {
        const pane = state.panes[node.paneId];
        const persistedTabs: PersistedTabState[] = [];
        let paneActivePath: string | null = null;
        let paneActiveEditorId: string | undefined;

        if (pane) {
          for (const tab of pane.tabs) {
            const doc = workspace.getDocument(tab.target.docId);
            if (!doc || doc.virtualUri) continue;
            const docPath = getDocPath(doc);
            persistedTabs.push({
              path: docPath,
              editorId: tab.editorId,
              preview: tab.preview,
            });
            if (tab.id === pane.activeTabId) {
              paneActivePath = docPath;
              paneActiveEditorId = tab.editorId;
            }
          }
        }

        return paneActiveEditorId
          ? {
              type: "pane",
              id: node.paneId,
              tabs: persistedTabs,
              activeTabPath: paneActivePath,
              activeTabEditorId: paneActiveEditorId,
            }
          : {
              type: "pane",
              id: node.paneId,
              tabs: persistedTabs,
              activeTabPath: paneActivePath,
            };
      }

      return {
        type: "split",
        direction: node.direction,
        sizes: [...node.sizes],
        children: node.children.map(serializeNode),
      };
    };

    const editorLayout: PersistedEditorLayout = {
      root: serializeNode(state.root),
      activePaneId: state.activePaneId,
    };

    // Populate legacy flat `tabs` and `activeTabPath` from active pane for backwards compatibility
    const flatTabs: PersistedTabState[] = [];
    const seenFlat = new Set<string>();
    let activeTabPath: string | null = null;
    const focused = state.panes[state.activePaneId];
    if (focused) {
      for (const tab of focused.tabs) {
        const doc = workspace.getDocument(tab.target.docId);
        if (!doc || doc.virtualUri) continue;
        const docPath = getDocPath(doc);
        if (!seenFlat.has(docPath)) {
          seenFlat.add(docPath);
          flatTabs.push({
            path: docPath,
            editorId: tab.editorId,
            preview: tab.preview,
          });
        }
        if (tab.id === focused.activeTabId) {
          activeTabPath = docPath;
        }
      }
    }

    return { tabs: flatTabs, activeTabPath, editorLayout };
  };

  const restoreTabs = (
    savedTabs: readonly PersistedTabState[],
    activeTabPath: string | null,
    savedEditorLayout?: PersistedEditorLayout,
  ) => {
    const docByPath = new Map<string, NoteDocument>();
    for (const doc of workspace.documents) {
      docByPath.set(getDocPath(doc), doc);
    }

    const restorePaneEntries = (
      entries: readonly PersistedTabState[],
      preferredPath: string | null,
      preferredEditorId?: string,
    ): { tabs: TabInstance[]; activeTabId: string | null } => {
      const restored: TabInstance[] = [];
      const seenKeys = new Set<string>();
      let nextActive: TabInstance | null = null;

      for (const entry of entries) {
        const doc = docByPath.get(entry.path);
        if (!doc) continue;

        const resolvedProvider =
          entry.editorId && resolver.canOpenWith(entry.editorId, doc)
            ? resolver.getProvider(entry.editorId)
            : resolver.resolveDefault(doc);
        if (!resolvedProvider) continue;

        const key = `${doc.id}\0${resolvedProvider.id}`;
        if (seenKeys.has(key)) continue;
        seenKeys.add(key);

        const tab: TabInstance = {
          id: idGen.nextTabId(),
          editorId: resolvedProvider.id,
          target: { kind: "file", docId: doc.id },
          preview: entry.preview,
        };
        restored.push(tab);

        if (
          preferredPath &&
          entry.path === preferredPath &&
          (!preferredEditorId || resolvedProvider.id === preferredEditorId)
        ) {
          nextActive = tab;
        } else if (
          !nextActive &&
          preferredPath &&
          entry.path === preferredPath
        ) {
          nextActive = tab;
        }
      }

      if (!nextActive && restored.length > 0) {
        nextActive = restored[0];
      }

      return { tabs: restored, activeTabId: nextActive?.id ?? null };
    };

    saveHandlersByTab.clear();
    viewStateByTab.clear();
    setStatusItemsMap({});

    let nextLayout: EditorLayoutState;

    if (savedEditorLayout) {
      const panes: Record<string, EditorPaneState> = {};
      const paneIdMap = new Map<string, string>();

      const buildNode = (node: PersistedEditorLayoutNode): LayoutNode => {
        if (node.type === "pane") {
          const paneId = idGen.nextPaneId();
          paneIdMap.set(node.id, paneId);
          const restored = restorePaneEntries(
            node.tabs,
            node.activeTabPath,
            node.activeTabEditorId,
          );
          panes[paneId] = {
            id: paneId,
            tabs: restored.tabs,
            activeTabId: restored.activeTabId,
          };
          return { type: "pane", paneId };
        }
        return {
          type: "split",
          id: idGen.nextSplitId(),
          direction: node.direction,
          sizes: [...node.sizes],
          children: node.children.map(buildNode),
        };
      };

      const root = buildNode(savedEditorLayout.root);
      const mappedActive =
        (savedEditorLayout.activePaneId &&
          paneIdMap.get(savedEditorLayout.activePaneId)) ||
        Object.keys(panes)[0] ||
        idGen.nextPaneId();

      nextLayout = normalizeEditorLayout(
        {
          root,
          panes,
          activePaneId: mappedActive,
          focusOrder: [mappedActive],
        },
        idGen.nextPaneId,
      );
    } else {
      const paneId = idGen.nextPaneId();
      const restored = restorePaneEntries(savedTabs, activeTabPath);
      nextLayout = normalizeEditorLayout(
        {
          root: { type: "pane", paneId },
          panes: {
            [paneId]: {
              id: paneId,
              tabs: restored.tabs,
              activeTabId: restored.activeTabId,
            },
          },
          activePaneId: paneId,
          focusOrder: [paneId],
        },
        idGen.nextPaneId,
      );
    }

    setLayoutState(nextLayout);

    // Preload active tab in every restored visible pane, plus any background tab
    // that has a persisted unsaved draft so dirty dots and unsaved edits recover immediately.
    const preloadedDocIds = new Set<string>();
    for (const pane of Object.values(nextLayout.panes)) {
      const active = pane.tabs.find((t) => t.id === pane.activeTabId);
      if (active) {
        preloadedDocIds.add(active.target.docId);
        ensureLoadedForProvider(active.target.docId, active.editorId);
      }
      for (const tab of pane.tabs) {
        if (preloadedDocIds.has(tab.target.docId)) continue;
        const doc = workspace.getDocument(tab.target.docId);
        if (
          doc &&
          !doc.virtualUri &&
          workspace.hasUnsavedDraft(getDocPath(doc))
        ) {
          preloadedDocIds.add(tab.target.docId);
          ensureLoadedForProvider(tab.target.docId, tab.editorId);
        }
      }
    }
  };

  return {
    // Layout & pane state
    layoutState,
    rootNode,
    paneIds,
    isMultiPane,
    activePaneId,
    activePane,
    getPane,
    getPaneActiveTab,
    getPaneActiveDoc,
    getPaneActiveProvider,
    getPaneAvailableEditors,
    focusPane,
    // Compatibility & active getters
    tabs,
    allTabs,
    getOpenDocIds,
    activeTabId,
    activeTab,
    activeDoc,
    activeDocId,
    activeProvider,
    activeAvailableEditors,
    statusItems,
    setStatusItems,
    setTabStatusItems,
    getAvailableEditors,
    resolvePreferredProvider,
    getProviderLabel,
    multiViewDocIds,
    findTabById,
    // Tab lifecycle
    activateTab,
    pinTab,
    pinTabsForDoc,
    openFile,
    openLocation,
    openVirtualLocation,
    pendingLocation,
    clearPendingLocation,
    switchTabEditor,
    cycleActiveTabEditor,
    closeTab,
    closeTabs,
    closeOtherTabs,
    closeTabsToRight,
    closeSavedTabs,
    closeAllTabs,
    closeTabsForDocs,
    getUnreferencedDocIdsAfterClose,
    handleFileRenamed,
    handlePathsRenamed,
    handlePathsDeleted,
    clearFileProvider,
    // Multi-pane & drag-drop
    moveTab,
    splitTab,
    openSplitEditor,
    resizeSplit,
    resetSplitSizes,
    draggingTab,
    draggingFileDocId,
    draggingView,
    viewDragPos,
    isDraggingAnything,
    dropTarget,
    setDropTarget,
    startDragTab,
    endDragTab,
    startDragFile,
    endDragFile,
    startDragView,
    updateViewDragPos,
    endDragView,
    endAllDrags,
    canDropOnPane,
    canDropOnRoot,
    commitDrop,
    // Editor hooks & caching
    registerSaveHandler,
    registerTabSaveHandler,
    getTabViewState,
    setTabViewState,
    saveActiveTab,
    isTabDirty,
    // Persistence
    fileProviders,
    restoreFileProviders,
    serializeTabs,
    restoreTabs,
  };
}

export type TabManager = ReturnType<typeof createTabManager>;
