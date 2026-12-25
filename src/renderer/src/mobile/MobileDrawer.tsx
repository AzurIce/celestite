import type { GitFileStatus, VaultScope, WorkspaceEntry } from "@shared/ipc";
import { createEffect, createSignal, For, onSettled, Show } from "solid-js";
import {
  getGitStatusBadge,
  getGitStatusLabel,
} from "../../../shared/gitStatus";
import {
  renderFileTypeIcon,
  renderFolderTypeIcon,
} from "../components/FileIcons";
import {
  ChevronDownIcon,
  ChevronRightIcon,
  CloseIcon,
} from "../components/Icons";
import { getTransport, isAuthStatusError } from "../transport";
import { getParentDir, type RecentReadEntry } from "./mode";

export interface MobileDrawerProps {
  open: boolean;
  vaultName: string;
  scopes: readonly VaultScope[];
  activeScopePath: string;
  currentFilePath: string | null;
  recentReads: readonly RecentReadEntry[];
  rootEntries: readonly WorkspaceEntry[];
  getGitStatus?: (relPath: string) => GitFileStatus | undefined;
  canSwitchToWorkbench: boolean;
  canLogout: boolean;
  onSelectScope: (scopePath: string) => void;
  onSelectFile: (relPath: string) => void;
  onSwitchToWorkbench: () => void;
  onLogout: () => void;
  onAuthRequired: () => void;
  onClose: () => void;
}

