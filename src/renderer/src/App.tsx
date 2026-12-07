import { createEffect, onSettled, Show } from "solid-js";
import { EditorPane } from "./components/EditorPane";
import { StatusBar } from "./components/StatusBar";
import { TabBar } from "./components/TabBar";
import { createWorkspaceState } from "./store/workspace";
import { WORKBENCH_VIEWS } from "./views";
import { DockDropZone } from "./workbench/DockDropZone";
import { DockPanel } from "./workbench/DockPanel";
import { DockRail } from "./workbench/DockRail";
import { createWorkbenchLayout } from "./workbench/layout";

export default function App() {
  const workspace = createWorkspaceState();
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
    const handleKeyDown = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey;
      if (!mod) return;

      const key = e.key.toLowerCase();
      if (key === "b") {
        e.preventDefault();
        layout.togglePrimaryDock();
      } else if (key === "s") {
        e.preventDefault();
        workspace.saveDocument();
      } else if (key === "w") {
        const active = workspace.activeTabId();
        if (active) {
          e.preventDefault();
          workspace.closeTab(active);
        }
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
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
          showWorkspaceHeader={hasLeftViews()}
        />

        <div class="workspace-main">
          <TabBar workspace={workspace} />
          <EditorPane workspace={workspace} />
        </div>

        <DockPanel
          side="right"
          layout={layout}
          workspace={workspace}
          showWorkspaceHeader={!hasLeftViews()}
        />

        <Show when={hasRightViews()}>
          <DockRail side="right" layout={layout} />
        </Show>

        <DockDropZone side="left" layout={layout} />
        <DockDropZone side="right" layout={layout} />
      </div>

      <StatusBar workspace={workspace} />
    </div>
  );
}
