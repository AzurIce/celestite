import { createEffect, createSignal, flush, onSettled, Show } from "solid-js";
import "./styles/terminal.css";
import "./styles/orca.css";
import "./styles/notist-document.css";
import type {
  ActiveEditorSnapshot,
  McpOpenTabSummary,
  RemoteVaultProfile,
  WorkspaceSessionState,
} from "@shared/ipc";
import { extractRemoteHostLabel } from "@shared/remoteVault";
import { getVaultDisplayName } from "@shared/vaultRail";
import { DYNAMIC_EDITOR_PROVIDER_SOURCES, EDITOR_PROVIDERS } from "./editors";
import { getLspClient } from "./lsp/client";
import { getNotistClient } from "./notist/client";
import { getAssetHotReload } from "./store/assetHotReload";
import { getOrcaController } from "./orca/controller";
import { activeEditorSnapshot } from "./orca/editorSnapshot";
import {
  recordDesktopRecentFile,
  requestVaultSearchFocus,
  resetDesktopRecentFiles,
} from "./search/desktopSearchState";
import {
  createWorkspaceState,
  getDocPath,
  getParentFolder,
  isDocDirty,
} from "./store/workspace";
import { createTerminalController } from "./terminal/controller";
import { TerminalPanel } from "./terminal/TerminalPanel";
import {
  activeRemoteSession,
  activeTransport,
  getElectronHostApi,
  getTransport,
  hasRemoteVaultSupport,
  switchToLocalTransport,
  switchToRemoteTransport,
  transportCapabilities,
} from "./transport";
import { WORKBENCH_VIEWS } from "./views";
import { buildDiagnosticsChipForActiveDoc } from "./views/OrcaBotView";
import { DockDropZone } from "./workbench/DockDropZone";
import { DockPanel } from "./workbench/DockPanel";
import { DockRail } from "./workbench/DockRail";
import { EditorGrid } from "./workbench/EditorGrid";
import { hasExternalFiles } from "./workbench/externalDrop";
import {
  createWorkbenchLayout,
  filterWorkbenchViews,
} from "./workbench/layout";
import { createEditorResolver } from "./workbench/resolver";
import { LspLogModal } from "./workbench/LspLogModal";
import { QuickOpenModal } from "./workbench/QuickOpenModal";
import { RemoteVaultModal } from "./workbench/RemoteVaultModal";
import { SettingsModal, type SettingsSection } from "./workbench/SettingsModal";
import { matchShortcutAction } from "./workbench/shortcuts";
import { StatusBar } from "./workbench/StatusBar";
import { SymbolPickerModal } from "./workbench/SymbolPickerModal";
import { collectPersistedTabPaths, createTabManager } from "./workbench/tabs";
import { UnsavedDialog } from "./workbench/UnsavedDialog";
import { VaultRailSection } from "./workbench/VaultRail";

interface PendingUnsavedGuard {
  docIds: string[];
  paths: string[];
  onProceed: () => void | Promise<void>;
}