export function MobileDrawer(props: MobileDrawerProps) {
  const [expandedDirs, setExpandedDirs] = createSignal<Record<string, boolean>>(
    {},
  );
  const [dirChildren, setDirChildren] = createSignal<
    Record<string, WorkspaceEntry[]>
  >({});
  const [loadingDirs, setLoadingDirs] = createSignal<Record<string, boolean>>(
    {},
  );
  const [scopeEntries, setScopeEntries] = createSignal<WorkspaceEntry[]>([]);
  const [loadingScopeRoot, setLoadingScopeRoot] = createSignal(false);

  const loadDirectory = async (dirPath: string): Promise<WorkspaceEntry[]> => {
    setLoadingDirs((prev) => ({ ...prev, [dirPath]: true }));
    try {
      const entries = await getTransport().listDir(dirPath);
      setDirChildren((prev) => ({ ...prev, [dirPath]: entries }));
      return entries;
    } catch (err) {
      if (isAuthStatusError(err)) {
        props.onAuthRequired();
      }
      return [];
    } finally {
      setLoadingDirs((prev) => ({ ...prev, [dirPath]: false }));
    }
  };

  // Load entries for active scope root whenever scope changes or rootEntries update
  createEffect(
    () => ({
      scope: props.activeScopePath,
      roots: props.rootEntries,
      isOpen: props.open,
    }),
    ({ scope, roots, isOpen }) => {
      if (!scope) {
        setScopeEntries([...roots]);
        setLoadingScopeRoot(false);
        return;
      }
      const cached = dirChildren()[scope];
      if (cached) {
        setScopeEntries(cached);
        setLoadingScopeRoot(false);
        return;
      }
      if (!isOpen) return;
      setLoadingScopeRoot(true);
      void loadDirectory(scope).then((entries) => {
        setScopeEntries(entries);
        setLoadingScopeRoot(false);
      });
    },
  );

  // Auto-expand ancestor folders of the active file when drawer opens
  createEffect(
    () => ({ open: props.open, current: props.currentFilePath }),
    ({ open, current }) => {
      if (!open || !current) return;
      const parts = current.split("/");
      if (parts.length <= 1) return;
      let acc = "";
      const toExpand: string[] = [];
      for (let i = 0; i < parts.length - 1; i += 1) {
        acc = acc ? `${acc}/${parts[i]}` : parts[i]!;
        toExpand.push(acc);
      }
      setExpandedDirs((prev) => {
        const next = { ...prev };
        for (const dir of toExpand) next[dir] = true;
        return next;
      });
      for (const dir of toExpand) {
        if (!dirChildren()[dir]) {
          void loadDirectory(dir);
        }
      }
    },
  );

  onSettled(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && props.open) {
        props.onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  });

  const toggleFolder = (folderPath: string) => {
    const currentlyOpen = Boolean(expandedDirs()[folderPath]);
    setExpandedDirs((prev) => ({ ...prev, [folderPath]: !currentlyOpen }));
    if (!currentlyOpen && !dirChildren()[folderPath]) {
      void loadDirectory(folderPath);
    }
  };

  const visibleEntries = (entries: readonly WorkspaceEntry[]) =>
    entries.filter((entry) => !entry.name.startsWith("."));

  const renderTree = (entries: readonly WorkspaceEntry[], depth: number) => (
    <For each={visibleEntries(entries)}>
      {(entry) => {
        if (entry.kind === "folder") {
          const isExpanded = () => Boolean(expandedDirs()[entry.path]);
          const isLoading = () => Boolean(loadingDirs()[entry.path]);
          const children = () => dirChildren()[entry.path] ?? [];
          const git = () => props.getGitStatus?.(entry.path);
          const hasDirtyDot = () => {
            const st = git();
            return st === "added" || st === "modified" || st === "conflict";
          };
          const gitLabel = () => getGitStatusLabel(git(), "folder");
          return (
            <div class="mobile-tree-group">
              <button
                type="button"
                class={{
                  "mobile-tree-row": true,
                  "is-folder": true,
                  "git-added": git() === "added",
                  "git-modified": git() === "modified",
                  "git-conflict": git() === "conflict",
                  "git-ignored": git() === "ignored",
                }}
                style={{ "padding-left": `${14 + depth * 16}px` }}
                data-tree-path={entry.path}
                data-git-status={git()}
                aria-expanded={isExpanded() ? "true" : "false"}
                onClick={() => toggleFolder(entry.path)}
              >
                <span class="mobile-tree-chevron" aria-hidden="true">
                  <Show
                    when={isExpanded()}
                    fallback={<ChevronRightIcon size={13} />}
                  >
                    <ChevronDownIcon size={13} />
                  </Show>
                </span>
                <span class="mobile-tree-icon" aria-hidden="true">
                  {renderFolderTypeIcon(isExpanded())}
                </span>
                <span class="mobile-tree-label">{entry.name}</span>
                <Show when={hasDirtyDot()}>
                  <span
                    class="mobile-git-slot"
                    title={gitLabel()}
                    aria-label={gitLabel()}
                  >
                    <span
                      class={{
                        "mobile-git-dot": true,
                        "is-added": git() === "added",
                        "is-modified": git() === "modified",
                        "is-conflict": git() === "conflict",
                      }}
                    />
                  </span>
                </Show>
              </button>

              <Show when={isExpanded()}>
                <Show
                  when={!isLoading()}
                  fallback={
                    <div
                      class="mobile-tree-hint"
                      style={{ "padding-left": `${34 + depth * 16}px` }}
                    >
                      加载中…
                    </div>
                  }
                >
                  <Show
                    when={children().length > 0}
                    fallback={
                      <div
                        class="mobile-tree-hint"
                        style={{ "padding-left": `${34 + depth * 16}px` }}
                      >
                        空目录
                      </div>
                    }
                  >
                    {renderTree(children(), depth + 1)}
                  </Show>
                </Show>
              </Show>
            </div>
          );
        }

        const isActive = () => props.currentFilePath === entry.path;
        const git = () => props.getGitStatus?.(entry.path);
        const badge = () => getGitStatusBadge(git());
        const gitLabel = () => getGitStatusLabel(git(), "file");
        return (
          <button
            type="button"
            class={{
              "mobile-tree-row": true,
              "is-active": isActive(),
              "git-added": git() === "added",
              "git-modified": git() === "modified",
              "git-conflict": git() === "conflict",
              "git-ignored": git() === "ignored",
            }}
            style={{ "padding-left": `${30 + depth * 16}px` }}
            data-tree-path={entry.path}
            data-git-status={git()}
            onClick={() => {
              props.onSelectFile(entry.path);
              props.onClose();
            }}
          >
            <span class="mobile-tree-icon" aria-hidden="true">
              {renderFileTypeIcon(entry.name)}
            </span>
            <span class="mobile-tree-label">{entry.name}</span>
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
                      "is-modified": git() === "modified",
                      "is-conflict": git() === "conflict",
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
  );

  return (
    <Show when={props.open}>
      <div
        class="mobile-overlay-root"
        role="dialog"
        aria-modal="true"
        aria-label="目录导航"
      >
        <div class="mobile-backdrop" onClick={props.onClose} />
        <aside class="mobile-drawer">
          <div class="mobile-drawer-header">
            <div class="mobile-drawer-title-group">
              <span class="mobile-drawer-vault">
                {props.vaultName || "Vault"}
              </span>
              <Show when={props.activeScopePath}>
                {(scope) => (
                  <span class="mobile-drawer-scope-path">{scope()}</span>
                )}
              </Show>
            </div>
            <button
              type="button"
              class="mobile-icon-btn"
              aria-label="关闭目录"
              onClick={props.onClose}
            >
              <CloseIcon size={15} />
            </button>
          </div>

          <Show when={props.scopes.length > 0}>
            <div class="mobile-drawer-scopes" aria-label="Scope 切换">
              <button
                type="button"
                class={{
                  "mobile-scope-pill": true,
                  "is-active": props.activeScopePath === "",
                }}
                onClick={() => props.onSelectScope("")}
              >
                全部
              </button>
              <For each={props.scopes}>
                {(scope) => (
                  <button
                    type="button"
                    class={{
                      "mobile-scope-pill": true,
                      "is-active": props.activeScopePath === scope.path,
                    }}
                    onClick={() => props.onSelectScope(scope.path)}
                  >
                    {scope.name}
                  </button>
                )}
              </For>
            </div>
          </Show>

          <div class="mobile-drawer-scroll">
            <Show when={props.recentReads.length > 0}>
              <div class="mobile-drawer-section">
                <div class="mobile-drawer-section-label">最近阅读</div>
                <For each={props.recentReads.slice(0, 5)}>
                  {(item) => {
                    const git = () => props.getGitStatus?.(item.path);
                    const badge = () => getGitStatusBadge(git());
                    const gitLabel = () => getGitStatusLabel(git(), "file");
                    return (
                      <button
                        type="button"
                        class={{
                          "mobile-tree-row": true,
                          "is-recent": true,
                          "is-active": props.currentFilePath === item.path,
                          "git-added": git() === "added",
                          "git-modified": git() === "modified",
                          "git-conflict": git() === "conflict",
                          "git-ignored": git() === "ignored",
                        }}
                        data-recent-path={item.path}
                        data-git-status={git()}
                        onClick={() => {
                          props.onSelectFile(item.path);
                          props.onClose();
                        }}
                      >
                        <span class="mobile-tree-icon" aria-hidden="true">
                          {renderFileTypeIcon(item.name)}
                        </span>
                        <span class="mobile-recent-info">
                          <span class="mobile-tree-label">{item.name}</span>
                          <Show when={getParentDir(item.path)}>
                            {(dir) => (
                              <span class="mobile-recent-dir">{dir()}</span>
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
                                  "is-modified": git() === "modified",
                                  "is-conflict": git() === "conflict",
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

            <div class="mobile-drawer-section">
              <div class="mobile-drawer-section-label">文件目录</div>
              <Show
                when={!loadingScopeRoot()}
                fallback={<div class="mobile-tree-hint">正在加载目录…</div>}
              >
                <Show
                  when={scopeEntries().length > 0}
                  fallback={<div class="mobile-tree-hint">当前目录为空</div>}
                >
                  {renderTree(scopeEntries(), 0)}
                </Show>
              </Show>
            </div>
          </div>

          <Show when={props.canSwitchToWorkbench || props.canLogout}>
            <div class="mobile-drawer-footer">
              <Show when={props.canSwitchToWorkbench}>
                <button
                  type="button"
                  class="mobile-drawer-footer-btn"
                  onClick={props.onSwitchToWorkbench}
                >
                  工作台模式
                </button>
              </Show>
              <Show when={props.canLogout}>
                <button
                  type="button"
                  class="mobile-drawer-footer-btn is-muted"
                  onClick={props.onLogout}
                >
                  退出登录
                </button>
              </Show>
            </div>
          </Show>
        </aside>
      </div>
    </Show>
  );
}
