import { createEffect, createSignal, onSettled, Show } from "solid-js";
import { EditorPane } from "./components/EditorPane";
import { Ribbon } from "./components/Ribbon";
import { Sidebar } from "./components/Sidebar";
import { StatusBar } from "./components/StatusBar";
import { TabBar } from "./components/TabBar";
import { createWorkspaceState } from "./store/workspace";

export default function App() {
  const workspace = createWorkspaceState();
  const [resizing, setResizing] = createSignal(false);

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
        workspace.toggleSidebar();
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

  const startResize = (e: MouseEvent) => {
    e.preventDefault();
    const startX = e.clientX;
    const startWidth = workspace.sidebarWidth();
    setResizing(true);

    const onMove = (moveEvent: MouseEvent) => {
      const next = Math.max(
        200,
        Math.min(360, startWidth + (moveEvent.clientX - startX)),
      );
      workspace.setSidebarWidth(next);
    };

    const onUp = () => {
      setResizing(false);
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };

    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  return (
    <div class="workspace">
      <div class="workspace-body">
        <Ribbon workspace={workspace} />

        <Show when={workspace.sidebarOpen()}>
          <Sidebar workspace={workspace} />
          <div
            class={{ "sidebar-resizer": true, "is-dragging": resizing() }}
            role="separator"
            aria-orientation="vertical"
            aria-label="Resize sidebar"
            onMouseDown={startResize}
          />
        </Show>

        <div class="workspace-main">
          <TabBar workspace={workspace} />
          <EditorPane workspace={workspace} />
        </div>
      </div>

      <StatusBar workspace={workspace} />
    </div>
  );
}