export default function App() {
  const caps = () => transportCapabilities();
  const workspace = createWorkspaceState();
  const resolver = createEditorResolver(EDITOR_PROVIDERS, {
    dynamicSources: DYNAMIC_EDITOR_PROVIDER_SOURCES,
  });
  const tabs = createTabManager(resolver, workspace);
  workspace.setOpenDocIdsProvider(() => tabs.getOpenDocIds());
  const layout = createWorkbenchLayout(
    filterWorkbenchViews(WORKBENCH_VIEWS, caps()),
  );
  const terminal = createTerminalController({
    getDefaultCwd: () => {
      const root = workspace.rootPath();
      if (!root) return undefined;
      const scope = workspace.activeScopePath();
      return scope ? `${root}/${scope}` : root;
    },
    getToggleShortcut: () => workspace.settings().shortcuts.toggleTerminal,
  });

  const orca = getOrcaController();

  // Reactively sync dock views (e.g. Life / Orca sidebar) whenever capabilities
  // refresh asynchronously in Web mode or when switching local <-> remote vaults.
  createEffect(
    () => caps(),
    (nextCaps) => {
      layout.syncAvailableViews(
        filterWorkbenchViews(WORKBENCH_VIEWS, nextCaps),
      );
    },
  );

  const resolveFreshEditorSnapshot = (
    snapshotOverride?: ActiveEditorSnapshot | null,
  ): ActiveEditorSnapshot | null => {
    const raw = snapshotOverride ?? activeEditorSnapshot();
    if (!raw || !raw.docId) return raw;
    const doc = workspace.getDocument(raw.docId);
    if (!doc) return raw;
    const liveDirty = isDocDirty(doc);
    const liveRelPath = getDocPath(doc);
    if (raw.dirty === liveDirty && raw.relPath === liveRelPath) return raw;
    return {
      ...raw,
      relPath: liveRelPath,
      dirty: liveDirty,
    };
  };

  const openOrcaWithContext = (
    snapshotOverride?: ActiveEditorSnapshot | null,
  ) => {
    layout.openView("orca");
    const root = workspace.rootPath();
    let snap = resolveFreshEditorSnapshot(snapshotOverride);
    if (!snap) {
      const doc = tabs.activeDoc();
      if (doc) {
        snap = {
          docId: doc.id,
          relPath: getDocPath(doc),
          virtualUri: doc.virtualUri ?? null,
          language: null,
          dirty: isDocDirty(doc),
          readOnly: Boolean(doc.readOnly || doc.virtualUri),
          cursor: null,
          selections: [],
          totalLines: doc.loaded ? doc.content.split(/\r?\n/).length : 0,
          updatedAt: Date.now(),
        };
      }
    }
    const diag = buildDiagnosticsChipForActiveDoc(
      root,
      snap?.relPath ?? null,
      snap?.cursor?.line,
    );
    orca.attachFromEditor(snap, diag);
  };

  const [settingsOpen, setSettingsOpen] = createSignal(false);
  const [settingsSection, setSettingsSection] =
    createSignal<SettingsSection>("appearance");
  const [lspLogServerId, setLspLogServerId] = createSignal<string | null>(null);
  const [lspLogOpen, setLspLogOpen] = createSignal(false);
  const [quickOpenOpen, setQuickOpenOpen] = createSignal(false);
  const [symbolPickerOpen, setSymbolPickerOpen] = createSignal(false);
  const [remoteVaults, setRemoteVaults] = createSignal<RemoteVaultProfile[]>(
    [],
  );
  const [remoteModalOpen, setRemoteModalOpen] = createSignal(false);
  const [editingRemoteVault, setEditingRemoteVault] =
    createSignal<RemoteVaultProfile | null>(null);

  const refreshRemoteVaults = async () => {
    const remoteApi = getElectronHostApi()?.remote;
    if (!remoteApi) return;
    try {
      const list = await remoteApi.listVaults();
      setRemoteVaults(list);
    } catch (err) {
      console.error("Failed to list remote vaults:", err);
    }
  };

  const openConnectRemoteModal = (vault: RemoteVaultProfile | null = null) => {
    setEditingRemoteVault(vault);
    setRemoteModalOpen(true);
  };
  const openSettings = (section: SettingsSection = "appearance") => {
    setSettingsSection(section);
    setSettingsOpen(true);
  };
  const openLspLogs = (serverId: string | null = null) => {
    setLspLogServerId(serverId);
    setLspLogOpen(true);
  };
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
    const {
      tabs: serializedTabs,
      activeTabPath,
      editorLayout,
    } = tabs.serializeTabs();
    const fileProviders = tabs.fileProviders();
    return {
      expandedFolders: workspace.getExpandedFolderPaths(),
      tabs: serializedTabs,
      activeTabPath,
      editorLayout,
      ...(Object.keys(fileProviders).length > 0 ? { fileProviders } : {}),
      activeScopePath: workspace.activeScopePath(),
      scopeViewMode: workspace.scopeViewMode(),
      scopeTreeCollapsed: workspace.scopeTreeCollapsed(),
      layout: layout.serializeLayout(),
      terminal: terminal.serializeLayout(),
    };
  };

  const persistSessionNow = (
    rootPath: string,
    state: WorkspaceSessionState,
    fireAndForget = false,
  ): Promise<void> => {
    const t = getTransport();
    if (fireAndForget) {
      t.saveWorkspaceStateSync?.(rootPath, state);
      return Promise.resolve();
    }
    return (
      t.saveWorkspaceState?.(rootPath, state)?.catch((err) => {
        console.error("Failed to save workspace session state:", err);
      }) ?? Promise.resolve()
    );
  };

  const flushPendingSessionSave = (fireAndForget = false): Promise<void> => {
    if (sessionSaveTimer) {
      clearTimeout(sessionSaveTimer);
      sessionSaveTimer = null;
    }
    flush();
    const currentRoot = workspace.rootPath();
    if (sessionReady() && currentRoot) {
      pendingSessionSave = null;
      return persistSessionNow(
        currentRoot,
        buildCurrentSessionState(),
        fireAndForget,
      );
    }
    if (pendingSessionSave) {
      const { rootPath, state } = pendingSessionSave;
      pendingSessionSave = null;
      return persistSessionNow(rootPath, state, fireAndForget);
    }
    return Promise.resolve();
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
    terminal.applyTheme(resolved);
  };

  let lastEnabledMinimapMode: "auto" | "always" = "auto";

  createEffect(
    () => workspace.settings(),
    (s) => {
      if (s.minimap !== "never") {
        lastEnabledMinimapMode = s.minimap;
      }
      const rootStyle = document.documentElement.style;
      rootStyle.setProperty("--editor-font-size", `${s.editorFontSize}px`);
      rootStyle.setProperty(
        "--code-font-size",
        `${Math.max(11, s.editorFontSize - 2)}px`,
      );
      rootStyle.setProperty("--markdown-max-width", `${s.markdownMaxWidth}px`);
      getNotistClient().setComponentsDir(s.notistComponentsDir);

      applyResolvedTheme(s.theme);
      if (s.theme !== "system") return;
      const mq = window.matchMedia("(prefers-color-scheme: dark)");
      const onChange = () => applyResolvedTheme("system");
      mq.addEventListener("change", onChange);
      return () => mq.removeEventListener("change", onChange);
    },
  );

  // Sync open-tab, expanded, and scoped directories to active transport watchers
  createEffect(
    () => {
      const t = activeTransport();
      const root = workspace.rootPath();
      if (!root) return null;
      const openTabPaths: string[] = [];
      for (const tab of tabs.allTabs()) {
        const doc = workspace.getDocument(tab.target.docId);
        if (doc && !doc.virtualUri) {
          openTabPaths.push(getDocPath(doc));
        }
      }
      const assetDirs = getAssetHotReload().referencedAssetDirs();
      return { t, dirs: workspace.getWatchedDirPaths(openTabPaths, assetDirs) };
    },
    (payload) => {
      if (!payload) return;
      void payload.t.setWatchedDirs?.(payload.dirs);
    },
  );

  // Track recently focused files for Quick Open ordering
  createEffect(
    () => tabs.activeDocId(),
    (docId) => {
      if (!docId) return;
      const doc = workspace.getDocument(docId);
      if (doc && !doc.virtualUri) {
        recordDesktopRecentFile(getDocPath(doc));
      }
    },
  );

  // Auto-save on tab/pane switch when autoSave === "onBlur"
  createEffect(
    () => tabs.activeTabId(),
    (_nextId, prevId) => {
      if (!prevId || workspace.settings().autoSave !== "onBlur") return;
      const prevTab = tabs.findTabById(prevId);
      if (prevTab && tabs.isTabDirty(prevTab)) {
        const doc = workspace.getDocument(prevTab.target.docId);
        if (doc && doc.externalConflictContent == null && !doc.deletedOnDisk) {
          void workspace.saveDocument(prevTab.target.docId);
        }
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
    // Only prompt for dirty docs that have zero remaining open tabs in other panes
    const unreferencedDocIds = tabs.getUnreferencedDocIdsAfterClose(tabIds);
    guardDirtyDocs(unreferencedDocIds, afterClose);
  };

  const rebindSubsystemsAfterTransportSwitch = () => {
    tabs.closeAllTabs();
    tabs.restoreFileProviders(undefined);
    getAssetHotReload().rebindTransport();
    getNotistClient().rebindTransport();
    getLspClient().rebindTransport();
    orca.rebindTransport();
    terminal.rebindTransport();
  };

  const ensureLocalTransportActive = async () => {
    if (getTransport().capabilities.mode === "desktop-local") return;
    await terminal.resetAllSessions().catch(() => undefined);
    switchToLocalTransport();
    await getElectronHostApi()
      ?.remote?.disconnectVault()
      .catch(() => undefined);
    rebindSubsystemsAfterTransportSwitch();
  };

  const requestOpenFolder = () => {
    const dirtyIds = workspace.getDirtyDocuments().map((d) => d.id);
    guardDirtyDocs(dirtyIds, async () => {
      await flushPendingSessionSave(false);
      const wasReady = sessionReady();
      const wasRemote = activeRemoteSession() !== null;
      setSessionReady(false);
      const host = getElectronHostApi();
      if (wasRemote && host) {
        const picked = await host.pickWorkspaceFolder();
        if (!picked) {
          if (wasReady) setSessionReady(true);
          return;
        }
        await ensureLocalTransportActive();
        const opened = await workspace.openWorkspace(picked.rootPath);
        if (!opened && wasReady) {
          setSessionReady(true);
        }
        return;
      }
      const opened = await workspace.pickWorkspaceFolder();
      if (!opened && wasReady) {
        setSessionReady(true);
      }
    });
  };

  const requestSwitchWorkspace = (dirPath: string) => {
    const dirtyIds = workspace.getDirtyDocuments().map((d) => d.id);
    guardDirtyDocs(dirtyIds, async () => {
      await flushPendingSessionSave(false);
      const wasReady = sessionReady();
      setSessionReady(false);
      await ensureLocalTransportActive();
      const opened = await workspace.openWorkspace(dirPath);
      if (!opened && wasReady) {
        setSessionReady(true);
      }
    });
  };

  const connectRemoteVault = async (
    vault: RemoteVaultProfile,
  ): Promise<boolean> => {
    const remoteApi = getElectronHostApi()?.remote;
    if (!remoteApi) return false;
    const res = await remoteApi.connectVault(vault.id);
    if (!res.ok || !res.serverUrl || !res.vault) {
      throw new Error(res.error || "Failed to connect to remote vault");
    }

    await terminal.resetAllSessions().catch(() => undefined);
    const hostLabel = extractRemoteHostLabel(res.serverUrl);
    switchToRemoteTransport(
      {
        baseUrl: res.serverUrl,
        authMode: res.vault.authMode,
        initialCapabilities: res.capabilities,
      },
      {
        vaultId: res.vault.id,
        name: getVaultDisplayName(res.vault),
        serverUrl: res.serverUrl,
        hostLabel,
        authMode: res.vault.authMode,
      },
    );
    rebindSubsystemsAfterTransportSwitch();
    await refreshRemoteVaults();

    const loaded = await workspace.loadActiveTransportWorkspace({
      displayNameOverride: getVaultDisplayName(res.vault),
      displayPathOverride: `Remote · ${hostLabel}`,
    });
    if (!loaded) {
      await ensureLocalTransportActive();
      throw new Error("Remote server did not return an active workspace");
    }
    return true;
  };

  const requestSwitchRemoteVault = (vault: RemoteVaultProfile) => {
    const dirtyIds = workspace.getDirtyDocuments().map((d) => d.id);
    guardDirtyDocs(dirtyIds, async () => {
      await flushPendingSessionSave(false);
      const wasReady = sessionReady();
      setSessionReady(false);
      try {
        await connectRemoteVault(vault);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        getLspClient().flashStatusNotice(
          `Remote connection failed: ${msg}`,
          4500,
        );
        if (wasReady) setSessionReady(true);
      }
    });
  };

  const requestDisconnectRemote = () => {
    const dirtyIds = workspace.getDirtyDocuments().map((d) => d.id);
    guardDirtyDocs(dirtyIds, async () => {
      await flushPendingSessionSave(false);
      setSessionReady(false);
      await ensureLocalTransportActive();
      const locals = workspace.recentWorkspaces();
      if (locals.length > 0) {
        await workspace.openWorkspace(locals[0].path);
      } else {
        await workspace.closeWorkspace();
      }
    });
  };

  const requestRemoveRemoteVault = (vaultId: string) => {
    const isCurrent = activeRemoteSession()?.vaultId === vaultId;
    const remoteApi = getElectronHostApi()?.remote;
    if (!remoteApi) return;
    if (!isCurrent) {
      void remoteApi.removeVault(vaultId).then((next) => setRemoteVaults(next));
      return;
    }
    const dirtyIds = workspace.getDirtyDocuments().map((d) => d.id);
    guardDirtyDocs(dirtyIds, async () => {
      await flushPendingSessionSave(false);
      setSessionReady(false);
      await ensureLocalTransportActive();
      const next = await remoteApi.removeVault(vaultId);
      setRemoteVaults(next);
      const locals = workspace.recentWorkspaces();
      if (locals.length > 0) {
        await workspace.openWorkspace(locals[0].path);
      } else {
        await workspace.closeWorkspace();
      }
    });
  };

  const requestRemoveVault = (dirPath: string) => {
    const isCurrent =
      !activeRemoteSession() && dirPath === workspace.rootPath();
    if (!isCurrent) {
      void workspace.removeRecentWorkspace(dirPath);
      return;
    }
    const dirtyIds = workspace.getDirtyDocuments().map((d) => d.id);
    guardDirtyDocs(dirtyIds, async () => {
      await flushPendingSessionSave(false);
      const remaining = workspace
        .recentWorkspaces()
        .filter((v) => v.path !== dirPath);
      await workspace.removeRecentWorkspace(dirPath);
      if (remaining.length > 0) {
        await workspace.openWorkspace(remaining[0].path);
      } else {
        await workspace.closeWorkspace();
      }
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

  // Reactively bind transport event subscriptions whenever transport switches
  // (local <-> remote) or capabilities update asynchronously in Web mode.
  createEffect(
    () => ({ t: activeTransport(), c: caps() }),
    ({ t, c }) => {
      const unsubWatch = t.onWorkspaceChanged((event) => {
        void workspace.refreshFromDisk(event);
      });
      const unsubGitWatch = c.git
        ? t.onGitChanged?.(() => {
            void workspace.refreshGitStatus();
            void workspace.reconcileLoadedDocumentsFromDisk();
          })
        : undefined;
      const unsubCloseRequest = c.windowCloseGuard
        ? t.onCloseRequested?.(() => {
            const dirtyIds = workspace.getDirtyDocuments().map((d) => d.id);
            guardDirtyDocs(dirtyIds, async () => {
              await flushPendingSessionSave(false);
              await t.confirmCloseWindow();
            });
          })
        : undefined;

      const unsubMcpContext = c.orca
        ? t.orca?.onMcpContextRequest?.((requestId) => {
            const openTabs: McpOpenTabSummary[] = [];
            for (const paneId of tabs.paneIds()) {
              const pane = tabs.getPane(paneId);
              if (!pane) continue;
              for (const tab of pane.tabs) {
                const doc = workspace.getDocument(tab.target.docId);
                if (!doc) continue;
                openTabs.push({
                  tabId: tab.id,
                  paneId,
                  active:
                    tabs.activePaneId() === paneId &&
                    pane.activeTabId === tab.id,
                  relPath: getDocPath(doc),
                  ...(doc.virtualUri ? { virtualUri: doc.virtualUri } : {}),
                  dirty: isDocDirty(doc),
                  readOnly: Boolean(doc.readOnly || doc.virtualUri),
                  editorId: tab.editorId,
                });
              }
            }
            t.orca?.sendMcpContextResponse(requestId, {
              vaultRoot: workspace.rootPath(),
              activeScope: workspace.activeScopePath(),
              activePaneId: tabs.activePaneId(),
              activeEditor: resolveFreshEditorSnapshot(),
              openTabs,
              activeOrcaSessionId: orca.activeSessionId(),
              activeOrcaTurnIndex: orca.currentTurnIndex(),
            });
          })
        : undefined;

      const unsubMcpReadBuffer = c.orca
        ? t.orca?.onMcpReadBufferRequest?.(({ requestId, relPath }) => {
            const doc = workspace.documents.find(
              (d) => d.loaded && !d.virtualUri && getDocPath(d) === relPath,
            );
            if (doc) {
              t.orca?.sendMcpReadBufferResponse(requestId, {
                found: true,
                relPath,
                content: doc.content,
                savedContent: doc.savedContent,
                dirty: isDocDirty(doc),
                readOnly: Boolean(doc.readOnly),
              });
            } else {
              t.orca?.sendMcpReadBufferResponse(requestId, {
                found: false,
                relPath,
              });
            }
          })
        : undefined;

      const unsubMcpNavigate = c.orca
        ? t.orca?.onMcpNavigate?.((req) => {
            const lineZero = Math.max(0, req.line - 1);
            const charZero = Math.max(0, (req.character ?? 1) - 1);
            if (req.virtualUri) {
              tabs.openVirtualLocation(req.virtualUri, lineZero, charZero);
            } else if (req.relPath) {
              tabs.openLocation(req.relPath, lineZero, charZero);
            }
          })
        : undefined;

      return () => {
        unsubWatch();
        unsubGitWatch?.();
        unsubCloseRequest?.();
        unsubMcpContext?.();
        unsubMcpReadBuffer?.();
        unsubMcpNavigate?.();
      };
    },
  );

  onSettled(() => {
    const unsubSwitch = workspace.onWorkspaceSwitched(
      ({ rootPath: switchedRoot, sessionState }) => {
        setSessionReady(false);
        if (sessionSaveTimer) {
          clearTimeout(sessionSaveTimer);
          sessionSaveTimer = null;
        }
        pendingSessionSave = null;

        sessionRestoreEpoch += 1;
        const myEpoch = sessionRestoreEpoch;

        getAssetHotReload().resetWorkspace();
        getNotistClient().resetWorkspace();
        getLspClient().resetWorkspace();
        resetDesktopRecentFiles();
        orca.setVaultRoot(switchedRoot);
        tabs.closeAllTabs();
        tabs.restoreFileProviders(sessionState.fileProviders);
        layout.restoreLayout(sessionState.layout);
        void terminal.resetAllSessions().then(() => {
          if (myEpoch !== sessionRestoreEpoch) return;
          terminal.restoreLayout(sessionState.terminal);
        });

        // Warm-start `notist` LSP on vault open (if enabled) so full-vault diagnostics
        // and workspace/symbol are ready immediately without waiting to open a file.
        const notistServer = getLspClient()
          .getAllServers(workspace.settings())
          .find((s) => s.id === "notist");
        if (notistServer?.enabled) {
          void getLspClient().ensureStarted("notist");
        }

        const tabFolders = collectPersistedTabPaths(sessionState)
          .map((p) => getParentFolder(p))
          .filter(Boolean);
        const activeScope = workspace.activeScopePath();
        const extraFolders = activeScope
          ? [...tabFolders, activeScope]
          : tabFolders;

        void workspace
          .restoreExpandedAndPreload(
            sessionState.expandedFolders,
            extraFolders,
            switchedRoot,
          )
          .then((ok) => {
            if (!ok || myEpoch !== sessionRestoreEpoch) return;
            tabs.restoreTabs(
              sessionState.tabs,
              sessionState.activeTabPath,
              sessionState.editorLayout,
            );
            setSessionReady(true);
          });
      },
    );
    const unsubClosed = workspace.onWorkspaceClosed(() => {
      setSessionReady(false);
      resetDesktopRecentFiles();
      getAssetHotReload().resetWorkspace();
      getNotistClient().resetWorkspace();
      getLspClient().resetWorkspace();
      orca.setVaultRoot(null);
      tabs.closeAllTabs();
      tabs.restoreFileProviders(undefined);
      void terminal.resetAllSessions();
      terminal.closePanel();
    });
    const unsubRemoved = workspace.onDocsRemoved((ids) => {
      tabs.closeTabsForDocs(ids);
    });
    const unsubPathsRenamed = workspace.onPathsRenamed(
      ({ oldPath, newPath, isFolder }) => {
        tabs.handlePathsRenamed(oldPath, newPath, isFolder);
      },
    );
    const unsubPathsDeleted = workspace.onPathsDeleted(({ path, isFolder }) => {
      tabs.handlePathsDeleted(path, isFolder);
    });
    const unsubEdited = workspace.onDocEdited((docId) => {
      tabs.pinTabsForDoc(docId);
    });

    void refreshRemoteVaults();
    void workspace.initialize();

    let lastFocusDirRefreshAt = 0;
    const triggerFocusReconcile = () => {
      if (!workspace.rootPath()) return;
      const now = Date.now();
      if (now - lastFocusDirRefreshAt >= 500) {
        lastFocusDirRefreshAt = now;
        void workspace.refreshFromDisk();
      } else {
        // Always reconcile open/loaded documents immediately even on rapid window switches
        void workspace.reconcileLoadedDocumentsFromDisk();
      }
    };

    const handleWindowFocus = () => {
      triggerFocusReconcile();
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        triggerFocusReconcile();
      }
    };

    const handleWindowBlur = () => {
      if (workspace.settings().autoSave === "onBlur") {
        void workspace.saveAllDirtyDocuments({ skipConflicts: true });
      }
    };

    const handleBeforeUnload = () => {
      workspace.flushUnsavedDraftsNow();
      flushPendingSessionSave(true);
    };

    const handlePageHide = () => {
      workspace.flushUnsavedDraftsNow();
      flushPendingSessionSave(true);
    };

    if (import.meta.hot) {
      import.meta.hot.on("vite:beforeFullReload", () => {
        workspace.flushUnsavedDraftsNow();
        flushPendingSessionSave(true);
      });
      import.meta.hot.dispose(() => {
        workspace.flushUnsavedDraftsNow();
        flushPendingSessionSave(true);
      });
    }

    const handleKeyDown = (e: KeyboardEvent) => {
      if (document.activeElement?.hasAttribute("data-shortcut-recorder")) {
        return;
      }
      if (unsavedGuard()) return;

      const action = matchShortcutAction(e, workspace.settings().shortcuts);
      if (!action) return;

      const targetEl = e.target instanceof Element ? e.target : null;
      const inTerminal = Boolean(targetEl?.closest(".terminal-panel"));
      if (inTerminal) {
        if (action === "toggleTerminal") {
          e.preventDefault();
          e.stopPropagation();
          terminal.togglePanel();
        }
        return;
      }

      if (settingsOpen()) {
        if (action === "openSettings") {
          e.preventDefault();
          e.stopPropagation();
          setSettingsOpen(false);
        }
        return;
      }

      switch (action) {
        case "toggleTerminal":
          if (!caps().terminal) break;
          e.preventDefault();
          e.stopPropagation();
          terminal.togglePanel();
          break;
        case "save":
          if (caps().readOnly) break;
          e.preventDefault();
          e.stopPropagation();
          tabs.saveActiveTab();
          break;
        case "saveAll":
          if (caps().readOnly) break;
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
          if (!caps().nativeDialogs) break;
          e.preventDefault();
          e.stopPropagation();
          requestOpenFolder();
          break;
        case "openSettings":
          e.preventDefault();
          e.stopPropagation();
          openSettings("appearance");
          break;
        case "toggleSidebar":
          e.preventDefault();
          e.stopPropagation();
          layout.togglePrimaryDock();
          break;
        case "toggleMinimap": {
          e.preventDefault();
          e.stopPropagation();
          const current = workspace.settings().minimap;
          void workspace.updateSettings({
            minimap: current === "never" ? lastEnabledMinimapMode : "never",
          });
          break;
        }
        case "switchEditorView":
          e.preventDefault();
          e.stopPropagation();
          tabs.cycleActiveTabEditor();
          break;
        case "quickOpen":
          if (!caps().search) break;
          e.preventDefault();
          e.stopPropagation();
          if (workspace.rootPath()) {
            setSymbolPickerOpen(false);
            setQuickOpenOpen((open) => !open);
          }
          break;
        case "searchInVault": {
          if (!caps().search) break;
          e.preventDefault();
          e.stopPropagation();
          if (workspace.rootPath()) {
            setQuickOpenOpen(false);
            setSymbolPickerOpen(false);
            const snap = activeEditorSnapshot();
            const firstSel = snap?.selections[0];
            const rawSelText =
              firstSel && !firstSel.isEmpty ? firstSel.text.trim() : "";
            const singleLinePrefill =
              rawSelText &&
              !rawSelText.includes("\n") &&
              !rawSelText.includes("\r") &&
              rawSelText.length <= 200
                ? rawSelText
                : undefined;
            layout.openView("search");
            requestVaultSearchFocus(singleLinePrefill);
          }
          break;
        }
        case "goToSymbol":
          e.preventDefault();
          e.stopPropagation();
          if (workspace.rootPath()) {
            setQuickOpenOpen(false);
            setSymbolPickerOpen((open) => !open);
          }
          break;
        case "askBot":
          if (!caps().orca) break;
          e.preventDefault();
          e.stopPropagation();
          openOrcaWithContext();
          break;
      }
    };

    const handleWindowDragOver = (e: DragEvent) => {
      if (!hasExternalFiles(e.dataTransfer)) return;
      if (!e.defaultPrevented) {
        e.preventDefault();
        if (e.dataTransfer) {
          e.dataTransfer.dropEffect = "none";
        }
      }
    };

    const handleWindowDrop = (e: DragEvent) => {
      if (!hasExternalFiles(e.dataTransfer)) return;
      if (!e.defaultPrevented) {
        e.preventDefault();
      }
    };

    window.addEventListener("focus", handleWindowFocus);
    window.addEventListener("blur", handleWindowBlur);
    document.addEventListener("visibilitychange", handleVisibilityChange);
    window.addEventListener("beforeunload", handleBeforeUnload);
    window.addEventListener("pagehide", handlePageHide);
    window.addEventListener("keydown", handleKeyDown, true);
    window.addEventListener("dragover", handleWindowDragOver);
    window.addEventListener("drop", handleWindowDrop);
    return () => {
      workspace.flushUnsavedDraftsNow();
      flushPendingSessionSave(true);
      unsubSwitch();
      unsubClosed();
      unsubRemoved();
      unsubPathsRenamed();
      unsubPathsDeleted();
      unsubEdited();
      window.removeEventListener("focus", handleWindowFocus);
      window.removeEventListener("blur", handleWindowBlur);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      window.removeEventListener("beforeunload", handleBeforeUnload);
      window.removeEventListener("pagehide", handlePageHide);
      window.removeEventListener("keydown", handleKeyDown, true);
      window.removeEventListener("dragover", handleWindowDragOver);
      window.removeEventListener("drop", handleWindowDrop);
      terminal.dispose();
    };
  });

  const hasLeftViews = () => layout.docks.left.viewIds.length > 0;
  const hasRightViews = () => layout.docks.right.viewIds.length > 0;

  return (
    <div class="workspace">
      <div class="workspace-body">
        <DockRail
          side="left"
          layout={layout}
          workspace={workspace}
          toggleShortcut={workspace.settings().shortcuts.toggleSidebar}
          footer={
            <VaultRailSection
              workspace={workspace}
              layout={layout}
              remoteVaults={remoteVaults()}
              activeRemoteVaultId={activeRemoteSession()?.vaultId ?? null}
              onOpenSettings={() => openSettings("appearance")}
              onRequestAddVault={requestOpenFolder}
              onRequestConnectRemote={
                hasRemoteVaultSupport()
                  ? () => openConnectRemoteModal(null)
                  : undefined
              }
              onRequestSwitchVault={requestSwitchWorkspace}
              onRequestSwitchRemoteVault={requestSwitchRemoteVault}
              onRequestEditRemoteVault={(rv) => openConnectRemoteModal(rv)}
              onRequestDisconnectRemote={requestDisconnectRemote}
              onRequestRemoveRemoteVault={requestRemoveRemoteVault}
              onRequestRemoveVault={requestRemoveVault}
            />
          }
        />

        <DockPanel
          side="left"
          layout={layout}
          workspace={workspace}
          tabs={tabs}
          showWorkspaceHeader={hasLeftViews()}
          remoteVaults={remoteVaults()}
          activeRemoteVaultId={activeRemoteSession()?.vaultId ?? null}
          onRequestAddVault={requestOpenFolder}
          onRequestConnectRemote={
            hasRemoteVaultSupport()
              ? () => openConnectRemoteModal(null)
              : undefined
          }
          onRequestSwitchVault={requestSwitchWorkspace}
          onRequestSwitchRemoteVault={requestSwitchRemoteVault}
        />

        <div
          class={{
            "workspace-main": true,
            "is-terminal-maximized": terminal.open() && terminal.maximized(),
          }}
        >
          <EditorGrid
            tabs={tabs}
            workspace={workspace}
            onRequestCloseTabs={requestCloseTabs}
            onOpenReferencesView={() => layout.openView("references")}
            onAskBot={(snap) => openOrcaWithContext(snap)}
            onRequestConnectRemote={
              hasRemoteVaultSupport()
                ? () => openConnectRemoteModal(null)
                : undefined
            }
          />

          <Show when={caps().terminal}>
            <TerminalPanel
              terminal={terminal}
              toggleShortcut={workspace.settings().shortcuts.toggleTerminal}
              onFocusTerminal={() => {
                if (workspace.settings().autoSave === "onBlur") {
                  void workspace.saveAllDirtyDocuments({ skipConflicts: true });
                }
              }}
            />
          </Show>
        </div>

        <DockPanel
          side="right"
          layout={layout}
          workspace={workspace}
          tabs={tabs}
          showWorkspaceHeader={!hasLeftViews()}
          remoteVaults={remoteVaults()}
          activeRemoteVaultId={activeRemoteSession()?.vaultId ?? null}
          onRequestAddVault={requestOpenFolder}
          onRequestConnectRemote={
            hasRemoteVaultSupport()
              ? () => openConnectRemoteModal(null)
              : undefined
          }
          onRequestSwitchVault={requestSwitchWorkspace}
          onRequestSwitchRemoteVault={requestSwitchRemoteVault}
        />

        <Show when={hasRightViews()}>
          <DockRail
            side="right"
            layout={layout}
            workspace={workspace}
            toggleShortcut={
              !hasLeftViews()
                ? workspace.settings().shortcuts.toggleSidebar
                : undefined
            }
          />
        </Show>

        <DockDropZone side="right" layout={layout} />
      </div>

      <StatusBar
        tabs={tabs}
        workspace={workspace}
        terminalOpen={terminal.open()}
        terminalCount={terminal.sessions().length}
        onToggleTerminal={
          caps().terminal ? () => terminal.togglePanel() : undefined
        }
        onOpenProblems={() => layout.openView("problems")}
        onOpenLspLogs={(serverId) => openLspLogs(serverId)}
        onOpenLspSettings={() => openSettings("lsp")}
        onOpenRemoteConnection={() => {
          const active = activeRemoteSession();
          const found = active
            ? (remoteVaults().find((v) => v.id === active.vaultId) ?? null)
            : null;
          openConnectRemoteModal(found);
        }}
      />

      <Show when={settingsOpen()}>
        <SettingsModal
          workspace={workspace}
          initialSection={settingsSection()}
          onOpenLspLogs={(serverId) => {
            setSettingsOpen(false);
            openLspLogs(serverId);
          }}
          onClose={() => setSettingsOpen(false)}
        />
      </Show>

      <Show when={lspLogOpen()}>
        <LspLogModal
          workspace={workspace}
          initialServerId={lspLogServerId()}
          onOpenSettings={() => openSettings("lsp")}
          onClose={() => setLspLogOpen(false)}
        />
      </Show>

      <Show when={quickOpenOpen()}>
        <QuickOpenModal
          workspace={workspace}
          tabs={tabs}
          onClose={() => setQuickOpenOpen(false)}
        />
      </Show>

      <Show when={symbolPickerOpen()}>
        <SymbolPickerModal
          workspace={workspace}
          tabs={tabs}
          onClose={() => setSymbolPickerOpen(false)}
        />
      </Show>

      <Show when={remoteModalOpen()}>
        <RemoteVaultModal
          initialVault={editingRemoteVault()}
          onConnected={async (saved) => {
            await refreshRemoteVaults();
            const dirtyIds = workspace.getDirtyDocuments().map((d) => d.id);
            if (dirtyIds.length > 0) {
              requestSwitchRemoteVault(saved);
              return;
            }
            await flushPendingSessionSave(false);
            setSessionReady(false);
            await connectRemoteVault(saved);
          }}
          onRemove={(id) => requestRemoveRemoteVault(id)}
          onClose={() => {
            setRemoteModalOpen(false);
            setEditingRemoteVault(null);
          }}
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
