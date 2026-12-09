import { createMemo, For, Show } from "solid-js";
import { getDocPath, type WorkspaceState } from "../store/workspace";
import { withShortcutHint } from "./shortcuts";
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

  const pathSegments = createMemo(() => {
    const doc = props.tabs.activeDoc();
    return doc ? getDocPath(doc).split("/") : [];
  });

  const availableEditors = () => props.tabs.activeAvailableEditors();

  return (
    <main class="editor-pane">
      <Show
        when={activeMount()}
        keyed
        fallback={
          <div class="editor-empty">
            <Show
              when={props.workspace.rootPath() !== null}
              fallback={
                <>
                  <p class="editor-empty-title">No vault open</p>
                  <p class="editor-empty-hint">
                    Add a local folder as a vault to browse and edit notes
                  </p>
                  <button
                    type="button"
                    class="subtle-btn editor-empty-action"
                    onClick={() => void props.workspace.pickWorkspaceFolder()}
                  >
                    Add vault
                  </button>
                </>
              }
            >
              <p class="editor-empty-title">No file open</p>
              <p class="editor-empty-hint">
                Select a file from the explorer or right-click to create one
              </p>
            </Show>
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
            openLocation: (relPath, line, character) => {
              props.tabs.openLocation(relPath, line, character);
            },
            pendingLocation: () => props.tabs.pendingLocation(),
            clearPendingLocation: (seq) => {
              props.tabs.clearPendingLocation(seq);
            },
          };

          return (
            <div class="editor-shell">
              <div class="editor-header">
                <div class="editor-breadcrumb">
                  <For each={pathSegments()}>
                    {(segment, index) => (
                      <>
                        <Show when={index() > 0}>
                          <span class="editor-breadcrumb-sep">/</span>
                        </Show>
                        <span>{segment}</span>
                      </>
                    )}
                  </For>
                </div>

                <Show when={availableEditors().length > 1}>
                  <div
                    class="editor-view-switcher"
                    role="tablist"
                    aria-label="Editor views"
                  >
                    <For each={availableEditors()}>
                      {(editor) => {
                        const isActive = () =>
                          props.tabs.activeTab()?.editorId === editor.id;
                        return (
                          <button
                            type="button"
                            role="tab"
                            aria-selected={isActive() ? "true" : "false"}
                            class={{
                              "editor-view-btn": true,
                              "is-active": isActive(),
                            }}
                            title={withShortcutHint(
                              `Switch to ${editor.label}`,
                              props.workspace.settings().shortcuts
                                .switchEditorView,
                            )}
                            onClick={() =>
                              props.tabs.switchTabEditor(
                                mount.tab.id,
                                editor.id,
                              )
                            }
                          >
                            {editor.label}
                          </button>
                        );
                      }}
                    </For>
                  </div>
                </Show>
              </div>

              <div class="editor-body">{mount.provider.render(ctx)}</div>
            </div>
          );
        }}
      </Show>
    </main>
  );
}
