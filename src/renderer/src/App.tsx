import { createEffect, createSignal, onSettled, Show } from "solid-js";
import { EDITOR_PROVIDERS } from "./editors";
import { createWorkspaceState, getDocPath } from "./store/workspace";
import { WORKBENCH_VIEWS } from "./views";
import { DockDropZone } from "./workbench/DockDropZone";
import { DockPanel } from "./workbench/DockPanel";
import { DockRail } from "./workbench/DockRail";
import { EditorHost } from "./workbench/EditorHost";
import { createWorkbenchLayout } from "./workbench/layout";
import { createEditorResolver } from "./workbench/resolver";
import { SettingsModal } from "./workbench/SettingsModal";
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
    guardDirtyDocs(dirtyIds, () => void workspace.pickWorkspaceFolder());
  };

  const requestSwitchWorkspace = (dirPath: string) => {
    const dirtyIds = workspace.getDirtyDocuments().map((d) => d.id);
    guardDirtyDocs(dirtyIds, () => void workspace.openWorkspace(dirPath));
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
    const unsubSwitch = workspace.onWorkspaceSwitched(() => {
      tabs.closeAllTabs();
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
    const unsubCloseRequest = window.celestite.onCloseRequested(() => {
      const dirtyIds = workspace.getDirtyDocuments().map((d) => d.id);
      guardDirtyDocs(dirtyIds, () => window.celestite.confirmCloseWindow());
    });

    void workspace.initialize();

    const handleWindowBlur = () => {
      if (workspace.settings().autoSave === "onBlur") {
        void workspace.saveAllDirtyDocuments();
      }
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey;
      if (!mod) return;

      const key = e.key.toLowerCase();
      if (key === ",") {
        e.preventDefault();
        setSettingsOpen((v) => !v);
      } else if (key === "b") {
        e.preventDefault();
        layout.togglePrimaryDock();
      } else if (key === "e") {
        e.preventDefault();
        tabs.cycleActiveTabEditor();
      } else if (key === "o") {
        e.preventDefault();
        requestOpenFolder();
      } else if (key === "s") {
        e.preventDefault();
        tabs.saveActiveTab();
      } else if (key === "w") {
        const active = tabs.activeTabId();
        if (active) {
          e.preventDefault();
          requestCloseTabs([active], () => tabs.closeTab(active));
        }
      }
    };

    window.addEventListener("blur", handleWindowBlur);
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      unsubSwitch();
      unsubRemoved();
      unsubEdited();
      unsubWatch();
      unsubCloseRequest();
      window.removeEventListener("blur", handleWindowBlur);
      window.removeEventListener("keydown", handleKeyDown);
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
