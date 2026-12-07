import { createMemo, Show } from "solid-js";
import { isDocDirty, type WorkspaceState } from "../store/workspace";

interface StatusBarProps {
  workspace: WorkspaceState;
}

export function StatusBar(props: StatusBarProps) {
  const metrics = createMemo(() => {
    const doc = props.workspace.activeDoc();
    if (!doc) return null;
    const text = doc.content;
    const chars = text.length;
    const lines = text.length === 0 ? 0 : text.split("\n").length;
    const dirty = isDocDirty(doc);
    return { chars, lines, dirty, format: doc.format };
  });

  const themeLabel = () => {
    const mode = props.workspace.themeMode();
    if (mode === "system") return "System";
    if (mode === "light") return "Light";
    return "Dark";
  };

  return (
    <footer class="statusbar" aria-label="Editor status">
      <div class="statusbar-group">
        <Show
          when={metrics()}
          fallback={<span class="status-item">Ready</span>}
        >
          {(m) => (
            <button
              type="button"
              class="status-btn"
              title="Save file (Ctrl/Cmd+S)"
              onClick={() => props.workspace.saveDocument()}
            >
              <span class={{ "status-dot": true, "is-dirty": m().dirty }} />
              <span>{m().dirty ? "Unsaved" : "Saved"}</span>
            </button>
          )}
        </Show>
      </div>

      <div class="statusbar-group">
        <Show when={metrics()}>
          {(m) => (
            <>
              <span class="status-item">
                Ln {props.workspace.cursor().line}, Col{" "}
                {props.workspace.cursor().column}
              </span>
              <span class="status-item">
                {m().chars} chars · {m().lines} lines
              </span>
              <span class="status-item">{m().format}</span>
            </>
          )}
        </Show>

        <button
          type="button"
          class="status-btn"
          title="Switch theme (System / Light / Dark)"
          onClick={() => props.workspace.cycleTheme()}
        >
          {themeLabel()}
        </button>
      </div>
    </footer>
  );
}
