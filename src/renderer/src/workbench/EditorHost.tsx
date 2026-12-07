import { createMemo, Show } from "solid-js";
import type { WorkspaceState } from "../store/workspace";
import type { TabManager } from "./tabs";
import type {
  EditorContext,
  EditorProviderDefinition,
  TabInstance,
} from "./types";

interface EditorHostProps {
  tabs: TabManager;
  workspace: WorkspaceState;
}

interface ActiveEditorMount {
  tab: TabInstance;
  provider: EditorProviderDefinition;
}

export function EditorHost(props: EditorHostProps) {
  const activeMount = createMemo<ActiveEditorMount | null>(
    () => {
      const tab = props.tabs.activeTab();
      const provider = props.tabs.activeProvider();
      if (!tab || !provider) return null;
      return { tab, provider };
    },
    {
      equals: (a, b) =>
        a?.tab.id === b?.tab.id && a?.provider.id === b?.provider.id,
    },
  );

  return (
    <main class="editor-pane">
      <Show
        when={activeMount()}
        keyed
        fallback={
          <div class="editor-empty">
            <p class="editor-empty-title">No file open</p>
            <p class="editor-empty-hint">
              Select a file from the explorer or right-click to create one
            </p>
          </div>
        }
      >
        {(mount) => {
          const ctx: EditorContext = {
            tabId: mount.tab.id,
            doc: () => props.workspace.getDocument(mount.tab.target.docId),
            workspace: props.workspace,
            setStatusItems: (items) => {
              if (props.tabs.activeTabId() === mount.tab.id) {
                props.tabs.setStatusItems(items);
              }
            },
            registerSaveHandler: (handler) => {
              if (props.tabs.activeTabId() === mount.tab.id) {
                props.tabs.registerSaveHandler(handler);
              }
            },
          };

          return mount.provider.render(ctx);
        }}
      </Show>
    </main>
  );
}
