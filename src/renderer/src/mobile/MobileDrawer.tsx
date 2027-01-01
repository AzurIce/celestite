import type { GitFileStatus, VaultScope, WorkspaceEntry } from "@shared/ipc";
import {
  createEffect,
  createSignal,
  flush,
  For,
  onSettled,
  Show,
} from "solid-js";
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
import {
  captureTreeRowAnchor,
  restoreTreeRowAnchor,
} from "../components/treeScrollAnchor";
import { getTransport, isAuthStatusError } from "../transport";
import {
  buildNewFolderPath,
  buildNewNotePath,
  buildRenamedPath,
  resolveMobileCreateTargetDir,
} from "./mobileEditorOps";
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
  canWrite?: boolean;
  treeRefreshTick?: number;
  canSwitchToWorkbench: boolean;
  canLogout: boolean;
  onSelectScope: (scopePath: string) => void;
  onSelectFile: (relPath: string) => void;
  onCreatedFile?: (relPath: string, openInEditor: boolean) => void;
  onCreatedFolder?: (relPath: string) => void;
  onRenamedEntry?: (
    oldPath: string,
    newPath: string,
    kind: "file" | "folder",
  ) => void;
  onDeletedEntry?: (relPath: string, kind: "file" | "folder") => void;
  onSwitchToWorkbench: () => void;
  onLogout: () => void;
  onAuthRequired: () => void;
  onClose: () => void;
}

function PlusIcon() {
  return (
    <svg
      width="15"
      height="15"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.6"
      stroke-linecap="round"
    >
      <path d="M8 3.25v9.5M3.25 8h9.5" />
    </svg>
  );
}

function MoreHorizontalIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor">
      <circle cx="3.25" cy="8" r="1.25" />
      <circle cx="8" cy="8" r="1.25" />
      <circle cx="12.75" cy="8" r="1.25" />
    </svg>
  );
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

  // Lightweight CRUD UI state (only ever activated when props.canWrite is true)
  const [actionEntry, setActionEntry] = createSignal<WorkspaceEntry | null>(
    null,
  );
  const [createDialog, setCreateDialog] = createSignal<{
    parentDir: string;
    kind: "file" | "folder";
  } | null>(null);
  const [createInput, setCreateInput] = createSignal("");
  const [createError, setCreateError] = createSignal<string | null>(null);
  const [renameDialog, setRenameDialog] = createSignal<WorkspaceEntry | null>(
    null,
  );
  const [renameInput, setRenameInput] = createSignal("");
  const [renameError, setRenameError] = createSignal<string | null>(null);
  const [deleteDialog, setDeleteDialog] = createSignal<WorkspaceEntry | null>(
    null,
  );
  const [deleteError, setDeleteError] = createSignal<string | null>(null);
  const [mutating, setMutating] = createSignal(false);

  let scrollEl: HTMLDivElement | undefined;
  let createInputEl: HTMLInputElement | undefined;
  let renameInputEl: HTMLInputElement | undefined;

  const canWrite = () => Boolean(props.canWrite);

  const loadDirectory = async (dirPath: string): Promise<WorkspaceEntry[]> => {
    setLoadingDirs((prev) => ({ ...prev, [dirPath]: true }));
    try {
      const entries = await getTransport().listDir(dirPath);
      setDirChildren((prev) => ({ ...prev, [dirPath]: entries }));
      if (dirPath && props.activeScopePath === dirPath) {
        setScopeEntries(entries);
      }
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

  const refreshParentDir = async (dirPath: string): Promise<void> => {
    if (!dirPath) {
      // Root entries come from props.rootEntries (refreshed by parent callback)
      return;
    }
    const entries = await loadDirectory(dirPath);
    if (props.activeScopePath === dirPath) {
      setScopeEntries(entries);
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

  // Reload active scope and expanded subdirectories when treeRefreshTick advances
  createEffect(
    () => ({ tick: props.treeRefreshTick ?? 0, isOpen: props.open }),
    ({ tick, isOpen }) => {
      if (tick === 0 || !isOpen) return;
      const scope = props.activeScopePath;
      if (scope) {
        void loadDirectory(scope);
      }
      const expanded = expandedDirs();
      for (const dir of Object.keys(expanded)) {
        if (expanded[dir]) {
          void loadDirectory(dir);
        }
      }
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

  // Close transient CRUD overlays if drawer closes or write permission is revoked
  createEffect(
    () => ({ open: props.open, writable: canWrite() }),
    ({ open, writable }) => {
      if (!open || !writable) {
        setActionEntry(null);
        setCreateDialog(null);
        setRenameDialog(null);
        setDeleteDialog(null);
      }
    },
  );

  onSettled(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || !props.open) return;
      if (deleteDialog()) {
        setDeleteDialog(null);
        return;
      }
      if (renameDialog()) {
        setRenameDialog(null);
        return;
      }
      if (createDialog()) {
        setCreateDialog(null);
        return;
      }
      if (actionEntry()) {
        setActionEntry(null);
        return;
      }
      props.onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  });

  const toggleFolder = (folderPath: string) => {
    const anchor = captureTreeRowAnchor(scrollEl, folderPath);
    const currentlyOpen = Boolean(expandedDirs()[folderPath]);
    setExpandedDirs((prev) => ({ ...prev, [folderPath]: !currentlyOpen }));
    flush();
    const settledScrollTop = restoreTreeRowAnchor(scrollEl, anchor);
    if (!currentlyOpen && !dirChildren()[folderPath]) {
      void loadDirectory(folderPath).then(() => {
        if (
          !scrollEl ||
          settledScrollTop === null ||
          Math.abs(scrollEl.scrollTop - settledScrollTop) >= 1
        ) {
          return;
        }
        flush();
        restoreTreeRowAnchor(scrollEl, anchor);
      });
    }
  };

  const openCreateDialog = (
    explicitFolderPath: string | null,
    kind: "file" | "folder",
  ) => {
    if (!canWrite()) return;
    const parentDir = resolveMobileCreateTargetDir(
      props.activeScopePath,
      explicitFolderPath,
    );
    setActionEntry(null);
    setCreateInput("");
    setCreateError(null);
    setCreateDialog({ parentDir, kind });
    requestAnimationFrame(() => {
      createInputEl?.focus();
    });
  };

  const submitCreate = async () => {
    const dlg = createDialog();
    if (!dlg || mutating()) return;
    const validated =
      dlg.kind === "file"
        ? buildNewNotePath(dlg.parentDir, createInput())
        : buildNewFolderPath(dlg.parentDir, createInput());
    if (!validated.ok) {
      setCreateError(validated.error);
      return;
    }

    setMutating(true);
    setCreateError(null);
    try {
      const transport = getTransport();
      if (dlg.kind === "file") {
        await transport.createFile(validated.relPath);
        await refreshParentDir(dlg.parentDir);
        setCreateDialog(null);
        props.onCreatedFile?.(validated.relPath, true);
      } else {
        await transport.createFolder(validated.relPath);
        await refreshParentDir(dlg.parentDir);
        setExpandedDirs((prev) => ({
          ...prev,
          ...(dlg.parentDir ? { [dlg.parentDir]: true } : {}),
          [validated.relPath]: true,
        }));
        setDirChildren((prev) => ({ ...prev, [validated.relPath]: [] }));
        setCreateDialog(null);
        props.onCreatedFolder?.(validated.relPath);
      }
    } catch (err) {
      if (isAuthStatusError(err)) {
        props.onAuthRequired();
        return;
      }
      setCreateError(
        err instanceof Error ? err.message : "创建失败，请检查名称是否已存在",
      );
    } finally {
      setMutating(false);
    }
  };

  const openRenameDialog = (entry: WorkspaceEntry) => {
    if (!canWrite()) return;
    setActionEntry(null);
    setRenameInput(entry.name);
    setRenameError(null);
    setRenameDialog(entry);
    requestAnimationFrame(() => {
      const el = renameInputEl;
      if (!el) return;
      el.focus();
      if (entry.kind === "file") {
        const dotIdx = entry.name.lastIndexOf(".");
        if (dotIdx > 0) {
          el.setSelectionRange(0, dotIdx);
          return;
        }
      }
      el.select();
    });
  };

  const submitRename = async () => {
    const entry = renameDialog();
    if (!entry || mutating()) return;
    const validated = buildRenamedPath(entry.path, renameInput());
    if (!validated.ok) {
      setRenameError(validated.error);
      return;
    }
    if (validated.unchanged) {
      setRenameDialog(null);
      return;
    }

    setMutating(true);
    setRenameError(null);
    try {
      await getTransport().renameEntry(entry.path, validated.relPath);
      const parentDir = getParentDir(entry.path);
      await refreshParentDir(parentDir);
      if (entry.kind === "folder") {
        setDirChildren((prev) => {
          const next: Record<string, WorkspaceEntry[]> = {};
          const oldPrefix = `${entry.path}/`;
          for (const [k, v] of Object.entries(prev)) {
            if (k === entry.path || k.startsWith(oldPrefix)) continue;
            next[k] = v;
          }
          return next;
        });
      }
      setRenameDialog(null);
      props.onRenamedEntry?.(entry.path, validated.relPath, entry.kind);
    } catch (err) {
      if (isAuthStatusError(err)) {
        props.onAuthRequired();
        return;
      }
      setRenameError(
        err instanceof Error ? err.message : "重命名失败，请检查目标名称",
      );
    } finally {
      setMutating(false);
    }
  };

  const openDeleteDialog = (entry: WorkspaceEntry) => {
    if (!canWrite()) return;
    setActionEntry(null);
    setDeleteError(null);
    setDeleteDialog(entry);
  };

  const submitDelete = async () => {
    const entry = deleteDialog();
    if (!entry || mutating()) return;

    setMutating(true);
    setDeleteError(null);
    try {
      await getTransport().deleteEntry(entry.path);
      const parentDir = getParentDir(entry.path);
      await refreshParentDir(parentDir);
      if (entry.kind === "folder") {
        setDirChildren((prev) => {
          const next: Record<string, WorkspaceEntry[]> = {};
          const prefix = `${entry.path}/`;
          for (const [k, v] of Object.entries(prev)) {
            if (k === entry.path || k.startsWith(prefix)) continue;
            next[k] = v;
          }
          return next;
        });
      }
      setDeleteDialog(null);
      props.onDeletedEntry?.(entry.path, entry.kind);
    } catch (err) {
      if (isAuthStatusError(err)) {
        props.onAuthRequired();
        return;
      }
      setDeleteError(
        err instanceof Error ? err.message : "删除失败，请稍后重试",
      );
    } finally {
      setMutating(false);
    }
  };

  const visibleEntries = (entries: readonly WorkspaceEntry[]) =>
    entries.filter((entry) => !entry.name.startsWith("."));

  const renderTree = (entries: readonly WorkspaceEntry[], depth: number) => (
    <For
      each={visibleEntries(entries)}
      keyed={(entry) => `${entry.kind}:${entry.path}`}
    >
      {(entryAccessor) => {
        const initialEntry = entryAccessor();
        const entryPath = initialEntry.path;
        if (initialEntry.kind === "folder") {
          const isExpanded = () => Boolean(expandedDirs()[entryPath]);
          const isLoading = () => Boolean(loadingDirs()[entryPath]);
          const children = () => dirChildren()[entryPath] ?? [];
          const git = () => props.getGitStatus?.(entryPath);
          const hasDirtyDot = () => {
            const st = git();
            return st === "added" || st === "modified" || st === "conflict";
          };
          const gitLabel = () => getGitStatusLabel(git(), "folder");
          return (
            <div class="mobile-tree-group">
              <div class="mobile-tree-row-wrap">
                <button
                  type="button"
                  class={{
                    "mobile-tree-row": true,
                    "is-folder": true,
                    "has-more": canWrite(),
                    "git-added": git() === "added",
                    "git-modified": git() === "modified",
                    "git-conflict": git() === "conflict",
                    "git-ignored": git() === "ignored",
                  }}
                  style={{ "padding-left": `${14 + depth * 16}px` }}
                  data-tree-path={entryPath}
                  data-git-status={git()}
                  aria-expanded={isExpanded() ? "true" : "false"}
                  onClick={() => toggleFolder(entryPath)}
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
                  <span class="mobile-tree-label">{entryAccessor().name}</span>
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
                <Show when={canWrite()}>
                  <button
                    type="button"
                    class="mobile-tree-more-btn"
                    aria-label={`更多操作：${entryAccessor().name}`}
                    data-tree-more={entryPath}
                    onClick={(e) => {
                      e.stopPropagation();
                      setActionEntry(entryAccessor());
                    }}
                  >
                    <MoreHorizontalIcon />
                  </button>
                </Show>
              </div>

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

        const isActive = () => props.currentFilePath === entryPath;
        const git = () => props.getGitStatus?.(entryPath);
        const badge = () => getGitStatusBadge(git());
        const gitLabel = () => getGitStatusLabel(git(), "file");
        return (
          <div
            class={{
              "mobile-tree-row-wrap": true,
              "is-active": isActive(),
            }}
          >
            <button
              type="button"
              class={{
                "mobile-tree-row": true,
                "is-active": isActive(),
                "has-more": canWrite(),
                "git-added": git() === "added",
                "git-modified": git() === "modified",
                "git-conflict": git() === "conflict",
                "git-ignored": git() === "ignored",
              }}
              style={{ "padding-left": `${30 + depth * 16}px` }}
              data-tree-path={entryPath}
              data-git-status={git()}
              onClick={() => {
                props.onSelectFile(entryPath);
                props.onClose();
              }}
            >
              <span class="mobile-tree-icon" aria-hidden="true">
                {renderFileTypeIcon(entryAccessor().name)}
              </span>
              <span class="mobile-tree-label">{entryAccessor().name}</span>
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
            <Show when={canWrite()}>
              <button
                type="button"
                class="mobile-tree-more-btn"
                aria-label={`更多操作：${entryAccessor().name}`}
                data-tree-more={entryPath}
                onClick={(e) => {
                  e.stopPropagation();
                  setActionEntry(entryAccessor());
                }}
              >
                <MoreHorizontalIcon />
              </button>
            </Show>
          </div>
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
            <div class="mobile-drawer-header-actions">
              <Show when={canWrite()}>
                <button
                  type="button"
                  class="mobile-icon-btn"
                  aria-label="新建笔记或文件夹"
                  title="新建笔记或文件夹"
                  data-drawer-create-btn="true"
                  onClick={() => openCreateDialog(null, "file")}
                >
                  <PlusIcon />
                </button>
              </Show>
              <button
                type="button"
                class="mobile-icon-btn"
                aria-label="关闭目录"
                onClick={props.onClose}
              >
                <CloseIcon size={15} />
              </button>
            </div>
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

          <div
            ref={(el) => {
              scrollEl = el;
            }}
            class="mobile-drawer-scroll"
          >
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
              <div class="mobile-drawer-section-header">
                <span class="mobile-drawer-section-label">文件目录</span>
              </div>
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

        <Show when={canWrite() && actionEntry()}>
          {(entry) => (
            <div
              class="mobile-action-sheet-overlay"
              role="dialog"
              aria-modal="true"
              aria-label={`操作 ${entry().name}`}
              data-drawer-action-sheet="true"
            >
              <div
                class="mobile-backdrop"
                onClick={() => setActionEntry(null)}
              />
              <div class="mobile-action-sheet">
                <div class="mobile-action-sheet-header">
                  <span class="mobile-action-sheet-title">{entry().name}</span>
                  <span class="mobile-action-sheet-path">{entry().path}</span>
                </div>
                <Show when={entry().kind === "folder"}>
                  <button
                    type="button"
                    class="mobile-action-sheet-item"
                    data-action-create-note="true"
                    onClick={() => openCreateDialog(entry().path, "file")}
                  >
                    在此新建笔记
                  </button>
                  <button
                    type="button"
                    class="mobile-action-sheet-item"
                    data-action-create-folder="true"
                    onClick={() => openCreateDialog(entry().path, "folder")}
                  >
                    在此新建文件夹
                  </button>
                </Show>
                <button
                  type="button"
                  class="mobile-action-sheet-item"
                  data-action-rename="true"
                  onClick={() => openRenameDialog(entry())}
                >
                  重命名
                </button>
                <button
                  type="button"
                  class="mobile-action-sheet-item is-danger"
                  data-action-delete="true"
                  onClick={() => openDeleteDialog(entry())}
                >
                  删除
                </button>
                <button
                  type="button"
                  class="mobile-action-sheet-cancel"
                  onClick={() => setActionEntry(null)}
                >
                  取消
                </button>
              </div>
            </div>
          )}
        </Show>

        <Show when={canWrite() && createDialog()}>
          {(dlg) => (
            <div
              class="mobile-dialog-overlay"
              role="dialog"
              aria-modal="true"
              aria-label={dlg().kind === "file" ? "新建笔记" : "新建文件夹"}
              data-drawer-create-dialog="true"
            >
              <div
                class="mobile-backdrop"
                onClick={() => !mutating() && setCreateDialog(null)}
              />
              <form
                class="mobile-dialog-card"
                onSubmit={(e) => {
                  e.preventDefault();
                  void submitCreate();
                }}
              >
                <div class="mobile-segmented is-two">
                  <button
                    type="button"
                    class={{
                      "mobile-seg-btn": true,
                      "is-active": dlg().kind === "file",
                    }}
                    data-create-kind="file"
                    onClick={() => {
                      setCreateError(null);
                      setCreateDialog((prev) =>
                        prev ? { ...prev, kind: "file" } : null,
                      );
                    }}
                  >
                    新建笔记
                  </button>
                  <button
                    type="button"
                    class={{
                      "mobile-seg-btn": true,
                      "is-active": dlg().kind === "folder",
                    }}
                    data-create-kind="folder"
                    onClick={() => {
                      setCreateError(null);
                      setCreateDialog((prev) =>
                        prev ? { ...prev, kind: "folder" } : null,
                      );
                    }}
                  >
                    新建文件夹
                  </button>
                </div>

                <p class="mobile-dialog-path">
                  位置：{dlg().parentDir || "Vault 根目录"}
                </p>

                <input
                  ref={(el) => {
                    createInputEl = el;
                  }}
                  type="text"
                  class="mobile-dialog-input"
                  data-create-input="true"
                  placeholder={
                    dlg().kind === "file"
                      ? "例如：今日记录（默认 .md）"
                      : "例如：notes"
                  }
                  value={createInput()}
                  onInput={(e) => {
                    setCreateInput(e.currentTarget.value);
                    setCreateError(null);
                  }}
                />

                <Show when={createError()}>
                  {(err) => <p class="mobile-dialog-error">{err()}</p>}
                </Show>

                <div class="mobile-dialog-actions">
                  <button
                    type="button"
                    class="mobile-dialog-btn"
                    disabled={mutating()}
                    onClick={() => setCreateDialog(null)}
                  >
                    取消
                  </button>
                  <button
                    type="submit"
                    class="mobile-dialog-btn is-primary"
                    disabled={mutating() || !createInput().trim()}
                    data-create-submit="true"
                  >
                    {mutating()
                      ? "创建中…"
                      : dlg().kind === "file"
                        ? "创建并编辑"
                        : "创建"}
                  </button>
                </div>
              </form>
            </div>
          )}
        </Show>

        <Show when={canWrite() && renameDialog()}>
          {(entry) => (
            <div
              class="mobile-dialog-overlay"
              role="dialog"
              aria-modal="true"
              aria-label="重命名"
              data-drawer-rename-dialog="true"
            >
              <div
                class="mobile-backdrop"
                onClick={() => !mutating() && setRenameDialog(null)}
              />
              <form
                class="mobile-dialog-card"
                onSubmit={(e) => {
                  e.preventDefault();
                  void submitRename();
                }}
              >
                <h2 class="mobile-dialog-title">重命名</h2>
                <p class="mobile-dialog-path">{entry().path}</p>
                <input
                  ref={(el) => {
                    renameInputEl = el;
                  }}
                  type="text"
                  class="mobile-dialog-input"
                  data-rename-input="true"
                  value={renameInput()}
                  onInput={(e) => {
                    setRenameInput(e.currentTarget.value);
                    setRenameError(null);
                  }}
                />
                <Show when={renameError()}>
                  {(err) => <p class="mobile-dialog-error">{err()}</p>}
                </Show>
                <div class="mobile-dialog-actions">
                  <button
                    type="button"
                    class="mobile-dialog-btn"
                    disabled={mutating()}
                    onClick={() => setRenameDialog(null)}
                  >
                    取消
                  </button>
                  <button
                    type="submit"
                    class="mobile-dialog-btn is-primary"
                    disabled={mutating() || !renameInput().trim()}
                    data-rename-submit="true"
                  >
                    {mutating() ? "保存中…" : "确认重命名"}
                  </button>
                </div>
              </form>
            </div>
          )}
        </Show>

        <Show when={canWrite() && deleteDialog()}>
          {(entry) => (
            <div
              class="mobile-dialog-overlay"
              role="dialog"
              aria-modal="true"
              aria-label="确认删除"
              data-drawer-delete-dialog="true"
            >
              <div
                class="mobile-backdrop"
                onClick={() => !mutating() && setDeleteDialog(null)}
              />
              <div class="mobile-dialog-card">
                <h2 class="mobile-dialog-title">
                  删除{entry().kind === "folder" ? "文件夹" : "文件"}
                </h2>
                <p class="mobile-dialog-desc">
                  确认删除「{entry().name}」？
                  {entry().kind === "folder"
                    ? "文件夹内所有内容将一并删除，此操作不可撤销。"
                    : "删除后将无法恢复。"}
                </p>
                <p class="mobile-dialog-path">{entry().path}</p>
                <Show when={deleteError()}>
                  {(err) => <p class="mobile-dialog-error">{err()}</p>}
                </Show>
                <div class="mobile-dialog-actions">
                  <button
                    type="button"
                    class="mobile-dialog-btn"
                    disabled={mutating()}
                    onClick={() => setDeleteDialog(null)}
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    class="mobile-dialog-btn is-danger"
                    disabled={mutating()}
                    data-delete-confirm="true"
                    onClick={() => void submitDelete()}
                  >
                    {mutating() ? "删除中…" : "确认删除"}
                  </button>
                </div>
              </div>
            </div>
          )}
        </Show>
      </div>
    </Show>
  );
}
