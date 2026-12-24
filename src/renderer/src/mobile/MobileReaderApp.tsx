import type {
  VaultScope,
  WorkspaceChangeEvent,
  WorkspaceSnapshot,
} from "@shared/ipc";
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
import { scrollNotistHostToHeading } from "../notist/documentHost";
import type { RenderedHeading } from "../notist/types";
import "../styles/notist-document.css";
import { getTransport, isAuthStatusError } from "../transport";
import type { AuthStatusInfo } from "../transport/types";
import { MobileDocumentView } from "./MobileDocumentView";
import { MobileDrawer } from "./MobileDrawer";
import { MobileLoginView } from "./MobileLoginView";
import { MobileOutlineSheet, type OutlineEntry } from "./MobileOutlineSheet";
import { MobileSearchSheet } from "./MobileSearchSheet";
import {
  buildReaderUrl,
  buildShellModeUrl,
  classifyMobileDocumentKind,
  getFileBaseName,
  getParentDir,
  parseReaderLocation,
  READER_FONT_SIZE_PX,
  readReaderPreferences,
  readRecentReads,
  recordRecentRead,
  resolveMobileLinkTarget,
  writeReaderPreferences,
  type ReaderFontSize,
  type ReaderPreferences,
  type ReaderThemeMode,
  type RecentReadEntry,
} from "./mode";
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

export default function MobileReaderApp() {
  const transport = getTransport();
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

  const [currentPath, setCurrentPath] = createSignal<string | null>(
    initialLoc.path,
  );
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
  const [refreshTick, setRefreshTick] = createSignal(0);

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
  let articleHostEl: HTMLDivElement | undefined;
  let lastScrollTop = 0;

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

  const showOutlineButton = createMemo(() => {
    const kind = currentDocKind();
    return kind === "notist" || kind === "code";
  });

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
    void transport
      .listAllFiles()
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
      getNotistClient().setComponentsDir(
        init.workspace.settings.notistComponentsDir,
      );

      const vKey = init.workspace.name || init.workspace.rootPath;
      const initialPath = currentPath();
      if (initialPath) {
        setRecentReads(recordRecentRead(vKey, initialPath));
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

    if (relPath && relPath === prevPath) {
      if (options.anchor) {
        setPendingAnchor(options.anchor);
      }
      if (options.line) {
        setTargetLine(options.line);
      }
      return;
    }

    setCurrentPath(relPath);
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

  // Keep server watched dirs synced for the currently viewed document's directory
  createEffect(
    () => ({ ws: workspace(), path: currentPath(), scope: activeScopePath() }),
    ({ ws, path, scope }) => {
      if (!ws) return;
      const dirs = new Set<string>([""]);
      if (scope) dirs.add(scope);
      if (path) {
        const parent = getParentDir(path);
        if (parent) dirs.add(parent);
      }
      void transport.setWatchedDirs(Array.from(dirs)).catch(() => undefined);
    },
  );

  // Lifecycle: bootstrap, SSE workspace watcher, popstate, auth & offline listeners
  onSettled(() => {
    void bootstrapWorkspace();

    const unsubAuth = transport.onAuthRequired?.(() => {
      handleAuthRequired();
    });

    const unsubOfflineCache = transport.onOfflineCacheChange?.((fromCache) => {
      setFromOfflineCache(fromCache);
    });

    const unsubFs = transport.onWorkspaceChanged(
      (event?: WorkspaceChangeEvent) => {
        const cur = currentPath();
        if (!event || event.hasUnknownChanges) {
          setRefreshTick((t) => t + 1);
          ensureFileIndex(true);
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
          ensureFileIndex(true);
        }
      },
    );

    const onPopState = () => {
      const loc = parseReaderLocation(
        window.location.search,
        window.location.hash,
      );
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
    };
    const onOffline = () => {
      setOfflineMode(true);
    };

    window.addEventListener("popstate", onPopState);
    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);

    return () => {
      unsubAuth?.();
      unsubOfflineCache?.();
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
      <div class="mobile-shell">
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

        <main
          ref={(el) => {
            scrollEl = el;
          }}
          class={{
            "mobile-main": true,
            "is-fullbleed-viewer":
              currentDocKind() !== null &&
              currentDocKind() !== "notist" &&
              currentDocKind() !== "code" &&
              currentDocKind() !== "unsupported",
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
                        只读阅读模式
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
                                  "is-active": activeScopePath() === scope.path,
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
                            {(entry) => (
                              <button
                                type="button"
                                class="mobile-recent-card"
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
                              </button>
                            )}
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
                    pendingAnchor={pendingAnchor()}
                    targetLine={targetLine()}
                    onConsumeAnchor={() => setPendingAnchor(null)}
                    onHeadingsChange={setHeadings}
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
                  />
                )}
              </Show>
            )}
          </Show>
        </main>

        <MobileDrawer
          open={drawerOpen()}
          vaultName={workspace()?.name ?? "Vault"}
          scopes={scopes()}
          activeScopePath={activeScopePath()}
          currentFilePath={currentPath()}
          recentReads={recentReads()}
          rootEntries={workspace()?.entries ?? []}
          canSwitchToWorkbench={isWebMode()}
          canLogout={canLogout()}
          onSelectScope={setActiveScopePath}
          onSelectFile={(path) => openFile(path)}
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
          onEnsureFileIndex={() => ensureFileIndex(false)}
          onOpenFile={(path, line) => openFile(path, { line: line ?? null })}
          onAuthRequired={handleAuthRequired}
          onClose={() => setSearchOpen(false)}
        />
      </div>
    </Show>
  );
}
