import type {
  GitFileStatus,
  GitStatusSnapshot,
  VaultScope,
  WorkspaceChangeEvent,
  WorkspaceSnapshot,
} from "@shared/ipc";
import {
  createGitStatusIndex,
  EMPTY_GIT_STATUS,
  getGitStatusBadge,
  getGitStatusLabel,
  sameGitStatusSnapshot,
} from "../../../shared/gitStatus";
import {
  createEffect,
  createMemo,
  createSignal,
  For,
  onSettled,
  Show,
} from "solid-js";
import { renderFileTypeIcon } from "../components/FileIcons";
import { OutlineRailIcon } from "../components/Icons";
import { getNotistClient } from "../notist/client";
import {
  isNotistPackageViewEditorId,
  parseNotistPackageViewKey,
  type DiscoveredPackageView,
} from "../notist/packageViews";
import { getAssetHotReload } from "../store/assetHotReload";
import { scrollNotistHostToHeading } from "../notist/documentHost";
import type { RenderedHeading } from "../notist/types";
import { getOrcaController } from "../orca/controller";
import "../styles/notist-document.css";
import { getTransport, isAuthStatusError } from "../transport";
import type { AuthStatusInfo } from "../transport/types";
import { MobileDocumentView } from "./MobileDocumentView";
import { MobileDrawer } from "./MobileDrawer";
import {
  isPathAffectedByDelete,
  remapPathAfterRename,
} from "./mobileEditorOps";
import { MobileLoginView } from "./MobileLoginView";
import { MobileOrcaView } from "./MobileOrcaView";
import { MobileOutlineSheet, type OutlineEntry } from "./MobileOutlineSheet";
import { MobileSearchSheet } from "./MobileSearchSheet";
import { MobileTextEditor } from "./MobileTextEditor";
import {
  buildBlockSelectionPayload,
  buildMobileFileSnapshot,
  buildMobileSelectionSnapshot,
  collectSelectableBlocks,
  computeBlockSelectionTransition,
  extractNativeTextSelection,
  formatLineRangeLabel,
  hitTestSelectableBlock,
  syncBlockSelectionDomClasses,
  type BlockSelectionRange,
  type NativeTextSelection,
  type SelectableBlock,
} from "./mobileSelection";
import {
  buildReaderUrl,
  buildShellModeUrl,
  classifyMobileDocumentKind,
  getFileBaseName,
  getParentDir,
  isMobileEditableDocumentKind,
  parseReaderLocation,
  READER_FONT_SIZE_PX,
  readMobileFileViews,
  readReaderPreferences,
  readRecentReads,
  recordRecentRead,
  removeMobileFileViewsByPrefix,
  removeRecentReadsByPrefix,
  renameMobileFileViewsByPrefix,
  renameRecentReadsByPrefix,
  resolveMobileLinkTarget,
  setMobileFileView,
  writeReaderPreferences,
  type ReaderFontSize,
  type ReaderPreferences,
  type ReaderThemeMode,
  type RecentReadEntry,
} from "./mode";
import {
  createSoftKeyboardTrackerState,
  getViewportOverlayStyle,
  readWindowViewportMetrics,
  shouldShowMobileBottomTabBar,
  subscribeSoftKeyboardViewport,
  type SoftKeyboardTrackerState,
} from "./mobileViewport";
import { clearAllOfflineCaches } from "./offlineCache";
import "./mobile.css";

function MenuIcon() {
  return (
    <svg
      width="18"
      height="18"
      viewBox="0 0 18 18"
      fill="none"
      stroke="currentColor"
      stroke-width="1.5"
      stroke-linecap="round"
    >
      <path d="M3 4.75h12M3 9h12M3 13.25h12" />
    </svg>
  );
}

function BackArrowIcon() {
  return (
    <svg
      width="18"
      height="18"
      viewBox="0 0 18 18"
      fill="none"
      stroke="currentColor"
      stroke-width="1.5"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <path d="M10.75 4.25 6 9l4.75 4.75" />
    </svg>
  );
}

function SearchIcon() {
  return (
    <svg
      width="17"
      height="17"
      viewBox="0 0 18 18"
      fill="none"
      stroke="currentColor"
      stroke-width="1.5"
      stroke-linecap="round"
    >
      <circle cx="8" cy="8" r="4.75" />
      <path d="m11.6 11.6 3.15 3.15" />
    </svg>
  );
}

function AppearanceIcon() {
  return (
    <svg
      width="17"
      height="17"
      viewBox="0 0 18 18"
      fill="none"
      stroke="currentColor"
      stroke-width="1.45"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <path d="M3.5 13.5 6.8 4.5h.4l3.3 9" />
      <path d="M4.6 10.6h4.8" />
      <path d="M11.6 13.5 13.5 8.5h.3l1.9 5" />
      <path d="M12.2 11.8h2.8" />
    </svg>
  );
}

function BlockSelectIcon() {
  return (
    <svg
      width="17"
      height="17"
      viewBox="0 0 18 18"
      fill="none"
      stroke="currentColor"
      stroke-width="1.45"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <rect x="3" y="3.25" width="12" height="4.25" rx="1.2" />
      <rect x="3" y="10.25" width="7.5" height="4.25" rx="1.2" />
      <path d="M13 10.5v4.25M10.875 12.625h4.25" />
    </svg>
  );
}

function EditPencilIcon() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 18 18"
      fill="none"
      stroke="currentColor"
      stroke-width="1.5"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <path d="M12.65 3.35a1.55 1.55 0 0 1 2.2 2.2L6.8 13.6l-3.05.85.85-3.05 8.05-8.05Z" />
      <path d="m11.15 4.85 2 2" />
    </svg>
  );
}

function ReaderTabIcon() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 18 18"
      fill="none"
      stroke="currentColor"
      stroke-width="1.5"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <path d="M3 4.25A1.75 1.75 0 0 1 4.75 2.5H9v12.25H4.75A1.75 1.75 0 0 0 3 16.5V4.25Z" />
      <path d="M15 4.25A1.75 1.75 0 0 0 13.25 2.5H9v12.25h4.25A1.75 1.75 0 0 1 15 16.5V4.25Z" />
    </svg>
  );
}

function ChatTabIcon() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 18 18"
      fill="none"
      stroke="currentColor"
      stroke-width="1.5"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <path d="M3.25 4.5A1.75 1.75 0 0 1 5 2.75h8A1.75 1.75 0 0 1 14.75 4.5v6.25A1.75 1.75 0 0 1 13 12.5H7.25L4 15.25V12.5h-.25A1.75 1.75 0 0 1 3.25 10.75V4.5Z" />
    </svg>
  );
}

