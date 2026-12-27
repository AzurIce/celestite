import { SlidesControl } from "./SlidesControl";
import {
  createEffect,
  createMemo,
  createSignal,
  For,
  onSettled,
  Show,
} from "solid-js";
import type { ActiveEditorSnapshot } from "@shared/orca";
import { SplitRightIcon } from "../components/Icons";
import { getNotistClient } from "../notist/client";
import { getDocPath, type WorkspaceState } from "../store/workspace";
import { hasRemoteVaultSupport, transportCapabilities } from "../transport";
import { isNotistInspectablePath } from "../views/irTreeModel";
import { PaneDropShield } from "./PaneDropShield";
import { withShortcutHint } from "./shortcuts";
import type { TabManager } from "./tabs";
import type {
  EditorContext,
  EditorProviderDefinition,
  TabInstance,
} from "./types";
import { createViewDragController } from "./viewDrag";

const PACKAGE_VIEW_CONTENT_PROBE_DEBOUNCE_MS = 600;

interface EditorHostProps {
  paneId: string;
  tabs: TabManager;
  workspace: WorkspaceState;
  onOpenReferencesView?: () => void;
  onAskBot?: (snapshot: ActiveEditorSnapshot) => void;
  onRequestConnectRemote?: () => void;
}

interface ActiveEditorMount {
  tab: TabInstance;
  provider: EditorProviderDefinition;
}

