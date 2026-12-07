import { createEffect, onSettled, Show } from "solid-js";
import { EDITOR_PROVIDERS } from "./editors";
import { createWorkspaceState } from "./store/workspace";
import { WORKBENCH_VIEWS } from "./views";
import { DockDropZone } from "./workbench/DockDropZone";
import { DockPanel } from "./workbench/DockPanel";
import { DockRail } from "./workbench/DockRail";
import { EditorHost } from "./workbench/EditorHost";
import { createWorkbenchLayout } from "./workbench/layout";
import { createEditorResolver } from "./workbench/resolver";
import { StatusBar } from "./workbench/StatusBar";
import { TabBar } from "./workbench/TabBar";
import { createTabManager } from "./workbench/tabs";

export default function App() {
  const workspace = createWorkspaceState();
  const resolver = createEditorResolver(EDITOR_PROVIDERS);
  const tabs = createTabManager(resolver, workspace);
  const layout = createWorkbenchLayout(WORKBENCH_VIEWS);

  const applyResolvedTheme = (mode: "system" | "light" | "dark") => {
    const prefersDark = window.matchMedia(
      "(prefers-color-scheme: dark)",
    ).matches;
    const resolved =
      mode === "system" ? (prefersDark ? "dark" : "light") : mode;
    document.documentElement.dataset.theme = resolved;
  };

  createEffect(
    () => workspace.themeMode(),
    (mode) => {
      applyResolvedTheme(mode);
      if (mode !== "system") return;
      const mq = window.matchMedia("(prefers-color-scheme: dark)");
      const onChange = () => applyResolvedTheme("system");
      mq.addEventListener("change", onChange);
      return () => mq.removeEventListener("change", onChange);
    },
  );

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

    void workspace.initialize();

    const handleKeyDown = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey;
      if (!mod) return;

      const key = e.key.toLowerCase();
      if (key === "b") {
        e.preventDefault();
        layout.togglePrimaryDock();
      } else if (key === "e") {
        e.preventDefault();
        tabs.cycleActiveTabEditor();
      } else if (key === "o") {
        e.preventDefault();
        void workspace.pickWorkspaceFolder();
      } else if (key === "s") {
        e.preventDefault();
        tabs.saveActiveTab();
      } else if (key === "w") {
        const active = tabs.activeTabId();
        if (active) {
          e.preventDefault();
          tabs.closeTab(active);
        }
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => {
      unsubSwitch();
      unsubRemoved();
      unsubEdited();
      unsubWatch();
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
        />

        <div class="workspace-main">
          <TabBar tabs={tabs} workspace={workspace} />
          <EditorHost tabs={tabs} workspace={workspace} />
        </div>

        <DockPanel
          side="right"
          layout={layout}
          workspace={workspace}
          tabs={tabs}
          showWorkspaceHeader={!hasLeftViews()}
        />

        <Show when={hasRightViews()}>
          <DockRail side="right" layout={layout} />
        </Show>

        <DockDropZone side="left" layout={layout} />
        <DockDropZone side="right" layout={layout} />
      </div>

      <StatusBar tabs={tabs} workspace={workspace} />
    </div>
  );
}