export default function MobileReaderApp() {
  const transport = getTransport();
  const orcaController = getOrcaController();
  const initialLoc = parseReaderLocation(
    window.location.search,
    window.location.hash,
  );

  const [prefs, setPrefs] = createSignal<ReaderPreferences>(
    readReaderPreferences(),
  );
  const [authRequired, setAuthRequired] = createSignal(false);
  const [authStatus, setAuthStatus] = createSignal<AuthStatusInfo | null>(null);
  const [booting, setBooting] = createSignal(true);
  const [bootError, setBootError] = createSignal<string | null>(null);
  const [workspace, setWorkspace] = createSignal<WorkspaceSnapshot | null>(
    null,
  );
  const [orcaEnabled, setOrcaEnabled] = createSignal(
    Boolean(transport.capabilities.orca),
  );
  const [gitEnabled, setGitEnabled] = createSignal(
    Boolean(transport.capabilities.git),
  );
  const [writeEnabled, setWriteEnabled] = createSignal(
    Boolean(transport.capabilities.write && !transport.capabilities.readOnly),
  );
  const [gitStatus, setGitStatus] =
    createSignal<GitStatusSnapshot>(EMPTY_GIT_STATUS);
  const [activeTab, setActiveTab] = createSignal<"reader" | "chat">("reader");
  const [viewport, setViewport] = createSignal<SoftKeyboardTrackerState>(
    createSoftKeyboardTrackerState(readWindowViewportMetrics()),
  );
  const [editing, setEditing] = createSignal(false);
  const [editingDirty, setEditingDirty] = createSignal(false);
  const [treeRefreshTick, setTreeRefreshTick] = createSignal(0);

  const [currentPath, setCurrentPath] = createSignal<string | null>(
    initialLoc.path,
  );
  const [currentRawText, setCurrentRawText] = createSignal<string | null>(null);
  const [pendingAnchor, setPendingAnchor] = createSignal<string | null>(
    initialLoc.anchor,
  );
  const [targetLine, setTargetLine] = createSignal<number | null>(null);
  const [historyStack, setHistoryStack] = createSignal<Array<string | null>>([
    initialLoc.path,
  ]);

  const [activeScopePath, setActiveScopePath] = createSignal("");
  const [recentReads, setRecentReads] = createSignal<RecentReadEntry[]>([]);
  const [allFiles, setAllFiles] = createSignal<string[]>([]);
  const [fileIndexLoaded, setFileIndexLoaded] = createSignal(false);

  const [headings, setHeadings] = createSignal<RenderedHeading[]>([]);
  const [availablePackageViews, setAvailablePackageViews] = createSignal<
    DiscoveredPackageView[]
  >([]);
  const [activePackageViewId, setActivePackageViewId] =
    createSignal<string>("reader");
  const [refreshTick, setRefreshTick] = createSignal(0);
  const [contentRenderedTick, setContentRenderedTick] = createSignal(0);

  const [blockSelectMode, setBlockSelectMode] = createSignal(false);
  const [selectableBlocks, setSelectableBlocks] = createSignal<
    SelectableBlock[]
  >([]);
  const [blockSelectionRange, setBlockSelectionRange] =
    createSignal<BlockSelectionRange | null>(null);
  const [nativeSelection, setNativeSelection] =
    createSignal<NativeTextSelection | null>(null);

  const [drawerOpen, setDrawerOpen] = createSignal(false);
  const [searchOpen, setSearchOpen] = createSignal(false);
  const [outlineOpen, setOutlineOpen] = createSignal(false);
  const [appearanceOpen, setAppearanceOpen] = createSignal(false);
  const [breadcrumbOpen, setBreadcrumbOpen] = createSignal(false);

  const [topBarHidden, setTopBarHidden] = createSignal(false);
  const [offlineMode, setOfflineMode] = createSignal(
    typeof navigator !== "undefined" ? !navigator.onLine : false,
  );
  const [fromOfflineCache, setFromOfflineCache] = createSignal(false);

  let scrollEl: HTMLElement | undefined;
  let chatScrollEl: HTMLDivElement | undefined;
  let articleHostEl: HTMLDivElement | undefined;
  let lastScrollTop = 0;
  let savedReaderScrollTop = 0;
  let savedChatScrollTop = 0;
  let rawTextReqSeq = 0;
  let gitRefreshInflight: Promise<void> | null = null;
  let gitRefreshPending = false;

  const gitStatusIndex = createMemo(() => {
    if (!gitEnabled()) return null;
    if (workspace()?.settings?.showGitStatus === false) return null;
    const snap = gitStatus();
    if (!snap.isRepo) return null;
    return createGitStatusIndex(snap);
  });

  const getGitStatus = (relPath: string): GitFileStatus | undefined =>
    gitStatusIndex()?.get(relPath);

  const refreshGitStatus = async (): Promise<void> => {
    if (!workspace() || !gitEnabled() || offlineMode()) return;
    if (gitRefreshInflight) {
      gitRefreshPending = true;
      return gitRefreshInflight;
    }

    const run = (async () => {
      do {
        gitRefreshPending = false;
        if (!workspace() || !gitEnabled() || offlineMode()) break;
        try {
          const next = await transport.getGitStatus();
          if (workspace() && gitEnabled()) {
            setGitStatus((prev) =>
              sameGitStatusSnapshot(prev, next) ? prev : next,
            );
          }
        } catch (err) {
          if (isAuthStatusError(err)) {
            handleAuthRequired();
            break;
          }
        }
      } while (
        gitRefreshPending &&
        workspace() !== null &&
        gitEnabled() &&
        !offlineMode()
      );
    })().finally(() => {
      gitRefreshInflight = null;
    });

    gitRefreshInflight = run;
    return run;
  };

  const vaultKey = createMemo(
    () => workspace()?.name || workspace()?.rootPath || "default",
  );

  const scopes = createMemo<VaultScope[]>(
    () => workspace()?.settings?.scopes ?? [],
  );

  const activeScopeName = createMemo(() => {
    const p = activeScopePath();
    if (!p) return "全部";
    return scopes().find((s) => s.path === p)?.name ?? getFileBaseName(p);
  });

  const canGoBack = createMemo(() => historyStack().length > 1);

  const isWebMode = () => transport.capabilities.mode === "web";

  const canLogout = createMemo(() => {
    const mode = authStatus()?.mode;
    return isWebMode() && (mode === "token" || mode === "jwks");
  });

  const showOfflineBadge = createMemo(
    () => offlineMode() || fromOfflineCache(),
  );

  const currentDocKind = createMemo(() => {
    const p = currentPath();
    return p ? classifyMobileDocumentKind(p) : null;
  });

  const isPackageViewActive = createMemo(
    () =>
      currentDocKind() === "notist" &&
      isNotistPackageViewEditorId(activePackageViewId()),
  );

  const mobileSwitcherViews = createMemo<
    Array<{ editorId: string; title: string }>
  >(() => {
    const discovered = availablePackageViews().map((v) => ({
      editorId: v.editorId,
      title: v.definition.title,
    }));
    const activeId = activePackageViewId();
    if (
      isPackageViewActive() &&
      !discovered.some((v) => v.editorId === activeId)
    ) {
      const viewKey = parseNotistPackageViewKey(activeId) ?? activeId;
      const colonIdx = viewKey.lastIndexOf(":");
      const fallbackTitle =
        colonIdx >= 0 && colonIdx < viewKey.length - 1
          ? viewKey.slice(colonIdx + 1)
          : viewKey;
      return [...discovered, { editorId: activeId, title: fallbackTitle }];
    }
    return discovered;
  });

  const resolveInitialMobileViewId = (
    vKey: string,
    relPath: string | null,
  ): string => {
    if (!relPath || classifyMobileDocumentKind(relPath) !== "notist") {
      return "reader";
    }
    const saved = readMobileFileViews(vKey)[relPath];
    return saved && isNotistPackageViewEditorId(saved) ? saved : "reader";
  };

  const selectDocumentView = (
    viewId: string,
    options: { persist?: boolean } = {},
  ) => {
    const persist = options.persist ?? true;
    const path = currentPath();
    if (persist && path && currentDocKind() === "notist") {
      setMobileFileView(vaultKey(), path, viewId);
    }
    if (viewId === activePackageViewId()) return;
    if (viewId !== "reader") {
      window.getSelection()?.removeAllRanges();
      setNativeSelection(null);
      if (blockSelectMode()) {
        exitBlockSelectMode();
      }
      setTopBarHidden(false);
    }
    setActivePackageViewId(viewId);
  };

  const showOutlineButton = createMemo(() => {
    if (isPackageViewActive()) return false;
    const kind = currentDocKind();
    return kind === "notist" || kind === "code";
  });

  const canEditCurrentDoc = createMemo(
    () =>
      writeEnabled() &&
      Boolean(currentPath()) &&
      isMobileEditableDocumentKind(currentDocKind()),
  );

  const showBlockSelectButton = createMemo(() => {
    if (isPackageViewActive()) return false;
    const kind = currentDocKind();
    return (
      orcaEnabled() &&
      Boolean(currentPath()) &&
      (kind === "notist" || kind === "code")
    );
  });

  const blockSelectionPayload = createMemo(() => {
    const range = blockSelectionRange();
    const blocks = selectableBlocks();
    if (!range || blocks.length === 0) return null;
    return buildBlockSelectionPayload(blocks, range, currentRawText());
  });

  const showNativeSelectionBar = createMemo(
    () =>
      !editing() &&
      orcaEnabled() &&
      activeTab() === "reader" &&
      !blockSelectMode() &&
      nativeSelection() !== null,
  );

  const showBlockSelectBar = createMemo(
    () =>
      !editing() &&
      orcaEnabled() &&
      activeTab() === "reader" &&
      blockSelectMode(),
  );

  const chatKeyboardOpen = createMemo(
    () => !editing() && activeTab() === "chat" && viewport().keyboardOpen,
  );

  const shellViewportStyle = createMemo(() =>
    chatKeyboardOpen() ? getViewportOverlayStyle(viewport()) : {},
  );

  const showBottomTabBar = createMemo(() =>
    shouldShowMobileBottomTabBar({
      editing: editing(),
      orcaEnabled: orcaEnabled(),
      showBlockSelectBar: showBlockSelectBar(),
      showNativeSelectionBar: showNativeSelectionBar(),
      activeTab: activeTab(),
      softKeyboardOpen: viewport().keyboardOpen,
    }),
  );

  const askBotLabel = createMemo(() => `问 ${orcaController.selectedBot()}`);

  const switchTab = (next: "reader" | "chat") => {
    const prev = activeTab();
    if (prev === next) return;
    if (prev === "reader" && scrollEl) {
      savedReaderScrollTop = scrollEl.scrollTop;
    } else if (prev === "chat" && chatScrollEl) {
      savedChatScrollTop = chatScrollEl.scrollTop;
    }
    setAppearanceOpen(false);
    setBreadcrumbOpen(false);
    setActiveTab(next);
    if (next === "reader") {
      requestAnimationFrame(() => {
        if (scrollEl) scrollEl.scrollTop = savedReaderScrollTop;
      });
    } else {
      requestAnimationFrame(() => {
        if (chatScrollEl && savedChatScrollTop > 0) {
          chatScrollEl.scrollTop = savedChatScrollTop;
        }
      });
    }
  };

  const exitBlockSelectMode = () => {
    syncBlockSelectionDomClasses(selectableBlocks(), null, false);
    setBlockSelectMode(false);
    setBlockSelectionRange(null);
    setSelectableBlocks([]);
  };

  const enterBlockSelectMode = () => {
    if (!showBlockSelectButton()) return;
    window.getSelection()?.removeAllRanges();
    setNativeSelection(null);
    setAppearanceOpen(false);
    setBreadcrumbOpen(false);
    setTopBarHidden(false);
    setBlockSelectionRange(null);
    setBlockSelectMode(true);
  };

  const toggleBlockSelectMode = () => {
    if (blockSelectMode()) {
      exitBlockSelectMode();
    } else {
      enterBlockSelectMode();
    }
  };

  const enterEditMode = () => {
    if (!canEditCurrentDoc()) return;
    window.getSelection()?.removeAllRanges();
    setNativeSelection(null);
    if (blockSelectMode()) {
      exitBlockSelectMode();
    }
    setAppearanceOpen(false);
    setBreadcrumbOpen(false);
    setDrawerOpen(false);
    setOutlineOpen(false);
    setSearchOpen(false);
    setTopBarHidden(false);
    setEditing(true);
  };

  const refreshDirectoryTree = async (): Promise<void> => {
    if (!workspace()) return;
    ensureFileIndex(true);
    try {
      const rootEntries = await transport.listDir("");
      setWorkspace((prev) => (prev ? { ...prev, entries: rootEntries } : prev));
    } catch (err) {
      if (isAuthStatusError(err)) {
        handleAuthRequired();
        return;
      }
    }
    setTreeRefreshTick((t) => t + 1);
    if (gitEnabled()) {
      void refreshGitStatus();
    }
  };

  const sendSelectionToOrca = (sel: {
    text: string;
    startLine: number | null;
    endLine: number | null;
  }) => {
    const relPath = currentPath();
    if (!relPath || !sel.text.trim()) return;
    const snap = buildMobileSelectionSnapshot(relPath, sel, currentRawText());
    orcaController.attachFromEditor(snap);
    window.getSelection()?.removeAllRanges();
    setNativeSelection(null);
    if (blockSelectMode()) {
      exitBlockSelectMode();
    }
    switchTab("chat");
  };

  const applyTheme = (mode: ReaderThemeMode) => {
    const prefersDark = window.matchMedia(
      "(prefers-color-scheme: dark)",
    ).matches;
    const resolved =
      mode === "system" ? (prefersDark ? "dark" : "light") : mode;
    document.documentElement.dataset.theme = resolved;
  };

  createEffect(
    () => prefs(),
    (p) => {
      writeReaderPreferences(p);
      document.documentElement.style.setProperty(
        "--reader-font-size",
        `${READER_FONT_SIZE_PX[p.fontSize]}px`,
      );
      applyTheme(p.theme);
      if (p.theme !== "system") return;
      const mq = window.matchMedia("(prefers-color-scheme: dark)");
      const onChange = () => applyTheme("system");
      mq.addEventListener("change", onChange);
      return () => mq.removeEventListener("change", onChange);
    },
  );

  const handleAuthRequired = () => {
    setAuthRequired(true);
    setBooting(false);
    void clearAllOfflineCaches();
    if (transport.auth) {
      void transport.auth
        .getStatus()
        .then((st) => setAuthStatus(st))
        .catch(() => undefined);
    }
  };

  const ensureFileIndex = (force = false) => {
    if (!force && fileIndexLoaded()) return;
    const includeHidden = workspace()?.settings?.showHiddenFiles ?? false;
    void transport
      .listAllFiles({ includeHidden, respectGitignore: true })
      .then((files) => {
        setAllFiles(files);
        setFileIndexLoaded(true);
      })
      .catch((err) => {
        if (isAuthStatusError(err)) {
          handleAuthRequired();
        }
      });
  };

  const bootstrapWorkspace = async () => {
    setBooting(true);
    setBootError(null);
    try {
      if (transport.auth) {
        const st = await transport.auth.getStatus().catch(() => null);
        if (st) {
          setAuthStatus(st);
          if (!st.authenticated && st.mode !== "none") {
            setAuthRequired(true);
            setBooting(false);
            return;
          }
        }
      }

      const init = await transport.getInitialWorkspace();
      if (!init.workspace) {
        setBootError("未打开任何 Vault。");
        setBooting(false);
        return;
      }

      setAuthRequired(false);
      setWorkspace(init.workspace);
      setOrcaEnabled(Boolean(transport.capabilities.orca));
      setWriteEnabled(
        Boolean(
          transport.capabilities.write && !transport.capabilities.readOnly,
        ),
      );
      const nextGitEnabled = Boolean(transport.capabilities.git);
      setGitEnabled(nextGitEnabled);
      setGitStatus(
        nextGitEnabled && init.workspace.git
          ? init.workspace.git
          : EMPTY_GIT_STATUS,
      );
      getNotistClient().setComponentsDir(
        init.workspace.settings.notistComponentsDir,
      );

      const vKey = init.workspace.name || init.workspace.rootPath;
      const initialPath = currentPath();
      if (initialPath) {
        setRecentReads(recordRecentRead(vKey, initialPath));
        if (!pendingAnchor() && !targetLine()) {
          setActivePackageViewId(resolveInitialMobileViewId(vKey, initialPath));
        }
      } else {
        setRecentReads(readRecentReads(vKey));
      }

      setBooting(false);
      ensureFileIndex(true);
    } catch (err) {
      if (isAuthStatusError(err)) {
        handleAuthRequired();
        return;
      }
      setBootError(
        err instanceof Error ? err.message : "无法连接到 Celestite 服务",
      );
      setBooting(false);
    }
  };

  const openFile = (
    relPath: string | null,
    options: {
      anchor?: string | null;
      line?: number | null;
      pushHistory?: boolean;
    } = {},
  ) => {
    const pushHistory = options.pushHistory ?? true;
    const prevPath = currentPath();
    setBreadcrumbOpen(false);
    setAppearanceOpen(false);
    setTopBarHidden(false);
    setNativeSelection(null);
    if (blockSelectMode()) {
      exitBlockSelectMode();
    }

    if (relPath && relPath === prevPath) {
      if (options.anchor || options.line) {
        // Navigating to a heading/source line temporarily displays the reader
        // without overwriting the user's persisted package view preference.
        if (activePackageViewId() !== "reader") {
          setActivePackageViewId("reader");
        }
      }
      if (options.anchor) {
        setPendingAnchor(options.anchor);
      }
      if (options.line) {
        setTargetLine(options.line);
      }
      return;
    }

    if (editing()) {
      setEditing(false);
      setEditingDirty(false);
    }

    const nextViewId =
      options.anchor || options.line
        ? "reader"
        : resolveInitialMobileViewId(vaultKey(), relPath);
    setCurrentPath(relPath);
    setActivePackageViewId(nextViewId);
    setAvailablePackageViews([]);
    setPendingAnchor(options.anchor ?? null);
    setTargetLine(options.line ?? null);
    if (!relPath) {
      setHeadings([]);
    }

    if (scrollEl) {
      scrollEl.scrollTop = 0;
      lastScrollTop = 0;
    }

    if (relPath) {
      setRecentReads(recordRecentRead(vaultKey(), relPath));
    }

    if (pushHistory) {
      const nextUrl = buildReaderUrl(
        window.location.href,
        relPath,
        options.anchor ?? null,
      );
      try {
        window.history.pushState({ path: relPath }, "", nextUrl);
      } catch {
        // Ignore history restrictions
      }
      setHistoryStack((prev) => [...prev, relPath]);
    }
  };

  const handleBack = () => {
    if (historyStack().length <= 1) return;
    setHistoryStack((prev) => prev.slice(0, -1));
    window.history.back();
  };

  const handleNavigateLink = (rawTarget: string) => {
    const cur = currentPath() ?? "";
    const resolved = resolveMobileLinkTarget(rawTarget, cur, allFiles());
    if (resolved.kind === "ignore") return;
    if (resolved.kind === "external") {
      window.open(resolved.href, "_blank", "noopener,noreferrer");
      return;
    }
    if (resolved.kind === "hash") {
      if (articleHostEl) {
        scrollNotistHostToHeading(articleHostEl, resolved.id, {
          behavior: "smooth",
          block: "start",
        });
      }
      return;
    }
    openFile(resolved.relPath, { anchor: resolved.anchor ?? null });
  };

  const handleSelectHeading = (entry: OutlineEntry) => {
    if (currentDocKind() === "code" && entry.line) {
      setTargetLine(entry.line);
      return;
    }
    if (articleHostEl) {
      scrollNotistHostToHeading(articleHostEl, entry.id, {
        behavior: "smooth",
        block: "start",
        fallbackText: entry.text,
      });
    }
  };

  const handleMainScroll = (e: Event) => {
    const el = e.currentTarget as HTMLDivElement;
    const top = el.scrollTop;
    const delta = top - lastScrollTop;
    lastScrollTop = top;

    if (
      !currentPath() ||
      isPackageViewActive() ||
      blockSelectMode() ||
      drawerOpen() ||
      searchOpen() ||
      outlineOpen() ||
      appearanceOpen() ||
      breadcrumbOpen()
    ) {
      setTopBarHidden(false);
      return;
    }

    if (top <= 24) {
      setTopBarHidden(false);
    } else if (delta > 8 && top > 64) {
      setTopBarHidden(true);
    } else if (delta < -6) {
      setTopBarHidden(false);
    }
  };

  // Fetch raw source text for lossless Mode A/B source-line slicing and sync active file to OrcaController
  createEffect(
    () => ({
      enabled: orcaEnabled(),
      ws: workspace(),
      path: currentPath(),
      kind: currentDocKind(),
      tick: refreshTick(),
      isEditing: editing(),
    }),
    ({ enabled, ws, path, kind, isEditing }) => {
      if (!enabled || !ws || isEditing) return;
      const seq = ++rawTextReqSeq;
      setCurrentRawText(null);
      orcaController.syncFromActiveEditor(buildMobileFileSnapshot(path, null));

      if (!path || (kind !== "notist" && kind !== "code")) {
        return;
      }

      void transport
        .readFile(path)
        .then((text) => {
          if (seq !== rawTextReqSeq || currentPath() !== path) return;
          setCurrentRawText(text);
          orcaController.syncFromActiveEditor(
            buildMobileFileSnapshot(path, text),
          );
        })
        .catch(() => {
          // Graceful fallback to DOM text when raw text is unavailable offline
        });
    },
  );

  // Keep Orca context chips (auto-synced and pinned) in sync with mobile editor dirty state
  createEffect(
    () => ({
      enabled: orcaEnabled(),
      path: currentPath(),
      isEditing: editing(),
      dirty: editingDirty(),
    }),
    ({ enabled, path, isEditing, dirty }) => {
      if (!enabled) return;
      const dirtyPaths = new Set<string>();
      if (isEditing && dirty && path) {
        dirtyPaths.add(path);
      }
      orcaController.syncDirtyPaths(dirtyPaths);
    },
  );

  // Mode B: collect selectable blocks, apply highlight classes, and capture tap hits cleanly
  createEffect(
    () => ({
      active: blockSelectMode(),
      rendered: contentRenderedTick(),
      rawText: currentRawText(),
      path: currentPath(),
    }),
    ({ active, rawText }) => {
      if (!active || !articleHostEl) {
        return;
      }
      const host = articleHostEl;
      const blocks = collectSelectableBlocks(host, rawText);
      setSelectableBlocks(blocks);
      syncBlockSelectionDomClasses(blocks, blockSelectionRange(), true);

      const handleCaptureClick = (event: MouseEvent) => {
        const currentBlocks = selectableBlocks();
        const composed =
          typeof event.composedPath === "function"
            ? event.composedPath()
            : undefined;
        const hit = hitTestSelectableBlock(
          event.target,
          composed,
          currentBlocks,
          host,
        );
        if (!hit) return;
        event.preventDefault();
        event.stopPropagation();
        setBlockSelectionRange((prev) => {
          const nextRange = computeBlockSelectionTransition(prev, hit.index);
          syncBlockSelectionDomClasses(currentBlocks, nextRange, true);
          return nextRange;
        });
      };

      host.addEventListener("click", handleCaptureClick, true);
      return () => {
        host.removeEventListener("click", handleCaptureClick, true);
        syncBlockSelectionDomClasses(blocks, null, false);
      };
    },
  );

  // Keep DOM classes synced when block selection range is cleared externally
  createEffect(
    () => ({
      active: blockSelectMode(),
      range: blockSelectionRange(),
      blocks: selectableBlocks(),
    }),
    ({ active, range, blocks }) => {
      if (!active || blocks.length === 0) return;
      syncBlockSelectionDomClasses(blocks, range, true);
    },
  );

  // Mode A: track native text selection inside the reading container
  createEffect(
    () => ({
      enabled: orcaEnabled(),
      tab: activeTab(),
      blockMode: blockSelectMode(),
      path: currentPath(),
    }),
    ({ enabled, tab, blockMode, path }) => {
      if (!enabled || tab !== "reader" || blockMode || !path) {
        setNativeSelection(null);
        return;
      }

      const syncNativeSelection = () => {
        const container = articleHostEl ?? scrollEl;
        if (!container) {
          setNativeSelection(null);
          return;
        }
        const sel = extractNativeTextSelection(
          window.getSelection(),
          container,
          currentRawText(),
        );
        setNativeSelection(sel);
      };

      document.addEventListener("selectionchange", syncNativeSelection);
      return () => {
        document.removeEventListener("selectionchange", syncNativeSelection);
      };
    },
  );

  // Keep server watched dirs synced for the currently viewed document's directory
  // and any local media asset directories referenced by the rendered document.
  createEffect(
    () => ({
      ws: workspace(),
      path: currentPath(),
      scope: activeScopePath(),
      assetDirs: getAssetHotReload().referencedAssetDirs(),
    }),
    ({ ws, path, scope, assetDirs }) => {
      if (!ws) return;
      const dirs = new Set<string>([""]);
      if (scope) dirs.add(scope);
      if (path) {
        const parent = getParentDir(path);
        if (parent) dirs.add(parent);
      }
      for (const dir of assetDirs) {
        if (dir) dirs.add(dir);
      }
      void transport.setWatchedDirs(Array.from(dirs)).catch(() => undefined);
    },
  );

  // Refresh git status when drawer opens so collapsed/unwatched changes stay current
  createEffect(
    () => drawerOpen(),
    (open) => {
      if (open && gitEnabled() && workspace() && !offlineMode()) {
        void refreshGitStatus();
      }
    },
  );

  // Lifecycle: bootstrap, SSE/WS workspace & git watcher, popstate, auth, viewport & offline listeners
  onSettled(() => {
    void bootstrapWorkspace();

    const unsubViewport = subscribeSoftKeyboardViewport(setViewport);

    const unsubAuth = transport.onAuthRequired?.(() => {
      handleAuthRequired();
    });

    const unsubOfflineCache = transport.onOfflineCacheChange?.((fromCache) => {
      setFromOfflineCache(fromCache);
    });

    const unsubCaps = transport.onCapabilitiesChanged?.((caps) => {
      setOrcaEnabled(Boolean(caps.orca));
      const nextWritable = Boolean(caps.write && !caps.readOnly);
      setWriteEnabled(nextWritable);
      if (!nextWritable) {
        setEditing(false);
        setEditingDirty(false);
      }
      const wasGitEnabled = gitEnabled();
      const nextGitEnabled = Boolean(caps.git);
      setGitEnabled(nextGitEnabled);
      if (!nextGitEnabled) {
        setGitStatus(EMPTY_GIT_STATUS);
      } else if (!wasGitEnabled && workspace()) {
        void refreshGitStatus();
      }
    });

    const unsubGit = transport.onGitChanged?.(() => {
      if (gitEnabled()) {
        void refreshGitStatus();
      }
    });

    const unsubReconnect = transport.onReconnected?.(() => {
      if (gitEnabled()) {
        void refreshGitStatus();
      }
    });

    const unsubFs = transport.onWorkspaceChanged(
      (event?: WorkspaceChangeEvent) => {
        if (gitEnabled()) {
          void refreshGitStatus();
        }
        const cur = currentPath();
        if (!event || event.hasUnknownChanges) {
          setRefreshTick((t) => t + 1);
          void refreshDirectoryTree();
          return;
        }
        const changedPaths = event.changes.map((c) => c.path);
        if (cur && changedPaths.includes(cur)) {
          setRefreshTick((t) => t + 1);
        }
        if (
          event.changes.some(
            (c) => c.kind === "created" || c.kind === "deleted",
          )
        ) {
          void refreshDirectoryTree();
        }
      },
    );

    const onPopState = () => {
      const loc = parseReaderLocation(
        window.location.search,
        window.location.hash,
      );
      if (
        editing() &&
        editingDirty() &&
        loc.path !== currentPath() &&
        !window.confirm("当前文档有未保存的改动，确定离开编辑？")
      ) {
        const stayUrl = buildReaderUrl(
          window.location.href,
          currentPath(),
          null,
        );
        try {
          window.history.pushState({ path: currentPath() }, "", stayUrl);
        } catch {
          // Ignore history restrictions
        }
        return;
      }
      setHistoryStack((prev) => {
        if (prev.length > 1 && prev[prev.length - 2] === loc.path) {
          return prev.slice(0, -1);
        }
        return [loc.path];
      });
      openFile(loc.path, { anchor: loc.anchor, pushHistory: false });
    };

    const onOnline = () => {
      setOfflineMode(false);
      setFromOfflineCache(false);
      if (gitEnabled()) {
        void refreshGitStatus();
      }
    };
    const onOffline = () => {
      setOfflineMode(true);
    };

    window.addEventListener("popstate", onPopState);
    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);

    return () => {
      unsubViewport();
      unsubAuth?.();
      unsubOfflineCache?.();
      unsubCaps?.();
      unsubGit?.();
      unsubReconnect?.();
      unsubFs();
      window.removeEventListener("popstate", onPopState);
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOffline);
    };
  });

  const handleSwitchToWorkbench = () => {
    const nextUrl = buildShellModeUrl(window.location.href, "workbench");
    window.location.assign(nextUrl);
  };

  const handleLogout = async () => {
    setDrawerOpen(false);
    await clearAllOfflineCaches();
    await transport.auth?.logout().catch(() => undefined);
    setWorkspace(null);
    setGitStatus(EMPTY_GIT_STATUS);
    setAuthRequired(true);
  };

  const updateTheme = (theme: ReaderThemeMode) => {
    setPrefs((prev) => ({ ...prev, theme }));
  };

  const updateFontSize = (fontSize: ReaderFontSize) => {
    setPrefs((prev) => ({ ...prev, fontSize }));
  };

  const breadcrumbSegments = createMemo(() => {
    const p = currentPath();
    if (!p) return [];
    const parts = p.split("/");
    return parts.map((label, idx) => ({
      label,
      path: parts.slice(0, idx + 1).join("/"),
      isLast: idx === parts.length - 1,
    }));
  });

  const topbarTitle = createMemo(() => {
    const p = currentPath();
    if (p) return getFileBaseName(p);
    return workspace()?.name || "Celestite";
  });

  return (
    <Show
      when={!authRequired()}
      fallback={
        <MobileLoginView
          authStatus={authStatus()}
          onAuthenticated={() => {
            setAuthRequired(false);
            void bootstrapWorkspace();
          }}
        />
      }
    >
      <div
        class={{
          "mobile-shell": true,
          "has-bottom-tabs": showBottomTabBar(),
          "is-keyboard-open": chatKeyboardOpen(),
        }}
        style={shellViewportStyle()}
      >
        <div
          class={{
            "mobile-tab-panel": true,
            "is-reader": true,
            "is-hidden-tab": orcaEnabled() && activeTab() !== "reader",
          }}
        >
          <header
            class={{
              "mobile-topbar": true,
              "is-hidden": topBarHidden(),
            }}
          >
            <div class="mobile-topbar-left">
              <button
                type="button"
                class="mobile-icon-btn"
                aria-label="打开目录抽屉"
                onClick={() => {
                  setAppearanceOpen(false);
                  setBreadcrumbOpen(false);
                  setDrawerOpen(true);
                }}
              >
                <MenuIcon />
              </button>
              <Show when={canGoBack()}>
                <button
                  type="button"
                  class="mobile-icon-btn"
                  aria-label="返回上一页"
                  onClick={handleBack}
                >
                  <BackArrowIcon />
                </button>
              </Show>
            </div>

            <button
              type="button"
              class="mobile-topbar-title-btn"
              disabled={!currentPath()}
              title={currentPath() ?? topbarTitle()}
              onClick={() => {
                if (!currentPath()) return;
                setAppearanceOpen(false);
                setBreadcrumbOpen((prev) => !prev);
              }}
            >
              <span class="mobile-topbar-title">{topbarTitle()}</span>
              <Show when={showOfflineBadge()}>
                <span class="mobile-offline-pill">离线缓存</span>
              </Show>
            </button>

            <div class="mobile-topbar-right">
              <Show when={canEditCurrentDoc()}>
                <button
                  type="button"
                  class="mobile-icon-btn"
                  aria-label="编辑文档"
                  title="编辑"
                  data-mobile-edit-btn="true"
                  onClick={enterEditMode}
                >
                  <EditPencilIcon />
                </button>
              </Show>

              <Show when={showBlockSelectButton()}>
                <button
                  type="button"
                  class={{
                    "mobile-icon-btn": true,
                    "is-active": blockSelectMode(),
                  }}
                  aria-label="选块引用"
                  aria-pressed={blockSelectMode() ? "true" : "false"}
                  title={blockSelectMode() ? "退出选块模式" : "选块引用"}
                  onClick={toggleBlockSelectMode}
                >
                  <BlockSelectIcon />
                </button>
              </Show>

              <button
                type="button"
                class="mobile-icon-btn"
                aria-label="搜索"
                onClick={() => {
                  setAppearanceOpen(false);
                  setBreadcrumbOpen(false);
                  setSearchOpen(true);
                }}
              >
                <SearchIcon />
              </button>

              <Show when={showOutlineButton()}>
                <button
                  type="button"
                  class="mobile-icon-btn"
                  aria-label="大纲"
                  onClick={() => {
                    setAppearanceOpen(false);
                    setBreadcrumbOpen(false);
                    setOutlineOpen(true);
                  }}
                >
                  <OutlineRailIcon size={17} />
                </button>
              </Show>

              <button
                type="button"
                class={{
                  "mobile-icon-btn": true,
                  "is-active": appearanceOpen(),
                }}
                aria-label="外观与字号"
                aria-expanded={appearanceOpen() ? "true" : "false"}
                onClick={() => {
                  setBreadcrumbOpen(false);
                  setAppearanceOpen((prev) => !prev);
                }}
              >
                <AppearanceIcon />
              </button>
            </div>
          </header>

          <Show when={breadcrumbOpen() && currentPath()}>
            <div
              class="mobile-breadcrumb-bar"
              role="region"
              aria-label="文件路径"
            >
              <button
                type="button"
                class="mobile-breadcrumb-seg"
                onClick={() => openFile(null)}
              >
                {workspace()?.name || "Vault"}
              </button>
              <For each={breadcrumbSegments()}>
                {(seg) => (
                  <>
                    <span class="mobile-breadcrumb-sep">/</span>
                    <span
                      class={{
                        "mobile-breadcrumb-seg": true,
                        "is-current": seg.isLast,
                      }}
                    >
                      {seg.label}
                    </span>
                  </>
                )}
              </For>
            </div>
          </Show>

          <Show when={appearanceOpen()}>
            <div
              class="mobile-popover-backdrop"
              onClick={() => setAppearanceOpen(false)}
            />
            <div
              class="mobile-appearance-popover"
              role="dialog"
              aria-label="主题与字号设置"
            >
              <div class="mobile-pref-group">
                <span class="mobile-pref-label">主题</span>
                <div class="mobile-segmented">
                  {(
                    [
                      ["light", "浅色"],
                      ["dark", "深色"],
                      ["system", "跟随系统"],
                    ] as const
                  ).map(([value, label]) => (
                    <button
                      type="button"
                      class={{
                        "mobile-seg-btn": true,
                        "is-active": prefs().theme === value,
                      }}
                      onClick={() => updateTheme(value)}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>

              <div class="mobile-pref-group">
                <span class="mobile-pref-label">字号</span>
                <div class="mobile-segmented">
                  {(
                    [
                      ["sm", "小"],
                      ["md", "中"],
                      ["lg", "大"],
                    ] as const
                  ).map(([value, label]) => (
                    <button
                      type="button"
                      class={{
                        "mobile-seg-btn": true,
                        "is-active": prefs().fontSize === value,
                      }}
                      onClick={() => updateFontSize(value)}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>
            </div>
          </Show>

          <Show
            when={
              !editing() &&
              currentPath() &&
              currentDocKind() === "notist" &&
              mobileSwitcherViews().length > 0
            }
          >
            <div
              class="mobile-view-switcher"
              role="tablist"
              aria-label="文档视图切换"
            >
              <button
                type="button"
                role="tab"
                aria-selected={
                  activePackageViewId() === "reader" ? "true" : "false"
                }
                class={{
                  "mobile-view-pill": true,
                  "is-active": activePackageViewId() === "reader",
                }}
                onClick={() => selectDocumentView("reader")}
              >
                阅读
              </button>
              <For each={mobileSwitcherViews()}>
                {(view) => (
                  <button
                    type="button"
                    role="tab"
                    data-mobile-view-id={view.editorId}
                    aria-selected={
                      activePackageViewId() === view.editorId ? "true" : "false"
                    }
                    class={{
                      "mobile-view-pill": true,
                      "is-active": activePackageViewId() === view.editorId,
                    }}
                    onClick={() => selectDocumentView(view.editorId)}
                  >
                    {view.title}
                  </button>
                )}
              </For>
            </div>
          </Show>

          <main
            ref={(el) => {
              scrollEl = el;
            }}
            class={{
              "mobile-main": true,
              "is-block-select": blockSelectMode(),
              "is-fullbleed-viewer":
                isPackageViewActive() ||
                (currentDocKind() !== null &&
                  currentDocKind() !== "notist" &&
                  currentDocKind() !== "code" &&
                  currentDocKind() !== "unsupported"),
            }}
            onScroll={handleMainScroll}
          >
            <Show when={booting()}>
              <div class="mobile-reader-status">正在连接 Vault…</div>
            </Show>

            <Show when={!booting() && bootError()}>
              {(err) => (
                <div class="mobile-reader-error">
                  <p class="mobile-reader-error-title">无法加载 Vault</p>
                  <p class="mobile-reader-error-detail">{err()}</p>
                  <button
                    type="button"
                    class="mobile-retry-btn"
                    onClick={() => void bootstrapWorkspace()}
                  >
                    重试
                  </button>
                </div>
              )}
            </Show>

            <Show when={!booting() && !bootError() && workspace()}>
              {(ws) => (
                <Show
                  when={currentPath()}
                  fallback={
                    <div class="mobile-home">
                      <div class="mobile-home-hero">
                        <h1 class="mobile-home-title">{ws().name}</h1>
                        <p class="mobile-home-meta">
                          {writeEnabled() ? "阅读与编辑模式" : "只读阅读模式"}
                          <Show when={allFiles().length > 0}>
                            {" "}
                            · {allFiles().length} 个文件
                          </Show>
                        </p>
                      </div>

                      <button
                        type="button"
                        class="mobile-home-search-trigger"
                        onClick={() => setSearchOpen(true)}
                      >
                        <SearchIcon />
                        <span>搜索文件名或 Vault 全文…</span>
                      </button>

                      <Show when={scopes().length > 0}>
                        <section class="mobile-home-section">
                          <div class="mobile-home-section-header">
                            <h2 class="mobile-home-section-title">
                              Scope 快捷入口
                            </h2>
                          </div>
                          <div class="mobile-scope-grid">
                            <For each={scopes()}>
                              {(scope) => (
                                <button
                                  type="button"
                                  class={{
                                    "mobile-scope-card": true,
                                    "is-active":
                                      activeScopePath() === scope.path,
                                  }}
                                  onClick={() => {
                                    setActiveScopePath(scope.path);
                                    setDrawerOpen(true);
                                  }}
                                >
                                  <span class="mobile-scope-card-name">
                                    {scope.name}
                                  </span>
                                  <span class="mobile-scope-card-path">
                                    {scope.path}
                                  </span>
                                </button>
                              )}
                            </For>
                          </div>
                        </section>
                      </Show>

                      <section class="mobile-home-section">
                        <div class="mobile-home-section-header">
                          <h2 class="mobile-home-section-title">最近阅读</h2>
                          <button
                            type="button"
                            class="mobile-home-browse-link"
                            onClick={() => setDrawerOpen(true)}
                          >
                            浏览目录
                          </button>
                        </div>
                        <Show
                          when={recentReads().length > 0}
                          fallback={
                            <div class="mobile-home-empty">
                              暂无阅读记录，可从左上角目录或上方搜索打开文档。
                            </div>
                          }
                        >
                          <div class="mobile-recent-list">
                            <For each={recentReads()}>
                              {(entry) => {
                                const git = () => getGitStatus(entry.path);
                                const badge = () => getGitStatusBadge(git());
                                const gitLabel = () =>
                                  getGitStatusLabel(git(), "file");
                                return (
                                  <button
                                    type="button"
                                    class={{
                                      "mobile-recent-card": true,
                                      "git-added": git() === "added",
                                      "git-modified": git() === "modified",
                                      "git-conflict": git() === "conflict",
                                      "git-ignored": git() === "ignored",
                                    }}
                                    onClick={() => openFile(entry.path)}
                                  >
                                    <span
                                      class="mobile-tree-icon"
                                      aria-hidden="true"
                                    >
                                      {renderFileTypeIcon(entry.name)}
                                    </span>
                                    <span class="mobile-recent-info">
                                      <span class="mobile-recent-name">
                                        {entry.name}
                                      </span>
                                      <Show when={getParentDir(entry.path)}>
                                        {(dir) => (
                                          <span class="mobile-recent-dir">
                                            {dir()}
                                          </span>
                                        )}
                                      </Show>
                                    </span>
                                    <Show when={badge()}>
                                      {(letter) => (
                                        <span
                                          class="mobile-git-slot"
                                          title={gitLabel()}
                                          aria-label={gitLabel()}
                                        >
                                          <span
                                            class={{
                                              "mobile-git-badge": true,
                                              "is-added": git() === "added",
                                              "is-modified":
                                                git() === "modified",
                                              "is-conflict":
                                                git() === "conflict",
                                            }}
                                          >
                                            {letter()}
                                          </span>
                                        </span>
                                      )}
                                    </Show>
                                  </button>
                                );
                              }}
                            </For>
                          </div>
                        </Show>
                      </section>
                    </div>
                  }
                >
                  {(relPath) => (
                    <MobileDocumentView
                      relPath={relPath()}
                      vaultRoot={ws().rootPath}
                      refreshTick={refreshTick()}
                      sourceText={currentRawText()}
                      activeViewId={activePackageViewId()}
                      pendingAnchor={pendingAnchor()}
                      targetLine={targetLine()}
                      onConsumeAnchor={() => setPendingAnchor(null)}
                      onConsumeTargetLine={() => setTargetLine(null)}
                      onHeadingsChange={setHeadings}
                      onAvailableViewsChange={(views) => {
                        setAvailablePackageViews(views);
                      }}
                      onSelectView={(viewId) => selectDocumentView(viewId)}
                      onViewMissingAuthoritatively={() => {
                        const p = currentPath();
                        if (p) {
                          setMobileFileView(vaultKey(), p, "reader");
                        }
                        setActivePackageViewId("reader");
                      }}
                      onNavigateLink={handleNavigateLink}
                      onOpenLocation={(path, line) =>
                        openFile(path, { line: line ?? null })
                      }
                      onAuthRequired={handleAuthRequired}
                      onOfflineCacheState={setFromOfflineCache}
                      getScrollContainer={() => scrollEl}
                      onArticleHostRef={(el) => {
                        articleHostEl = el;
                      }}
                      onContentRendered={() =>
                        setContentRenderedTick((t) => t + 1)
                      }
                    />
                  )}
                </Show>
              )}
            </Show>
          </main>

          <Show when={editing() && currentPath()}>
            {(editPath) => (
              <MobileTextEditor
                relPath={editPath()}
                onSaved={(content) => {
                  setCurrentRawText(content);
                  if (orcaEnabled()) {
                    orcaController.syncFromActiveEditor(
                      buildMobileFileSnapshot(editPath(), content),
                    );
                  }
                  setRefreshTick((t) => t + 1);
                  if (gitEnabled()) {
                    void refreshGitStatus();
                  }
                }}
                onDone={(savedContent) => {
                  if (savedContent !== undefined) {
                    setCurrentRawText(savedContent);
                    if (orcaEnabled()) {
                      orcaController.syncFromActiveEditor(
                        buildMobileFileSnapshot(editPath(), savedContent),
                      );
                    }
                    setRefreshTick((t) => t + 1);
                    if (gitEnabled()) {
                      void refreshGitStatus();
                    }
                  }
                  setEditing(false);
                  setEditingDirty(false);
                }}
                onCancel={() => {
                  setEditing(false);
                  setEditingDirty(false);
                }}
                onDirtyChange={setEditingDirty}
                onAuthRequired={handleAuthRequired}
              />
            )}
          </Show>
        </div>

        <Show when={orcaEnabled() && workspace()}>
          {(ws) => (
            <div
              class={{
                "mobile-tab-panel": true,
                "is-chat": true,
                "is-hidden-tab": activeTab() !== "chat",
              }}
            >
              <MobileOrcaView
                vaultRoot={ws().rootPath}
                activeScopePath={activeScopePath()}
                currentFilePath={currentPath()}
                allFiles={allFiles()}
                active={activeTab() === "chat"}
                keyboardOpen={chatKeyboardOpen()}
                viewportHeight={viewport().viewportHeight}
                controller={orcaController}
                onOpenDocument={(relPath, opts) => {
                  switchTab("reader");
                  openFile(relPath, {
                    line: opts?.line ?? null,
                    anchor: opts?.anchor ?? null,
                  });
                }}
                onScrollContainerRef={(el) => {
                  chatScrollEl = el;
                }}
              />
            </div>
          )}
        </Show>

        <Show when={showNativeSelectionBar() && nativeSelection()}>
          {(sel) => {
            const lineLabel = () =>
              formatLineRangeLabel(sel().startLine, sel().endLine);
            return (
              <div
                class="mobile-selection-bar"
                role="region"
                aria-label="划选引用操作栏"
              >
                <div class="mobile-selection-summary">
                  <span>已选 {sel().charCount} 字</span>
                  <Show when={lineLabel()}>
                    {(lbl) => (
                      <span class="mobile-selection-lines">· {lbl()}</span>
                    )}
                  </Show>
                </div>
                <div class="mobile-selection-actions">
                  <button
                    type="button"
                    class="mobile-selection-btn"
                    onClick={() => {
                      window.getSelection()?.removeAllRanges();
                      setNativeSelection(null);
                    }}
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    class="mobile-selection-btn is-primary"
                    onClick={() => sendSelectionToOrca(sel())}
                  >
                    {askBotLabel()}
                  </button>
                </div>
              </div>
            );
          }}
        </Show>

        <Show when={showBlockSelectBar()}>
          <div
            class="mobile-selection-bar is-block-mode"
            role="region"
            aria-label="选块引用操作栏"
          >
            <div class="mobile-selection-summary">
              <Show
                when={blockSelectionPayload()}
                fallback={
                  <span class="mobile-selection-hint">
                    轻点选块，再点另一块连选区间
                  </span>
                }
              >
                {(payload) => {
                  const lineLabel = () =>
                    formatLineRangeLabel(
                      payload().startLine,
                      payload().endLine,
                    );
                  return (
                    <>
                      <span>已选 {payload().blockCount} 块</span>
                      <Show when={lineLabel()}>
                        {(lbl) => (
                          <span class="mobile-selection-lines">· {lbl()}</span>
                        )}
                      </Show>
                    </>
                  );
                }}
              </Show>
            </div>
            <div class="mobile-selection-actions">
              <Show when={blockSelectionRange() !== null}>
                <button
                  type="button"
                  class="mobile-selection-btn"
                  onClick={() => setBlockSelectionRange(null)}
                >
                  清空
                </button>
              </Show>
              <button
                type="button"
                class="mobile-selection-btn"
                onClick={exitBlockSelectMode}
              >
                取消
              </button>
              <button
                type="button"
                class="mobile-selection-btn is-primary"
                disabled={!blockSelectionPayload()}
                onClick={() => {
                  const payload = blockSelectionPayload();
                  if (payload) {
                    sendSelectionToOrca(payload);
                  }
                }}
              >
                {askBotLabel()}
              </button>
            </div>
          </div>
        </Show>

        <Show when={showBottomTabBar()}>
          <nav class="mobile-bottom-tabs" aria-label="主功能切换">
            <button
              type="button"
              class={{
                "mobile-bottom-tab": true,
                "is-active": activeTab() === "reader",
              }}
              aria-current={activeTab() === "reader" ? "page" : undefined}
              onClick={() => switchTab("reader")}
            >
              <ReaderTabIcon />
              <span>阅读</span>
            </button>
            <button
              type="button"
              class={{
                "mobile-bottom-tab": true,
                "is-active": activeTab() === "chat",
              }}
              aria-current={activeTab() === "chat" ? "page" : undefined}
              onClick={() => switchTab("chat")}
            >
              <span class="mobile-bottom-tab-icon-wrap">
                <ChatTabIcon />
                <Show when={orcaController.hasAnyWorkingChat()}>
                  <span class="mobile-bottom-tab-pulse" aria-hidden="true" />
                </Show>
              </span>
              <span>对话</span>
            </button>
          </nav>
        </Show>

        <MobileDrawer
          open={drawerOpen()}
          vaultName={workspace()?.name ?? "Vault"}
          scopes={scopes()}
          activeScopePath={activeScopePath()}
          currentFilePath={currentPath()}
          recentReads={recentReads()}
          rootEntries={workspace()?.entries ?? []}
          getGitStatus={getGitStatus}
          canWrite={writeEnabled()}
          treeRefreshTick={treeRefreshTick()}
          canSwitchToWorkbench={isWebMode()}
          canLogout={canLogout()}
          onSelectScope={setActiveScopePath}
          onSelectFile={(path) => openFile(path)}
          onCreatedFile={(relPath, openInEditor) => {
            void refreshDirectoryTree();
            setDrawerOpen(false);
            openFile(relPath);
            if (
              openInEditor &&
              writeEnabled() &&
              isMobileEditableDocumentKind(classifyMobileDocumentKind(relPath))
            ) {
              setEditing(true);
            }
          }}
          onCreatedFolder={() => {
            void refreshDirectoryTree();
          }}
          onRenamedEntry={(oldPath, newPath) => {
            setRecentReads(
              renameRecentReadsByPrefix(vaultKey(), oldPath, newPath),
            );
            renameMobileFileViewsByPrefix(vaultKey(), oldPath, newPath);
            const cur = currentPath();
            if (cur) {
              const remapped = remapPathAfterRename(cur, oldPath, newPath);
              if (remapped !== cur) {
                openFile(remapped, { pushHistory: false });
              }
            }
            void refreshDirectoryTree();
          }}
          onDeletedEntry={(relPath) => {
            setRecentReads(removeRecentReadsByPrefix(vaultKey(), relPath));
            removeMobileFileViewsByPrefix(vaultKey(), relPath);
            if (isPathAffectedByDelete(currentPath(), relPath)) {
              setEditing(false);
              setEditingDirty(false);
              openFile(null);
            }
            void refreshDirectoryTree();
          }}
          onSwitchToWorkbench={handleSwitchToWorkbench}
          onLogout={() => void handleLogout()}
          onAuthRequired={handleAuthRequired}
          onClose={() => setDrawerOpen(false)}
        />

        <MobileOutlineSheet
          open={outlineOpen()}
          relPath={currentPath()}
          headings={headings()}
          onSelectHeading={handleSelectHeading}
          onAuthRequired={handleAuthRequired}
          onClose={() => setOutlineOpen(false)}
        />

        <MobileSearchSheet
          open={searchOpen()}
          activeScopePath={activeScopePath()}
          activeScopeName={activeScopeName()}
          allFiles={allFiles()}
          recentReads={recentReads()}
          showHiddenFiles={workspace()?.settings?.showHiddenFiles ?? false}
          onEnsureFileIndex={() => ensureFileIndex(false)}
          onOpenFile={(path, line) => openFile(path, { line: line ?? null })}
          onAuthRequired={handleAuthRequired}
          onClose={() => setSearchOpen(false)}
        />
      </div>
    </Show>
  );
}