export function EditorHost(props: EditorHostProps) {
  const viewDrag = createViewDragController(props.tabs);
  onSettled(() => () => viewDrag.dispose());

  const notistClient = getNotistClient();
  const [packageProbeTick, setPackageProbeTick] = createSignal(0);

  const activeMount = createMemo<ActiveEditorMount | null>(
    () => {
      const tab = props.tabs.getPaneActiveTab(props.paneId);
      const provider = props.tabs.getPaneActiveProvider(props.paneId);
      if (!tab || !provider) return null;
      return { tab, provider };
    },
    {
      equals: (a, b) =>
        a?.tab.id === b?.tab.id && a?.provider.id === b?.provider.id,
    },
  );

  const activeDoc = createMemo(() => props.tabs.getPaneActiveDoc(props.paneId));

  // Keep package-declared view discovery synchronized with Notist hot reloads
  // and debounced document edits.
  onSettled(() => {
    let contentTimer: number | null = null;
    const unsubHotReload = notistClient.onHotReload(() => {
      setPackageProbeTick((n) => n + 1);
    });
    const unsubDocChanged = props.workspace.onDocContentChanged((ev) => {
      const doc = activeDoc();
      if (!doc || doc.id !== ev.docId || doc.virtualUri) return;
      if (!isNotistInspectablePath(doc.name)) return;
      if (contentTimer !== null) window.clearTimeout(contentTimer);
      contentTimer = window.setTimeout(() => {
        contentTimer = null;
        setPackageProbeTick((n) => n + 1);
      }, PACKAGE_VIEW_CONTENT_PROBE_DEBOUNCE_MS);
    });

    return () => {
      if (contentTimer !== null) window.clearTimeout(contentTimer);
      unsubHotReload();
      unsubDocChanged();
    };
  });

  // Lightweight discovery probe via `notist/renderDocument` so package-declared
  // `celestiteView` buttons appear immediately on open even before CM6 Live
  // Preview scrolls to or mounts the component.
  createEffect(
    () => {
      const doc = activeDoc();
      return {
        rootPath: props.workspace.rootPath(),
        docId: doc?.id ?? null,
        relPath: doc && !doc.virtualUri ? getDocPath(doc) : "",
        loaded: Boolean(doc?.loaded),
        inspectable: Boolean(
          doc && !doc.virtualUri && isNotistInspectablePath(doc.name),
        ),
        canRender: notistClient.supportsRenderDocument(),
        tick: packageProbeTick(),
      };
    },
    ({ rootPath, relPath, loaded, inspectable, canRender }) => {
      if (!rootPath || !relPath || !inspectable || !canRender) return;
      const doc = activeDoc();
      const text = loaded && doc?.loaded ? doc.content : undefined;
      void notistClient.discoverDocumentViews(rootPath, relPath, text);
    },
  );

  const pathSegments = createMemo(() => {
    const doc = activeDoc();
    return doc ? getDocPath(doc).split("/") : [];
  });

  const parentSegments = createMemo(() => {
    const segments = pathSegments();
    return segments.length > 1 ? segments.slice(0, -1) : [];
  });

  const fileName = createMemo(() => {
    const segments = pathSegments();
    return segments.length > 0 ? segments[segments.length - 1] : "";
  });

  const fullPath = createMemo(
    () => activeDoc()?.virtualUri ?? pathSegments().join(" / "),
  );

  const isReadOnlyDoc = createMemo(() =>
    Boolean(
      activeDoc()?.readOnly ||
      activeDoc()?.virtualUri ||
      transportCapabilities().readOnly,
    ),
  );

  const hasExternalConflict = createMemo(
    () => activeDoc()?.externalConflictContent != null,
  );

  const isDeletedOnDisk = createMemo(() => Boolean(activeDoc()?.deletedOnDisk));

  const availableEditors = () => {
    const doc = activeDoc();
    if (!doc) return [];
    if (doc.virtualUri) {
      const plain = props.tabs.getPaneActiveProvider(props.paneId);
      return plain ? [plain] : [];
    }
    return props.tabs.getPaneAvailableEditors(props.paneId);
  };

  return (
    <main class="editor-pane" data-editor-pane-id={props.paneId}>
      <Show
        when={activeMount()}
        keyed
        fallback={
          <div class="editor-empty">
            <div class="empty-slides">
              <SlidesControl />
            </div>
            <Show
              when={props.workspace.rootPath() !== null}
              fallback={
                <>
                  <p class="editor-empty-title">No vault open</p>
                  <p class="editor-empty-hint">
                    Add a local folder or connect a remote Celestite server
                  </p>
                  <div class="editor-empty-actions">
                    <button
                      type="button"
                      class="subtle-btn editor-empty-action"
                      onClick={() => void props.workspace.pickWorkspaceFolder()}
                    >
                      Add vault
                    </button>
                    <Show
                      when={
                        hasRemoteVaultSupport() && props.onRequestConnectRemote
                      }
                    >
                      <button
                        type="button"
                        class="subtle-btn editor-empty-action"
                        onClick={() => props.onRequestConnectRemote?.()}
                      >
                        Connect remote vault
                      </button>
                    </Show>
                  </div>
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
            paneId: props.paneId,
            isActivePane: () => props.tabs.activePaneId() === props.paneId,
            doc: () => props.workspace.getDocument(mount.tab.target.docId),
            workspace: props.workspace,
            setStatusItems: (items) => {
              props.tabs.setTabStatusItems(mount.tab.id, items);
            },
            registerSaveHandler: (handler) => {
              props.tabs.registerTabSaveHandler(mount.tab.id, handler);
            },
            getViewState: <T,>() => props.tabs.getTabViewState<T>(mount.tab.id),
            setViewState: <T,>(state: T) => {
              props.tabs.setTabViewState(mount.tab.id, state);
            },
            openLocation: (relPath, line, character, options) => {
              props.tabs.openLocation(
                relPath,
                line,
                character,
                options
                  ? {
                      ...options,
                      paneId:
                        options.paneId ??
                        (options.preferTextEditorPane
                          ? undefined
                          : props.paneId),
                    }
                  : props.paneId,
              );
            },
            openVirtualLocation: (uri, line, character) => {
              props.tabs.openVirtualLocation(
                uri,
                line,
                character,
                props.paneId,
              );
            },
            openReferencesView: props.onOpenReferencesView,
            askBot: props.onAskBot,
            pendingLocation: () => {
              const pending = props.tabs.pendingLocation();
              if (!pending) return null;
              if (pending.paneId && pending.paneId !== props.paneId) {
                return null;
              }
              return pending;
            },
            clearPendingLocation: (seq) => {
              props.tabs.clearPendingLocation(seq);
            },
            switchEditor: (editorId) => {
              props.tabs.switchTabEditor(mount.tab.id, editorId);
            },
          };

          return (
            <div class="editor-shell">
              <div class="editor-header">
                <div class="editor-breadcrumb" title={fullPath()}>
                  <Show when={parentSegments().length > 0}>
                    <span class="editor-breadcrumb-parents">
                      <bdi>
                        <For each={parentSegments()}>
                          {(segment, index) => (
                            <>
                              <Show when={index() > 0}>
                                <span class="editor-breadcrumb-sep">/</span>
                              </Show>
                              <span>{segment}</span>
                            </>
                          )}
                        </For>
                      </bdi>
                    </span>
                    <span
                      class="editor-breadcrumb-sep editor-breadcrumb-root-sep"
                      aria-hidden="true"
                    >
                      /
                    </span>
                  </Show>
                  <Show when={fileName()}>
                    <span class="editor-breadcrumb-current">{fileName()}</span>
                  </Show>
                  <Show when={isReadOnlyDoc()}>
                    <span
                      class="editor-readonly-badge"
                      title={activeDoc()?.virtualUri || "Read-only document"}
                    >
                      Read-only
                    </span>
                  </Show>
                </div>

                <Show when={availableEditors().length > 1}>
                  <div
                    class="editor-view-switcher"
                    data-view-switcher-pane-id={props.paneId}
                    role="tablist"
                    aria-label="Editor views"
                  >
                    <For each={availableEditors()}>
                      {(editor) => {
                        const isActive = () =>
                          props.tabs.getPaneActiveTab(props.paneId)
                            ?.editorId === editor.id;
                        const isDragging = () => {
                          const dragged = props.tabs.draggingView();
                          return (
                            dragged?.sourcePaneId === props.paneId &&
                            dragged?.sourceTabId === mount.tab.id &&
                            dragged?.editorId === editor.id
                          );
                        };
                        const viewTitle = () => {
                          const base = editor.description
                            ? `${editor.label} — ${editor.description}`
                            : `Switch to ${editor.label}`;
                          if (editor.supportsSplitView) {
                            return `${base} (drag to open in new tab or split, or Ctrl/Cmd+Click to open to the right)`;
                          }
                          return withShortcutHint(
                            `${base} (drag to open in new tab or split)`,
                            props.workspace.settings().shortcuts
                              .switchEditorView,
                          );
                        };
                        const openSplitRight = () => {
                          const doc = activeDoc();
                          if (!doc) return;
                          if (props.tabs.activePaneId() !== props.paneId) {
                            props.tabs.focusPane(props.paneId);
                          }
                          props.tabs.openSplitEditor(
                            doc.id,
                            editor.id,
                            "right",
                          );
                        };
                        const beginViewDrag = (e: PointerEvent) => {
                          if (
                            editor.supportsSplitView &&
                            (e.metaKey || e.ctrlKey)
                          ) {
                            return;
                          }
                          const doc = props.workspace.getDocument(
                            mount.tab.target.docId,
                          );
                          if (!doc) return;
                          const switcherEl = (
                            e.currentTarget as HTMLElement
                          ).closest(
                            ".editor-view-switcher",
                          ) as HTMLElement | null;
                          viewDrag.begin(
                            e,
                            {
                              sourcePaneId: props.paneId,
                              sourceTabId: mount.tab.id,
                              docId: doc.id,
                              editorId: editor.id,
                              editorLabel: editor.label,
                              docName: doc.name,
                            },
                            switcherEl,
                          );
                        };
                        const renderViewButton = () => (
                          <button
                            type="button"
                            role="tab"
                            aria-selected={isActive() ? "true" : "false"}
                            draggable={false}
                            data-editor-id={editor.id}
                            class={{
                              "editor-view-btn": true,
                              "is-active": isActive(),
                              "is-dragging": isDragging(),
                            }}
                            title={viewTitle()}
                            onDragStart={(e) => e.preventDefault()}
                            onPointerDown={beginViewDrag}
                            onClick={(e) => {
                              if (
                                editor.supportsSplitView &&
                                (e.metaKey || e.ctrlKey)
                              ) {
                                openSplitRight();
                                return;
                              }
                              props.tabs.switchTabEditor(
                                mount.tab.id,
                                editor.id,
                              );
                            }}
                          >
                            {editor.label}
                          </button>
                        );
                        return (
                          <Show
                            when={editor.supportsSplitView}
                            fallback={renderViewButton()}
                          >
                            <span
                              class={{
                                "editor-view-btn-group": true,
                                "is-active": isActive(),
                              }}
                            >
                              {renderViewButton()}
                              <Show when={!isActive()}>
                                <button
                                  type="button"
                                  class="editor-view-split-btn"
                                  title={`Open ${editor.label} to the right`}
                                  aria-label={`Open ${editor.label} to the right`}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    openSplitRight();
                                  }}
                                >
                                  <SplitRightIcon size={11} />
                                </button>
                              </Show>
                            </span>
                          </Show>
                        );
                      }}
                    </For>
                  </div>
                </Show>
                <SlidesControl
                  path={
                    activeDoc()?.virtualUri || isDeletedOnDisk()
                      ? undefined
                      : pathSegments().join("/")
                  }
                />
              </div>

              <Show when={hasExternalConflict()}>
                <div class="editor-sync-banner is-conflict" role="status">
                  <span class="editor-sync-banner-msg">
                    This file changed on disk while you have unsaved edits.
                  </span>
                  <div class="editor-sync-banner-actions">
                    <button
                      type="button"
                      class="subtle-btn editor-sync-btn"
                      onClick={() => {
                        const doc = activeDoc();
                        if (doc) {
                          void props.workspace.reloadDocumentFromDisk(doc.id);
                        }
                      }}
                    >
                      Reload from disk
                    </button>
                    <button
                      type="button"
                      class="subtle-btn editor-sync-btn"
                      onClick={() => {
                        const doc = activeDoc();
                        if (doc) {
                          props.workspace.keepLocalDocumentEdits(doc.id);
                        }
                      }}
                    >
                      Keep my edits
                    </button>
                  </div>
                </div>
              </Show>

              <Show when={!hasExternalConflict() && isDeletedOnDisk()}>
                <div class="editor-sync-banner is-deleted" role="status">
                  <span class="editor-sync-banner-msg">
                    This file was deleted on disk.
                  </span>
                  <div class="editor-sync-banner-actions">
                    <Show when={!isReadOnlyDoc() && activeDoc()?.loaded}>
                      <button
                        type="button"
                        class="subtle-btn editor-sync-btn"
                        onClick={() => {
                          const doc = activeDoc();
                          if (doc) {
                            void props.workspace.saveDocument(doc.id);
                          }
                        }}
                      >
                        Save to recreate
                      </button>
                    </Show>
                    <button
                      type="button"
                      class="subtle-btn editor-sync-btn"
                      onClick={() => {
                        const doc = activeDoc();
                        if (doc) {
                          props.tabs.closeTabsForDocs([doc.id]);
                          props.workspace.removeOrphanedDocument(doc.id);
                        }
                      }}
                    >
                      Close tab
                    </button>
                  </div>
                </div>
              </Show>

              <div class="editor-body">{mount.provider.render(ctx)}</div>
            </div>
          );
        }}
      </Show>

      <PaneDropShield paneId={props.paneId} tabs={props.tabs} />
    </main>
  );
}
