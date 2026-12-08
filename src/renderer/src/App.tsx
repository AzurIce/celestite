import { createEffect, createSignal, onSettled, Show } from "solid-js";
import type { WorkspaceSessionState } from "@shared/ipc";
import { EDITOR_PROVIDERS } from "./editors";
import {
  createWorkspaceState,
  getDocPath,
  getParentFolder,
} from "./store/workspace";
import { WORKBENCH_VIEWS } from "./views";
import { DockDropZone } from "./workbench/DockDropZone";
import { DockPanel } from "./workbench/DockPanel";
import { DockRail } from "./workbench/DockRail";
import { EditorHost } from "./workbench/EditorHost";
import { createWorkbenchLayout } from "./workbench/layout";
import { createEditorResolver } from "./workbench/resolver";
import { SettingsModal } from "./workbench/SettingsModal";
import { matchShortcutAction } from "./workbench/shortcuts";
import { StatusBar } from "./workbench/StatusBar";
import { TabBar } from "./workbench/TabBar";
import { createTabManager } from "./workbench/tabs";
import { UnsavedDialog } from "./workbench/UnsavedDialog";

interface PendingUnsavedGuard {
  docIds: string[];
  paths: string[];
  onProceed: () => void | Promise<void>;
}

export default function App() {
  const workspace = createWorkspaceState();
  const resolver = createEditorResolver(EDITOR_PROVIDERS);
  const tabs = createTabManager(resolver, workspace);
  const layout = createWorkbenchLayout(WORKBENCH_VIEWS);

  const [settingsOpen, setSettingsOpen] = createSignal(false);
  const [unsavedGuard, setUnsavedGuard] =
    createSignal<PendingUnsavedGuard | null>(null);
  const [sessionReady, setSessionReady] = createSignal(false);

  let sessionRestoreEpoch = 0;
  let sessionSaveTimer: ReturnType<typeof setTimeout> | null = null;
  let pendingSessionSave: {
    rootPath: string;
    state: WorkspaceSessionState;
  } | null = null;

  const buildCurrentSessionState = (): WorkspaceSessionState => {
    const { tabs: serializedTabs, activeTabPath } = tabs.serializeTabs();
    return {
      expandedFolders: workspace.getExpandedFolderPaths(),
      tabs: serializedTabs,
      activeTabPath,
      layout: layout.serializeLayout(),
    };
  };

  const persistSessionNow = (
    rootPath: string,
    state: WorkspaceSessionState,
    fireAndForget = false,
  ) => {
    if (fireAndForget) {
      window.celestite.saveWorkspaceStateSync?.(rootPath, state);
      return;
    }
    void window.celestite
      .saveWorkspaceState?.(rootPath, state)
      ?.catch((err) => {
        console.error("Failed to save workspace session state:", err);
      });
  };

  const flushPendingSessionSave = (fireAndForget = false) => {
    if (sessionSaveTimer) {
      clearTimeout(sessionSaveTimer);
      sessionSaveTimer = null;
    }
    if (pendingSessionSave) {
      const { rootPath, state } = pendingSessionSave;
      pendingSessionSave = null;
      persistSessionNow(rootPath, state, fireAndForget);
      return;
    }
    const currentRoot = workspace.rootPath();
    if (sessionReady() && currentRoot) {
      persistSessionNow(currentRoot, buildCurrentSessionState(), fireAndForget);
    }
  };

  // Debounced reactive persistence for expanded folders, open tabs, and dock layout
  createEffect(
    () => {
      if (!sessionReady()) return null;
      const rootPath = workspace.rootPath();
      if (!rootPath) return null;
      return {
        rootPath,
        state: buildCurrentSessionState(),
      };
    },
    (snapshot) => {
      if (!snapshot) return;
      pendingSessionSave = snapshot;
      if (sessionSaveTimer) clearTimeout(sessionSaveTimer);
      sessionSaveTimer = setTimeout(() => {
        sessionSaveTimer = null;
        if (!pendingSessionSave) return;
        const { rootPath, state } = pendingSessionSave;
        pendingSessionSave = null;
        persistSessionNow(rootPath, state, false);
      }, 250);
    },
    { defer: true },
  );

  const applyResolvedTheme = (mode: "system" | "light" | "dark") => {
    const prefersDark = window.matchMedia(
      "(prefers-color-scheme: dark)",
    ).matches;
    const resolved =
      mode === "system" ? (prefersDark ? "dark" : "light") : mode;
    document.documentElement.dataset.theme = resolved;
  };

  createEffect(
    () => workspace.settings(),
    (s) => {
      const rootStyle = document.documentElement.style;
      rootStyle.setProperty("--editor-font-size", `${s.editorFontSize}px`);
      rootStyle.setProperty(
        "--code-font-size",
        `${Math.max(11, s.editorFontSize - 2)}px`,
      );
      rootStyle.setProperty("--markdown-max-width", `${s.markdownMaxWidth}px`);

      applyResolvedTheme(s.theme);
      if (s.theme !== "system") return;
      const mq = window.matchMedia("(prefers-color-scheme: dark)");
      const onChange = () => applyResolvedTheme("system");
      mq.addEventListener("change", onChange);
      return () => mq.removeEventListener("change", onChange);
    },
  );

  // Auto-save on tab switch when autoSave === "onBlur"
  createEffect(
    () => tabs.activeTabId(),
    (_nextId, prevId) => {
      if (!prevId || workspace.settings().autoSave !== "onBlur") return;
      const prevTab = tabs.tabs().find((t) => t.id === prevId);
      if (prevTab && tabs.isTabDirty(prevTab)) {
        void workspace.saveDocument(prevTab.target.docId);
      }
    },
    { defer: true },
  );

  const guardDirtyDocs = (
    docIds: readonly string[],
    onProceed: () => void | Promise<void>,
  ) => {
    const uniqueDirtyIds: string[] = [];
    const seen = new Set<string>();
    const paths: string[] = [];

    for (const docId of docIds) {
      if (seen.has(docId)) continue;
      const doc = workspace.getDocument(docId);
      if (doc && doc.loaded && doc.content !== doc.savedContent) {
        seen.add(docId);
        uniqueDirtyIds.push(docId);
        paths.push(getDocPath(doc));
      }
    }

    if (uniqueDirtyIds.length === 0) {
      void onProceed();
      return;
    }

    setUnsavedGuard({
      docIds: uniqueDirtyIds,
      paths,
      onProceed,
    });
  };

  const requestCloseTabs = (tabIds: string[], afterClose: () => void) => {
    const tabSet = new Set(tabIds);
    const affectedDocIds = tabs
      .tabs()
      .filter((t) => tabSet.has(t.id))
      .map((t) => t.target.docId);
    guardDirtyDocs(affectedDocIds, afterClose);
  };

  const requestOpenFolder = () => {
    const dirtyIds = workspace.getDirtyDocuments().map((d) => d.id);
    guardDirtyDocs(dirtyIds, () => {
      flushPendingSessionSave(false);
      void workspace.pickWorkspaceFolder();
    });
  };

  const requestSwitchWorkspace = (dirPath: string) => {
    const dirtyIds = workspace.getDirtyDocuments().map((d) => d.id);
    guardDirtyDocs(dirtyIds, () => {
      flushPendingSessionSave(false);
      void workspace.openWorkspace(dirPath);
    });
  };

  const handleUnsavedSave = async () => {
    const guard = unsavedGuard();
    if (!guard) return;
    const results = await Promise.all(
      guard.docIds.map((id) => workspace.saveDocument(id)),
    );
    if (!results.every(Boolean)) return;
    setUnsavedGuard(null);
    await guard.onProceed();
  };

  const handleUnsavedDiscard = async () => {
    const guard = unsavedGuard();
    if (!guard) return;
    for (const id of guard.docIds) {
      workspace.discardDocument(id);
    }
    setUnsavedGuard(null);
    await guard.onProceed();
  };

  onSettled(() => {
    const unsubSwitch = workspace.onWorkspaceSwitched(({ sessionState }) => {
      setSessionReady(false);
      if (sessionSaveTimer) {
        clearTimeout(sessionSaveTimer);
        sessionSaveTimer = null;
      }
      pendingSessionSave = null;

      sessionRestoreEpoch += 1;
      const myEpoch = sessionRestoreEpoch;

      tabs.closeAllTabs();
      layout.restoreLayout(sessionState.layout);

      const tabFolders = sessionState.tabs
        .map((t) => getParentFolder(t.path))
        .filter(Boolean);

      void workspace
        .restoreExpandedAndPreload(sessionState.expandedFolders, tabFolders)
        .then((ok) => {
          if (!ok || myEpoch !== sessionRestoreEpoch) return;
          tabs.restoreTabs(sessionState.tabs, sessionState.activeTabPath);
          setSessionReady(true);
        });
    });
    const unsubRemoved = workspace.onDocsRemoved((ids) => {
      tabs.closeTabsForDocs(ids);
    });
    const unsubEdited = workspace.onDocEdited((docId) => {
      tabs.pinTabsForDoc(docId);
    });
    const unsubWatch = window.celestite.onWorkspaceChanged(() => {
      void workspace.refreshFromDisk();
    });
    const unsubCloseRequest = window.celestite.onCloseRequested?.(() => {
      const dirtyIds = workspace.getDirtyDocuments().map((d) => d.id);
      guardDirtyDocs(dirtyIds, () => {
        flushPendingSessionSave(true);
        return window.celestite.confirmCloseWindow();
      });
    });

    void workspace.initialize();

    const handleWindowBlur = () => {
      if (workspace.settings().autoSave === "onBlur") {
        void workspace.saveAllDirtyDocuments();
      }
    };

    const handleBeforeUnload = () => {
      flushPendingSessionSave(true);
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      if (document.activeElement?.hasAttribute("data-shortcut-recorder")) {
        return;
      }
      if (unsavedGuard()) return;

      const action = matchShortcutAction(e, workspace.settings().shortcuts);
      if (!action) return;

      if (settingsOpen()) {
        if (action === "openSettings") {
          e.preventDefault();
          e.stopPropagation();
          setSettingsOpen(false);
        }
        return;
      }

      switch (action) {
        case "save":
          e.preventDefault();
          e.stopPropagation();
          tabs.saveActiveTab();
          break;
        case "saveAll":
          e.preventDefault();
          e.stopPropagation();
          void workspace.saveAllDirtyDocuments();
          break;
        case "closeTab": {
          const active = tabs.activeTabId();
          if (active) {
            e.preventDefault();
            e.stopPropagation();
            requestCloseTabs([active], () => tabs.closeTab(active));
          }
          break;
        }
        case "openFolder":
          e.preventDefault();
          e.stopPropagation();
          requestOpenFolder();
          break;
        case "openSettings":
          e.preventDefault();
          e.stopPropagation();
          setSettingsOpen(true);
          break;
        case "toggleSidebar":
          e.preventDefault();
          e.stopPropagation();
          layout.togglePrimaryDock();
          break;
        case "switchEditorView":
          e.preventDefault();
          e.stopPropagation();
          tabs.cycleActiveTabEditor();
          break;
      }
    };

    window.addEventListener("blur", handleWindowBlur);
    window.addEventListener("beforeunload", handleBeforeUnload);
    window.addEventListener("keydown", handleKeyDown, true);
    return () => {
      flushPendingSessionSave(true);
      unsubSwitch();
      unsubRemoved();
      unsubEdited();
      unsubWatch();
      unsubCloseRequest?.();
      window.removeEventListener("blur", handleWindowBlur);
      window.removeEventListener("beforeunload", handleBeforeUnload);
      window.removeEventListener("keydown", handleKeyDown, true);
    };
  });

  const hasLeftViews = () => layout.docks.left.viewIds.length > 0;
  const hasRightViews = () => layout.docks.right.viewIds.length > 0;

  return (
    <div class="workspace">
      <div class="workspace-body">
        <Show when={hasLeftViews()}>
          <DockRail side="left" layout={layout} />
        </Show>

        <DockPanel
          side="left"
          layout={layout}
          workspace={workspace}
          tabs={tabs}
          showWorkspaceHeader={hasLeftViews()}
          onOpenSettings={() => setSettingsOpen(true)}
          onRequestOpenFolder={requestOpenFolder}
          onRequestSwitchWorkspace={requestSwitchWorkspace}
        />

        <div class="workspace-main">
          <TabBar
            tabs={tabs}
            workspace={workspace}
            onRequestCloseTabs={requestCloseTabs}
          />
          <EditorHost tabs={tabs} workspace={workspace} />
        </div>

        <DockPanel
          side="right"
          layout={layout}
          workspace={workspace}
          tabs={tabs}
          showWorkspaceHeader={!hasLeftViews()}
          onOpenSettings={() => setSettingsOpen(true)}
          onRequestOpenFolder={requestOpenFolder}
          onRequestSwitchWorkspace={requestSwitchWorkspace}
        />

        <Show when={hasRightViews()}>
          <DockRail side="right" layout={layout} />
        </Show>

        <DockDropZone side="left" layout={layout} />
        <DockDropZone side="right" layout={layout} />
      </div>

      <StatusBar tabs={tabs} workspace={workspace} />

      <Show when={settingsOpen()}>
        <SettingsModal
          workspace={workspace}
          onClose={() => setSettingsOpen(false)}
        />
      </Show>

      <Show when={unsavedGuard()}>
        {(guard) => (
          <UnsavedDialog
            paths={guard().paths}
            onSave={() => void handleUnsavedSave()}
            onDiscard={() => void handleUnsavedDiscard()}
            onCancel={() => setUnsavedGuard(null)}
          />
        )}
      </Show>
    </div>
  );
}
