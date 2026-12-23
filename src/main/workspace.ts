import { pastedImageExtension } from "@shared/pastedImage";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createReadStream, watch, type FSWatcher } from "node:fs";
import {
  access,
  mkdir,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, extname, join, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { app, BrowserWindow, dialog, ipcMain, protocol, shell } from "electron";
import {
  DEFAULT_SHORTCUTS,
  DEFAULT_WORKSPACE_SETTINGS,
  EMPTY_WORKSPACE_SESSION_STATE,
  IPC_CHANNELS,
  type AutoSaveMode,
  type ExternalMemoryFileInput,
  type FileStatInfo,
  type GitFileStatus,
  type GitStatusSnapshot,
  type ImportExternalOptions,
  type ImportExternalResult,
  type PersistedDockLayout,
  type PersistedDockSlot,
  type PersistedEditorLayout,
  type PersistedEditorLayoutNode,
  type PersistedSplitDirection,
  type PersistedTabState,
  type PickVaultIconResult,
  type ScopeViewMode,
  type ShortcutActionId,
  type ShortcutMap,
  type ThemePreference,
  type VaultAppearance,
  type VaultRailItem,
  type VaultRailSnapshot,
  type VaultScope,
  type WorkspaceChangeEvent,
  type WorkspaceEntry,
  type WorkspaceInitResult,
  type WorkspaceSessionState,
  type WorkspaceSettings,
  type WorkspaceSnapshot,
} from "@shared/ipc";
import { sanitizeLspServerOverrides, type LspFileEvent } from "@shared/lsp";
import {
  normalizeVaultRailItems,
  sanitizeVaultAppearance,
} from "@shared/vaultRail";
import {
  importExternalMemoryFilesIntoRoot,
  importExternalPathsIntoRoot,
  type ExternalImportExecutionResult,
} from "./externalImport";
import { MAX_DIR_WATCHERS, TEMP_PREFIX, WorkspaceWatcher } from "./fileWatch";
import type { LspManager } from "./lsp";
import {
  buildBufferResponse,
  collectNotistWatchDirs,
  decodeNotistPackageAsset,
  isNotistPackageAssetPath,
  MAX_NOTIST_WATCH_DIRS,
  normalizeNotistPackageAssetPath,
  stripNotistRevisionPrefix,
} from "./notistAssets";
import { readVaultIconFileAsDataUrl } from "./vaultIcons";
import {
  DEFAULT_MAX_RECENT,
  formatDisplayPath,
  hydrateRecentWorkspaces,
  loadPersistedWorkspaceStateFromFile,
  savePersistedWorkspaceStateToFile,
  type PersistedRecentWorkspace,
  type PersistedWorkspaceState,
} from "./vaultState";

const execFileAsync = promisify(execFile);

const MAX_RECENT = DEFAULT_MAX_RECENT;
const MAX_PERSISTED_SESSIONS = 50;
const WORKSPACE_CONFIG_DIR = ".celestite";
const WORKSPACE_SETTINGS_FILE = "settings.json";

/**
 * Git metadata files whose changes reflect index/HEAD/ref mutations
 * (e.g. git add, commit, reset, checkout, stash, merge, rebase, pull).
 * Deliberately excludes `.git/objects` and `*.lock` files (like Zed).
 */
const GIT_METADATA_FILES = new Set([
  "HEAD",
  "index",
  "packed-refs",
  "MERGE_HEAD",
  "REBASE_HEAD",
  "CHERRY_PICK_HEAD",
  "REVERT_HEAD",
  "FETCH_HEAD",
  "ORIG_HEAD",
  "shallow",
]);

function sanitizeShortcuts(raw: unknown): ShortcutMap {
  const result: ShortcutMap = { ...DEFAULT_SHORTCUTS };
  if (!raw || typeof raw !== "object") {
    return result;
  }
  const obj = raw as Record<string, unknown>;
  for (const key of Object.keys(DEFAULT_SHORTCUTS) as ShortcutActionId[]) {
    if (typeof obj[key] === "string") {
      result[key] = obj[key].trim();
    }
  }
  return result;
}

function normalizeScopePath(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\/+|\/+$/g, "");
  if (!trimmed || trimmed.includes("\0")) return null;
  const parts = trimmed.split("/");
  if (parts.some((seg) => !seg || seg === "." || seg === "..")) return null;
  return parts.join("/");
}

function sanitizeScopes(raw: unknown): VaultScope[] {
  if (!Array.isArray(raw)) return [];
  const result: VaultScope[] = [];
  const seenPaths = new Set<string>();
  const seenIds = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const path = normalizeScopePath(rec.path);
    if (!path || seenPaths.has(path)) continue;
    seenPaths.add(path);

    const rawId = typeof rec.id === "string" ? rec.id.trim() : "";
    const baseId = rawId && rawId !== "root" ? rawId : `scope:${path}`;
    let id = baseId;
    let suffix = 2;
    while (seenIds.has(id)) {
      id = `${baseId}-${suffix++}`;
    }
    seenIds.add(id);

    const fallbackName = path.split("/").pop() || path;
    const name =
      typeof rec.name === "string" && rec.name.trim()
        ? rec.name.trim()
        : fallbackName;

    result.push({ id, name, path });
  }
  return result;
}

function sanitizeSettings(raw: unknown): WorkspaceSettings {
  if (!raw || typeof raw !== "object") {
    return {
      ...DEFAULT_WORKSPACE_SETTINGS,
      shortcuts: { ...DEFAULT_SHORTCUTS },
      scopes: [],
      notistComponentsDir: "",
      lspUseDirenv: DEFAULT_WORKSPACE_SETTINGS.lspUseDirenv,
      lspServers: {},
    };
  }
  const obj = raw as Record<string, unknown>;
  const theme: ThemePreference =
    obj.theme === "light" || obj.theme === "dark" || obj.theme === "system"
      ? obj.theme
      : DEFAULT_WORKSPACE_SETTINGS.theme;
  const autoSave: AutoSaveMode =
    obj.autoSave === "off" ||
    obj.autoSave === "afterDelay" ||
    obj.autoSave === "onBlur"
      ? obj.autoSave
      : DEFAULT_WORKSPACE_SETTINGS.autoSave;
  const editorFontSize =
    typeof obj.editorFontSize === "number" &&
    obj.editorFontSize >= 12 &&
    obj.editorFontSize <= 22
      ? Math.round(obj.editorFontSize)
      : DEFAULT_WORKSPACE_SETTINGS.editorFontSize;
  const markdownMaxWidth =
    typeof obj.markdownMaxWidth === "number" &&
    obj.markdownMaxWidth >= 560 &&
    obj.markdownMaxWidth <= 1100
      ? Math.round(obj.markdownMaxWidth)
      : DEFAULT_WORKSPACE_SETTINGS.markdownMaxWidth;
  const tabSize =
    obj.tabSize === 2 || obj.tabSize === 4
      ? obj.tabSize
      : DEFAULT_WORKSPACE_SETTINGS.tabSize;
  const autoSaveDelayMs =
    typeof obj.autoSaveDelayMs === "number" &&
    obj.autoSaveDelayMs >= 300 &&
    obj.autoSaveDelayMs <= 10000
      ? Math.round(obj.autoSaveDelayMs)
      : DEFAULT_WORKSPACE_SETTINGS.autoSaveDelayMs;

  return {
    theme,
    semanticHighlighting:
      obj.semanticHighlighting === "off" || obj.semanticHighlighting === "full"
        ? obj.semanticHighlighting
        : DEFAULT_WORKSPACE_SETTINGS.semanticHighlighting,
    editorFontSize,
    markdownMaxWidth,
    tabSize,
    wordWrap:
      typeof obj.wordWrap === "boolean"
        ? obj.wordWrap
        : DEFAULT_WORKSPACE_SETTINGS.wordWrap,
    autoSave,
    autoSaveDelayMs,
    showHiddenFiles:
      typeof obj.showHiddenFiles === "boolean"
        ? obj.showHiddenFiles
        : DEFAULT_WORKSPACE_SETTINGS.showHiddenFiles,
    showGitStatus:
      typeof obj.showGitStatus === "boolean"
        ? obj.showGitStatus
        : DEFAULT_WORKSPACE_SETTINGS.showGitStatus,
    shortcuts: sanitizeShortcuts(obj.shortcuts),
    scopes: sanitizeScopes(obj.scopes),
    pastedImagesDir:
      obj.pastedImagesDir === ""
        ? ""
        : (normalizeScopePath(obj.pastedImagesDir) ??
          DEFAULT_WORKSPACE_SETTINGS.pastedImagesDir),
    notistComponentsDir: normalizeScopePath(obj.notistComponentsDir) ?? "",
    lspUseDirenv:
      typeof obj.lspUseDirenv === "boolean"
        ? obj.lspUseDirenv
        : DEFAULT_WORKSPACE_SETTINGS.lspUseDirenv,
    lspServers: sanitizeLspServerOverrides(obj.lspServers),
  };
}

async function loadWorkspaceSettings(
  rootRealPath: string,
): Promise<WorkspaceSettings> {
  const settingsPath = join(
    rootRealPath,
    WORKSPACE_CONFIG_DIR,
    WORKSPACE_SETTINGS_FILE,
  );
  try {
    const raw = await readFile(settingsPath, "utf8");
    return sanitizeSettings(JSON.parse(raw));
  } catch {
    return {
      ...DEFAULT_WORKSPACE_SETTINGS,
      shortcuts: { ...DEFAULT_SHORTCUTS },
      scopes: [],
      notistComponentsDir: "",
      lspUseDirenv: DEFAULT_WORKSPACE_SETTINGS.lspUseDirenv,
      lspServers: {},
    };
  }
}

const EMPTY_GIT_STATUS: GitStatusSnapshot = {
  isRepo: false,
  statuses: {},
  ignoredDirs: [],
  untrackedDirs: [],
};

const GIT_STATUS_WEIGHT: Record<GitFileStatus, number> = {
  ignored: 0,
  added: 1,
  modified: 2,
  conflict: 3,
};

interface StoredWorkspaceSessionEntry {
  updatedAt: number;
  state: WorkspaceSessionState;
}

interface PersistedWorkspaceSessions {
  workspaces: Record<string, StoredWorkspaceSessionEntry>;
}

function getStateFilePath(): string {
  return join(app.getPath("userData"), "recent-workspaces.json");
}

function getSessionStateFilePath(): string {
  return join(app.getPath("userData"), "workspace-state.json");
}

function sanitizeDockSlot(raw: unknown): PersistedDockSlot | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  if (!Array.isArray(obj.viewIds)) return null;
  const viewIds = obj.viewIds.filter(
    (id): id is string => typeof id === "string" && id.length > 0,
  );
  const activeViewId =
    typeof obj.activeViewId === "string" ? obj.activeViewId : null;
  const open = typeof obj.open === "boolean" ? obj.open : viewIds.length > 0;
  const width =
    typeof obj.width === "number" && Number.isFinite(obj.width)
      ? Math.round(obj.width)
      : 244;
  return { viewIds, activeViewId, open, width };
}

function sanitizeDockLayout(raw: unknown): PersistedDockLayout | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const obj = raw as Record<string, unknown>;
  const left = sanitizeDockSlot(obj.left);
  const right = sanitizeDockSlot(obj.right);
  if (!left || !right) return undefined;
  return { left, right };
}

const MAX_EDITOR_LAYOUT_DEPTH = 8;

function sanitizeEditorLayoutNode(
  raw: unknown,
  depth: number,
  seenPaneIds: Set<string>,
): PersistedEditorLayoutNode | null {
  if (!raw || typeof raw !== "object" || depth > MAX_EDITOR_LAYOUT_DEPTH) {
    return null;
  }
  const obj = raw as Record<string, unknown>;

  if (obj.type === "pane") {
    const rawId = typeof obj.id === "string" ? obj.id.trim() : "";
    let id = rawId || `pane-${seenPaneIds.size + 1}`;
    let suffix = 2;
    while (seenPaneIds.has(id)) {
      id = `${rawId || "pane"}-${suffix++}`;
    }
    seenPaneIds.add(id);

    const tabs: PersistedTabState[] = [];
    const seenKeys = new Set<string>();
    if (Array.isArray(obj.tabs)) {
      for (const item of obj.tabs) {
        if (!item || typeof item !== "object") continue;
        const rec = item as Record<string, unknown>;
        if (typeof rec.path !== "string" || !rec.path.trim()) continue;
        const editorId = typeof rec.editorId === "string" ? rec.editorId : "";
        const key = `${rec.path}\0${editorId}`;
        if (seenKeys.has(key)) continue;
        seenKeys.add(key);
        tabs.push({
          path: rec.path,
          editorId,
          preview: Boolean(rec.preview),
        });
      }
    }

    const activeTabPath =
      typeof obj.activeTabPath === "string" && obj.activeTabPath.trim()
        ? obj.activeTabPath
        : null;
    const activeTabEditorId =
      typeof obj.activeTabEditorId === "string" && obj.activeTabEditorId.trim()
        ? obj.activeTabEditorId
        : undefined;

    return activeTabEditorId
      ? { type: "pane", id, tabs, activeTabPath, activeTabEditorId }
      : { type: "pane", id, tabs, activeTabPath };
  }

  if (obj.type === "split") {
    const direction: PersistedSplitDirection | null =
      obj.direction === "horizontal" || obj.direction === "vertical"
        ? obj.direction
        : null;
    if (!direction || !Array.isArray(obj.children)) return null;

    const rawSizes = Array.isArray(obj.sizes) ? obj.sizes : [];
    const children: PersistedEditorLayoutNode[] = [];
    const weights: number[] = [];

    for (let i = 0; i < obj.children.length; i++) {
      const child = sanitizeEditorLayoutNode(
        obj.children[i],
        depth + 1,
        seenPaneIds,
      );
      if (!child) continue;
      const w = rawSizes[i];
      children.push(child);
      weights.push(
        typeof w === "number" && Number.isFinite(w) && w > 0 ? w : 1,
      );
    }

    if (children.length === 0) return null;
    if (children.length === 1) return children[0];

    const sum = weights.reduce((acc, v) => acc + v, 0);
    const sizes =
      sum > 0
        ? weights.map((w) => w / sum)
        : children.map(() => 1 / children.length);

    return { type: "split", direction, sizes, children };
  }

  return null;
}

function sanitizeEditorLayout(raw: unknown): PersistedEditorLayout | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const obj = raw as Record<string, unknown>;
  const seenPaneIds = new Set<string>();
  const root = sanitizeEditorLayoutNode(obj.root, 0, seenPaneIds);
  if (!root) return undefined;
  const activePaneId =
    typeof obj.activePaneId === "string" && seenPaneIds.has(obj.activePaneId)
      ? obj.activePaneId
      : null;
  return { root, activePaneId };
}

function sanitizeSessionState(raw: unknown): WorkspaceSessionState {
  if (!raw || typeof raw !== "object") {
    return {
      ...EMPTY_WORKSPACE_SESSION_STATE,
      expandedFolders: [],
      tabs: [],
    };
  }
  const obj = raw as Record<string, unknown>;

  const expandedFolders: string[] = [];
  const seenFolders = new Set<string>();
  if (Array.isArray(obj.expandedFolders)) {
    for (const item of obj.expandedFolders) {
      if (typeof item === "string" && item.trim() && !seenFolders.has(item)) {
        seenFolders.add(item);
        expandedFolders.push(item);
      }
    }
  }

  const tabs: PersistedTabState[] = [];
  const seenTabPaths = new Set<string>();
  if (Array.isArray(obj.tabs)) {
    for (const item of obj.tabs) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      if (
        typeof rec.path !== "string" ||
        !rec.path.trim() ||
        seenTabPaths.has(rec.path)
      ) {
        continue;
      }
      seenTabPaths.add(rec.path);
      tabs.push({
        path: rec.path,
        editorId: typeof rec.editorId === "string" ? rec.editorId : "",
        preview: Boolean(rec.preview),
      });
    }
  }

  const activeTabPath =
    typeof obj.activeTabPath === "string" && obj.activeTabPath.trim()
      ? obj.activeTabPath
      : null;

  const activeScopePath = normalizeScopePath(obj.activeScopePath) ?? "";
  const scopeViewMode: ScopeViewMode =
    obj.scopeViewMode === "tree" ? "tree" : "pills";
  const scopeTreeCollapsed = Boolean(obj.scopeTreeCollapsed);

  const layout = sanitizeDockLayout(obj.layout);
  const editorLayout = sanitizeEditorLayout(obj.editorLayout);
  const rawTerminal =
    obj.terminal && typeof obj.terminal === "object"
      ? (obj.terminal as Record<string, unknown>)
      : null;
  const terminal = rawTerminal
    ? {
        open: Boolean(rawTerminal.open),
        height:
          typeof rawTerminal.height === "number" &&
          Number.isFinite(rawTerminal.height)
            ? Math.max(140, Math.min(900, Math.round(rawTerminal.height)))
            : 260,
        maximized: Boolean(rawTerminal.maximized),
      }
    : undefined;

  const result: WorkspaceSessionState = {
    expandedFolders,
    tabs,
    activeTabPath,
    activeScopePath,
    scopeViewMode,
    scopeTreeCollapsed,
  };
  if (layout) result.layout = layout;
  if (editorLayout) result.editorLayout = editorLayout;
  if (terminal) result.terminal = terminal;
  return result;
}

async function loadAllWorkspaceSessions(): Promise<PersistedWorkspaceSessions> {
  try {
    const raw = await readFile(getSessionStateFilePath(), "utf8");
    const parsed = JSON.parse(raw) as Partial<PersistedWorkspaceSessions>;
    if (!parsed.workspaces || typeof parsed.workspaces !== "object") {
      return { workspaces: {} };
    }
    const workspaces: Record<string, StoredWorkspaceSessionEntry> = {};
    for (const [key, entry] of Object.entries(parsed.workspaces)) {
      if (!entry || typeof entry !== "object") continue;
      const rec = entry as Partial<StoredWorkspaceSessionEntry>;
      workspaces[key] = {
        updatedAt: typeof rec.updatedAt === "number" ? rec.updatedAt : 0,
        state: sanitizeSessionState(rec.state),
      };
    }
    return { workspaces };
  } catch {
    return { workspaces: {} };
  }
}

async function saveAllWorkspaceSessions(
  sessions: PersistedWorkspaceSessions,
): Promise<void> {
  const filePath = getSessionStateFilePath();
  const dir = dirname(filePath);
  const tmp = join(dir, `${TEMP_PREFIX}${randomUUID()}`);
  await mkdir(dir, { recursive: true });
  try {
    await writeFile(tmp, `${JSON.stringify(sessions, null, 2)}\n`, "utf8");
    await rename(tmp, filePath);
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw err;
  }
}

async function loadWorkspaceSessionState(
  rootRealPath: string,
): Promise<WorkspaceSessionState> {
  const all = await loadAllWorkspaceSessions();
  const entry = all.workspaces[rootRealPath];
  return entry
    ? sanitizeSessionState(entry.state)
    : { ...EMPTY_WORKSPACE_SESSION_STATE, expandedFolders: [], tabs: [] };
}

async function isDirectory(dirPath: string): Promise<boolean> {
  try {
    const info = await stat(dirPath);
    return info.isDirectory();
  } catch {
    return false;
  }
}

async function exists(targetPath: string): Promise<boolean> {
  try {
    await access(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function loadPersistedState(): Promise<PersistedWorkspaceState> {
  return loadPersistedWorkspaceStateFromFile(getStateFilePath(), MAX_RECENT);
}

async function savePersistedState(
  state: PersistedWorkspaceState,
): Promise<void> {
  return savePersistedWorkspaceStateToFile(getStateFilePath(), state);
}

function parseRelSegments(relPath: string): string[] {
  const normalized = relPath.trim();
  if (!normalized || normalized.includes("\0") || normalized.includes("\\")) {
    throw new Error(`Invalid relative path: ${relPath}`);
  }
  const segments = normalized.split("/");
  for (const seg of segments) {
    if (!seg || seg === "." || seg === "..") {
      throw new Error(`Unsafe relative path segment in: ${relPath}`);
    }
  }
  return segments;
}

async function resolveInsideRoot(
  rootRealPath: string,
  relPath: string,
  allowRoot = false,
): Promise<string> {
  if (allowRoot && relPath.trim() === "") {
    return rootRealPath;
  }

  const segments = parseRelSegments(relPath);
  const candidate = resolve(rootRealPath, ...segments);
  if (candidate !== rootRealPath && !candidate.startsWith(rootRealPath + sep)) {
    throw new Error("Path escapes workspace root");
  }

  let checkPath = candidate;
  while (checkPath !== rootRealPath) {
    if (await exists(checkPath)) {
      const real = await realpath(checkPath);
      if (real !== rootRealPath && !real.startsWith(rootRealPath + sep)) {
        throw new Error("Symlink escapes workspace root");
      }
      break;
    }
    const parent = dirname(checkPath);
    if (parent === checkPath) break;
    checkPath = parent;
  }

  return candidate;
}

/**
 * Reads a single directory level (lazy explorer loading — matches Zed / `ls -a`).
 * Resolves symlinks so symlinked files and directories appear accurately.
 */
async function listDirectoryEntries(
  rootRealPath: string,
  relFolder: string,
): Promise<WorkspaceEntry[]> {
  const absDir = await resolveInsideRoot(rootRealPath, relFolder, true);
  let dirents;
  try {
    dirents = await readdir(absDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const entries: WorkspaceEntry[] = [];
  for (const dirent of dirents) {
    const name = dirent.name;
    if (name.startsWith(TEMP_PREFIX)) continue;

    const relPath = relFolder ? `${relFolder}/${name}` : name;
    let kind: "file" | "folder" | null = null;

    if (dirent.isDirectory()) {
      kind = "folder";
    } else if (dirent.isFile()) {
      kind = "file";
    } else if (dirent.isSymbolicLink()) {
      try {
        const targetStat = await stat(join(absDir, name));
        if (targetStat.isDirectory()) kind = "folder";
        else if (targetStat.isFile()) kind = "file";
      } catch {
        kind = null;
      }
    }

    if (kind) {
      entries.push({
        kind,
        path: relPath,
        name,
        folder: relFolder,
      });
    }
  }

  return entries;
}

function classifyGitXY(xy: string): GitFileStatus | null {
  if (xy === "!!") return "ignored";
  if (xy === "??") return "added";

  const x = xy[0];
  const y = xy[1];
  const isConflict =
    x === "U" ||
    y === "U" ||
    (x === "A" && y === "A") ||
    (x === "D" && y === "D");
  if (isConflict || x === "D" || y === "D") {
    return "conflict";
  }
  if (x === "A" || y === "A") {
    return "added";
  }
  if (
    x === "M" ||
    y === "M" ||
    x === "R" ||
    y === "R" ||
    x === "C" ||
    y === "C" ||
    x === "T" ||
    y === "T"
  ) {
    return "modified";
  }
  return null;
}

function mergeStatus(
  current: GitFileStatus | undefined,
  incoming: GitFileStatus,
): GitFileStatus {
  if (!current) return incoming;
  return GIT_STATUS_WEIGHT[incoming] > GIT_STATUS_WEIGHT[current]
    ? incoming
    : current;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolveTimer) => setTimeout(resolveTimer, ms));
}

async function resolveGitDirs(
  rootRealPath: string,
): Promise<{ gitDir: string; commonDir: string } | null> {
  try {
    const res = await execFileAsync(
      "git",
      ["-C", rootRealPath, "rev-parse", "--git-dir", "--git-common-dir"],
      { maxBuffer: 1024 * 1024, timeout: 4000 },
    );
    const lines = res.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    if (lines.length === 0) return null;
    const gitDir = resolve(rootRealPath, lines[0]);
    const commonDir = resolve(rootRealPath, lines[1] ?? lines[0]);
    return { gitDir, commonDir };
  } catch {
    return null;
  }
}

async function computeGitStatus(
  rootRealPath: string,
): Promise<GitStatusSnapshot> {
  let prefix = "";
  try {
    const res = await execFileAsync(
      "git",
      ["-C", rootRealPath, "rev-parse", "--show-prefix"],
      { maxBuffer: 1024 * 1024, timeout: 4000 },
    );
    prefix = res.stdout.trim();
  } catch {
    return EMPTY_GIT_STATUS;
  }

  let raw = "";
  let succeeded = false;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await execFileAsync(
        "git",
        [
          "-C",
          rootRealPath,
          "status",
          "--porcelain=v1",
          "-z",
          "--ignored=matching",
        ],
        { maxBuffer: 16 * 1024 * 1024, timeout: 8000 },
      );
      raw = res.stdout;
      succeeded = true;
      break;
    } catch (err) {
      const stderr =
        err && typeof err === "object" && "stderr" in err
          ? String((err as { stderr?: unknown }).stderr ?? "")
          : "";
      const isLockError =
        stderr.includes("index.lock") || stderr.includes("Unable to create");
      if (isLockError && attempt < 2) {
        await delay(180);
        continue;
      }
      break;
    }
  }

  if (!succeeded) {
    return { ...EMPTY_GIT_STATUS, isRepo: true };
  }

  const statuses: Record<string, GitFileStatus> = {};
  const ignoredDirs: string[] = [];
  const untrackedDirs: string[] = [];

  // Always dim `.git` itself when present at the repo root
  if (prefix === "") {
    statuses[".git"] = "ignored";
    ignoredDirs.push(".git");
  }

  const tokens = raw.split("\0");
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token.length < 4) continue;

    const xy = token.slice(0, 2);
    const repoRelPath = token.slice(3);

    // Rename / copy entries in `-z` output are followed by an extra source path token
    if (xy[0] === "R" || xy[0] === "C") {
      i += 1;
    }

    const status = classifyGitXY(xy);
    if (!status) continue;

    let relPath = repoRelPath;
    if (prefix) {
      if (!relPath.startsWith(prefix)) continue;
      relPath = relPath.slice(prefix.length);
    }

    const isDirEntry = relPath.endsWith("/");
    const cleanPath = isDirEntry ? relPath.slice(0, -1) : relPath;
    if (!cleanPath) continue;

    statuses[cleanPath] = mergeStatus(statuses[cleanPath], status);

    if (isDirEntry) {
      if (status === "ignored") {
        ignoredDirs.push(cleanPath);
      } else if (status === "added") {
        untrackedDirs.push(cleanPath);
      }
    }

    // Propagate non-ignored changes upward to ancestor folders (like Zed / VS Code)
    if (status !== "ignored") {
      const parts = cleanPath.split("/");
      let acc = "";
      for (let j = 0; j < parts.length - 1; j++) {
        acc = acc ? `${acc}/${parts[j]}` : parts[j];
        statuses[acc] = mergeStatus(statuses[acc], status);
      }
    }
  }

  return {
    isRepo: true,
    statuses,
    ignoredDirs,
    untrackedDirs,
  };
}

function findCliWorkspaceDir(): string | null {
  const args = process.argv.slice(app.isPackaged ? 1 : 2);
  for (const arg of args) {
    if (!arg || arg.startsWith("-")) continue;
    return resolve(arg);
  }
  return null;
}

export class WorkspaceService {
  private readonly lspManager: LspManager | null;
  private readonly watcher: WorkspaceWatcher;
  private rootRealPath: string | null = null;
  private gitWatchers: FSWatcher[] = [];
  private watchEpoch = 0;
  private rendererWatchedDirs: string[] = [];
  private notistWatchedDirs: string[] = [];
  private notistWatchRoots: string[] = [];
  private notistComponentsDir = "";
  private gitNotifyTimer: ReturnType<typeof setTimeout> | null = null;
  private sessionWriteQueue: Promise<void> = Promise.resolve();
  private recentStateQueue: Promise<void> = Promise.resolve();
  private gitStatusInflight: {
    root: string;
    promise: Promise<GitStatusSnapshot>;
  } | null = null;

  constructor(
    lspManager?: LspManager,
    private onRootChange?: () => void,
  ) {
    this.lspManager = lspManager ?? null;
    this.watcher = new WorkspaceWatcher({
      onChanges: (event, resolvedAbsChanges) => {
        this.emitWorkspaceChanged(event, resolvedAbsChanges);
      },
      onGitRootDetected: () => {
        if (this.gitWatchers.length === 0 && this.rootRealPath) {
          void this.startGitWatchers(this.rootRealPath, this.watchEpoch);
          this.scheduleGitChanged();
        }
      },
    });
  }

  getRootPath(): string | null {
    return this.rootRealPath;
  }

  private runPersistedStateMutation<T>(
    mutator: (state: PersistedWorkspaceState) => Promise<{
      next: PersistedWorkspaceState;
      result: T;
    }>,
  ): Promise<T> {
    let result!: T;
    const task = this.recentStateQueue
      .catch(() => undefined)
      .then(async () => {
        const current = await loadPersistedState();
        const outcome = await mutator(current);
        await savePersistedState(outcome.next);
        result = outcome.result;
      });
    this.recentStateQueue = task.then(
      () => undefined,
      () => undefined,
    );
    return task.then(() => result);
  }

  private emitWorkspaceChanged(
    event: WorkspaceChangeEvent,
    resolvedAbsChanges: Array<{
      absPath: string;
      kind: "created" | "changed" | "deleted";
    }>,
  ): void {
    // Full workspace refresh already includes git status, so cancel any git-only timer.
    if (this.gitNotifyTimer) {
      clearTimeout(this.gitNotifyTimer);
      this.gitNotifyTimer = null;
    }
    if (this.lspManager && this.rootRealPath) {
      const lspEvents: LspFileEvent[] =
        resolvedAbsChanges.length > 0
          ? resolvedAbsChanges.map((item) => ({
              uri: pathToFileURL(item.absPath).href,
              type:
                item.kind === "deleted" ? 3 : item.kind === "created" ? 1 : 2,
            }))
          : [{ uri: pathToFileURL(this.rootRealPath).href, type: 2 }];
      this.lspManager.notifyWatchedFilesChanged(lspEvents);
    }
    for (const win of BrowserWindow.getAllWindows()) {
      win.webContents.send(IPC_CHANNELS.WORKSPACE_CHANGED, event);
    }
    if (this.shouldRefreshNotistWatchesForEvent(event)) {
      const root = this.rootRealPath;
      if (root) {
        void this.refreshNotistWatchedDirs(root, this.watchEpoch);
      }
    }
  }

  private shouldRefreshNotistWatchesForEvent(
    event: WorkspaceChangeEvent,
  ): boolean {
    if (event.hasUnknownChanges) return true;
    for (const change of event.changes) {
      if (this.isNotistWatchTriggerPath(change.path, change.kind)) {
        return true;
      }
    }
    return false;
  }

  private isNotistWatchTriggerPath(
    relPath: string,
    kind?: "created" | "changed" | "deleted",
  ): boolean {
    const clean = relPath.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
    if (!clean) return false;
    if (clean === "Notist.toml") return true;
    for (const root of this.notistWatchRoots) {
      if (clean === root) return true;
      if (clean.startsWith(`${root}/`)) {
        // Re-scan when a subdirectory inside a watched Notist root may have
        // been created/deleted (extensionless name or deletion)
        const base = basename(clean);
        if (kind === "deleted" || !base.includes(".")) {
          return true;
        }
      }
    }
    return false;
  }

  private async syncWatchedDirs(): Promise<void> {
    if (!this.rootRealPath) return;
    const notistDirs = this.notistWatchedDirs.slice(0, MAX_NOTIST_WATCH_DIRS);
    const rendererBudget = Math.max(
      0,
      MAX_DIR_WATCHERS - 1 - notistDirs.length,
    );
    const merged = [
      ...this.rendererWatchedDirs.slice(0, rendererBudget),
      ...notistDirs,
    ];
    await this.watcher.setWatchedDirs(merged);
  }

  private async refreshNotistWatchedDirs(
    rootPath: string,
    expectedEpoch: number,
  ): Promise<void> {
    const discovered = await collectNotistWatchDirs(rootPath, {
      componentsDir: this.notistComponentsDir,
      maxDirs: MAX_NOTIST_WATCH_DIRS,
    });
    if (this.watchEpoch !== expectedEpoch || this.rootRealPath !== rootPath) {
      return;
    }
    this.notistWatchedDirs = discovered.watchDirs;
    this.notistWatchRoots = discovered.watchRoots;
    await this.syncWatchedDirs();
  }

  private scheduleGitChanged(): void {
    if (this.gitNotifyTimer) clearTimeout(this.gitNotifyTimer);
    this.gitNotifyTimer = setTimeout(() => {
      this.gitNotifyTimer = null;
      for (const win of BrowserWindow.getAllWindows()) {
        win.webContents.send(IPC_CHANNELS.WORKSPACE_GIT_CHANGED);
      }
    }, 180);
  }

  private stopGitWatchers(): void {
    if (this.gitNotifyTimer) {
      clearTimeout(this.gitNotifyTimer);
      this.gitNotifyTimer = null;
    }
    for (const watcher of this.gitWatchers) {
      try {
        watcher.close();
      } catch {
        // Ignore close errors
      }
    }
    this.gitWatchers = [];
  }

  private stopWatcher(): void {
    this.watchEpoch += 1;
    this.rendererWatchedDirs = [];
    this.notistWatchedDirs = [];
    this.notistWatchRoots = [];
    this.notistComponentsDir = "";
    this.watcher.stop();
    this.stopGitWatchers();
  }

  private async startGitWatchers(
    rootPath: string,
    expectedEpoch: number,
  ): Promise<void> {
    this.stopGitWatchers();
    const dirs = await resolveGitDirs(rootPath);
    if (!dirs || this.watchEpoch !== expectedEpoch) return;

    const addGitWatcher = (
      targetDir: string,
      options: { recursive?: boolean },
      filter: (filename: string | null) => boolean,
    ) => {
      const create = (recursive: boolean): FSWatcher | null => {
        try {
          const watcher = watch(
            targetDir,
            recursive ? { recursive: true } : undefined,
            (_eventType, filename) => {
              const name = typeof filename === "string" ? filename : null;
              if (name && (name.endsWith(".lock") || name.includes(".lock"))) {
                return;
              }
              if (!filter(name)) return;
              this.scheduleGitChanged();
            },
          );
          watcher.on("error", () => {
            try {
              watcher.close();
            } catch {
              // Ignore close errors
            }
            this.gitWatchers = this.gitWatchers.filter((w) => w !== watcher);
          });
          return watcher;
        } catch {
          return null;
        }
      };

      const watcher =
        (options.recursive ? create(true) : null) ?? create(false);
      if (watcher) {
        this.gitWatchers.push(watcher);
      }
    };

    // 1. Watch `.git` root for HEAD / index / packed-refs / merge & rebase state
    addGitWatcher(dirs.gitDir, { recursive: false }, (name) => {
      if (!name) return true;
      return GIT_METADATA_FILES.has(name);
    });

    // 2. Watch `refs/heads` for commits / branch switches / pulls (never `.git/objects`)
    const refsDirs = new Set<string>([join(dirs.commonDir, "refs", "heads")]);
    if (dirs.gitDir !== dirs.commonDir) {
      refsDirs.add(join(dirs.gitDir, "refs", "heads"));
    }
    for (const refsDir of refsDirs) {
      if (await isDirectory(refsDir)) {
        if (this.watchEpoch !== expectedEpoch) return;
        addGitWatcher(refsDir, { recursive: true }, () => true);
      }
    }
  }

  private startWatcher(rootPath: string): void {
    this.stopWatcher();
    const epoch = this.watchEpoch;
    this.watcher.start(rootPath);
    void this.startGitWatchers(rootPath, epoch);
  }

  async setWatchedDirs(relDirs: readonly string[]): Promise<void> {
    if (!this.rootRealPath) return;
    this.rendererWatchedDirs = Array.from(relDirs);
    await this.syncWatchedDirs();
  }

  private requireRoot(): string {
    if (!this.rootRealPath) {
      throw new Error("No workspace folder is currently open");
    }
    return this.rootRealPath;
  }

  async openWorkspace(dirPath: string): Promise<WorkspaceSnapshot | null> {
    const abs = resolve(dirPath);
    if (!(await isDirectory(abs))) return null;

    const real = await realpath(abs);
    const changed = this.rootRealPath !== real;
    this.rootRealPath = real;
    if (changed) this.onRootChange?.();
    this.startWatcher(real);

    const {
      entry,
      recent: persistedRecent,
      railItems,
    } = await this.runPersistedStateMutation(async (state) => {
      const existingIdx = state.recent.findIndex((item) => item.path === real);
      const existing = existingIdx >= 0 ? state.recent[existingIdx] : null;
      const nextEntry: PersistedRecentWorkspace = {
        ...(existing ? sanitizeVaultAppearance(existing) : {}),
        path: real,
        name: basename(real) || real,
        displayPath: formatDisplayPath(real),
        lastOpenedAt: Date.now(),
      };
      const nextRecent =
        existingIdx >= 0
          ? state.recent.map((item, idx) =>
              idx === existingIdx ? nextEntry : item,
            )
          : [...state.recent, nextEntry].slice(-MAX_RECENT);
      const nextRailItems = normalizeVaultRailItems(
        state.railItems,
        nextRecent,
      );
      return {
        next: {
          lastOpened: real,
          recent: nextRecent,
          railItems: nextRailItems,
        },
        result: {
          entry: nextEntry,
          recent: nextRecent,
          railItems: nextRailItems,
        },
      };
    });

    const [entries, git, settings, sessionState, hydratedRecent] =
      await Promise.all([
        listDirectoryEntries(real, ""),
        computeGitStatus(real),
        loadWorkspaceSettings(real),
        this.sessionWriteQueue.then(() => loadWorkspaceSessionState(real)),
        hydrateRecentWorkspaces(persistedRecent),
      ]);

    this.notistComponentsDir = settings.notistComponentsDir;
    void this.refreshNotistWatchedDirs(real, this.watchEpoch);
    await this.lspManager?.setWorkspace(real, settings);

    return {
      rootPath: real,
      name: entry.name,
      displayPath: entry.displayPath,
      entries,
      git,
      settings,
      sessionState,
      recent: hydratedRecent,
      railItems,
    };
  }

  async getInitialWorkspace(): Promise<WorkspaceInitResult> {
    const cliDir = findCliWorkspaceDir();
    if (cliDir && (await isDirectory(cliDir))) {
      const snapshot = await this.openWorkspace(cliDir);
      if (snapshot) {
        return {
          workspace: snapshot,
          recent: snapshot.recent,
          railItems: snapshot.railItems,
        };
      }
    }

    await this.recentStateQueue.catch(() => undefined);
    const state = await loadPersistedState();
    if (state.lastOpened && (await isDirectory(state.lastOpened))) {
      const snapshot = await this.openWorkspace(state.lastOpened);
      if (snapshot) {
        return {
          workspace: snapshot,
          recent: snapshot.recent,
          railItems: snapshot.railItems,
        };
      }
    }

    const hydratedRecent = await hydrateRecentWorkspaces(state.recent);
    return {
      workspace: null,
      recent: hydratedRecent,
      railItems: state.railItems,
    };
  }

  async pickWorkspaceFolder(): Promise<WorkspaceSnapshot | null> {
    const win = BrowserWindow.getFocusedWindow() ?? undefined;
    const options: Electron.OpenDialogOptions = {
      properties: ["openDirectory", "createDirectory"],
      title: "Add vault",
    };
    const result = win
      ? await dialog.showOpenDialog(win, options)
      : await dialog.showOpenDialog(options);

    if (result.canceled || result.filePaths.length === 0) {
      return null;
    }
    return this.openWorkspace(result.filePaths[0]);
  }

  async closeWorkspace(): Promise<void> {
    this.stopWatcher();
    this.rootRealPath = null;
    this.onRootChange?.();
    await this.lspManager?.clearWorkspace();
    await this.runPersistedStateMutation(async (state) => ({
      next: {
        lastOpened: null,
        recent: state.recent,
        railItems: state.railItems,
      },
      result: undefined,
    }));
  }

  async removeRecentWorkspace(dirPath: string): Promise<VaultRailSnapshot> {
    const { recent, railItems } = await this.runPersistedStateMutation(
      async (state) => {
        const nextRecent = state.recent.filter((item) => item.path !== dirPath);
        const nextLastOpened =
          state.lastOpened === dirPath ? null : state.lastOpened;
        const nextRailItems = normalizeVaultRailItems(
          state.railItems,
          nextRecent,
        );
        return {
          next: {
            lastOpened: nextLastOpened,
            recent: nextRecent,
            railItems: nextRailItems,
          },
          result: { recent: nextRecent, railItems: nextRailItems },
        };
      },
    );
    if (dirPath !== this.rootRealPath) {
      await this.deleteWorkspaceSession(dirPath);
    }
    const hydratedRecent = await hydrateRecentWorkspaces(recent);
    return { recent: hydratedRecent, railItems };
  }

  async updateVaultAppearance(
    dirPath: string,
    appearance: VaultAppearance,
  ): Promise<VaultRailSnapshot> {
    const cleanAppearance = sanitizeVaultAppearance(appearance);
    const { recent, railItems } = await this.runPersistedStateMutation(
      async (state) => {
        const nextRecent = state.recent.map((item) => {
          if (item.path !== dirPath) return item;
          return {
            path: item.path,
            name: item.name,
            displayPath: item.displayPath,
            lastOpenedAt: item.lastOpenedAt,
            ...cleanAppearance,
          };
        });
        const nextRailItems = normalizeVaultRailItems(
          state.railItems,
          nextRecent,
        );
        return {
          next: {
            lastOpened: state.lastOpened,
            recent: nextRecent,
            railItems: nextRailItems,
          },
          result: { recent: nextRecent, railItems: nextRailItems },
        };
      },
    );
    const hydratedRecent = await hydrateRecentWorkspaces(recent);
    return { recent: hydratedRecent, railItems };
  }

  async saveVaultRailItems(
    railItems: VaultRailItem[],
  ): Promise<VaultRailSnapshot> {
    const { recent, railItems: normalized } =
      await this.runPersistedStateMutation(async (state) => {
        const nextRailItems = normalizeVaultRailItems(railItems, state.recent);
        return {
          next: {
            lastOpened: state.lastOpened,
            recent: state.recent,
            railItems: nextRailItems,
          },
          result: { recent: state.recent, railItems: nextRailItems },
        };
      });
    const hydratedRecent = await hydrateRecentWorkspaces(recent);
    return { recent: hydratedRecent, railItems: normalized };
  }

  async pickVaultIconImage(): Promise<PickVaultIconResult> {
    const win = BrowserWindow.getFocusedWindow() ?? undefined;
    const options: Electron.OpenDialogOptions = {
      properties: ["openFile"],
      title: "Choose vault icon",
      filters: [
        {
          name: "Icon images",
          extensions: ["svg", "png", "jpg", "jpeg", "webp", "ico"],
        },
      ],
    };
    const result = win
      ? await dialog.showOpenDialog(win, options)
      : await dialog.showOpenDialog(options);

    if (result.canceled || result.filePaths.length === 0) {
      return { kind: "canceled" };
    }

    const pickedPath = result.filePaths[0];
    const readResult = await readVaultIconFileAsDataUrl(pickedPath);
    if (!readResult.ok) {
      return { kind: "error", message: readResult.reason };
    }
    return {
      kind: "selected",
      path: pickedPath,
      dataUrl: readResult.dataUrl,
    };
  }

  saveWorkspaceState(
    rootPath: string,
    state: WorkspaceSessionState,
  ): Promise<void> {
    if (!rootPath) return Promise.resolve();
    const clean = sanitizeSessionState(state);
    this.sessionWriteQueue = this.sessionWriteQueue
      .catch(() => undefined)
      .then(async () => {
        const all = await loadAllWorkspaceSessions();
        all.workspaces[rootPath] = {
          updatedAt: Date.now(),
          state: clean,
        };
        const entries = Object.entries(all.workspaces);
        if (entries.length > MAX_PERSISTED_SESSIONS) {
          entries.sort((a, b) => b[1].updatedAt - a[1].updatedAt);
          all.workspaces = Object.fromEntries(
            entries.slice(0, MAX_PERSISTED_SESSIONS),
          );
        }
        await saveAllWorkspaceSessions(all);
      });
    return this.sessionWriteQueue;
  }

  flushSessionSaves(): Promise<void> {
    return this.sessionWriteQueue.catch(() => undefined);
  }

  private deleteWorkspaceSession(rootPath: string): Promise<void> {
    this.sessionWriteQueue = this.sessionWriteQueue
      .catch(() => undefined)
      .then(async () => {
        const all = await loadAllWorkspaceSessions();
        if (!(rootPath in all.workspaces)) return;
        delete all.workspaces[rootPath];
        await saveAllWorkspaceSessions(all);
      });
    return this.sessionWriteQueue;
  }

  async listDir(relFolder: string): Promise<WorkspaceEntry[]> {
    return listDirectoryEntries(this.requireRoot(), relFolder);
  }

  async getGitStatus(): Promise<GitStatusSnapshot> {
    const root = this.rootRealPath;
    if (!root) return EMPTY_GIT_STATUS;
    if (this.gitStatusInflight && this.gitStatusInflight.root === root) {
      return this.gitStatusInflight.promise;
    }
    const promise = computeGitStatus(root).finally(() => {
      if (this.gitStatusInflight?.promise === promise) {
        this.gitStatusInflight = null;
      }
    });
    this.gitStatusInflight = { root, promise };
    return promise;
  }

  async saveSettings(settings: WorkspaceSettings): Promise<void> {
    const root = this.requireRoot();
    const clean = sanitizeSettings(settings);
    const dir = join(root, WORKSPACE_CONFIG_DIR);
    const target = join(dir, WORKSPACE_SETTINGS_FILE);
    const tmp = join(dir, `${TEMP_PREFIX}${randomUUID()}`);
    const payload = `${JSON.stringify(clean, null, 2)}\n`;
    this.watcher.recordSelfMutation(WORKSPACE_CONFIG_DIR);
    this.watcher.recordSelfWrite(
      `${WORKSPACE_CONFIG_DIR}/${WORKSPACE_SETTINGS_FILE}`,
      payload,
    );
    await mkdir(dir, { recursive: true });
    try {
      await writeFile(tmp, payload, "utf8");
      await rename(tmp, target);
      this.lspManager?.updateSettings(clean);
      if (clean.notistComponentsDir !== this.notistComponentsDir) {
        this.notistComponentsDir = clean.notistComponentsDir;
        void this.refreshNotistWatchedDirs(root, this.watchEpoch);
      }
    } catch (err) {
      await rm(tmp, { force: true }).catch(() => undefined);
      throw err;
    }
  }

  async statFile(relPath: string): Promise<FileStatInfo> {
    const abs = await resolveInsideRoot(this.requireRoot(), relPath);
    const info = await stat(abs);
    return {
      size: info.size,
      mtimeMs: info.mtimeMs,
    };
  }

  async resolveWorkspaceFile(relPath: string): Promise<string> {
    return resolveInsideRoot(this.requireRoot(), relPath);
  }

  /**
   * Resolves a `PublishPlan`-authorized Notist package asset (`_notist/pkgs/<slug>/...`)
   * strictly through the `notist/readPackageAsset` LSP endpoint rather than touching
   * the filesystem or exposing Git cache paths directly.
   */
  async readNotistPackageAsset(
    rawPathname: string,
  ): Promise<{ bytes: Buffer; mimeType: string } | null> {
    const assetPath = normalizeNotistPackageAssetPath(rawPathname);
    if (!assetPath) return null;
    if (!this.lspManager) return null;

    const status = this.lspManager.getServerStatus("notist");
    if (status?.state !== "ready") return null;

    try {
      const res = await this.lspManager.request(
        "notist",
        "notist/readPackageAsset",
        { assetPath },
      );
      return decodeNotistPackageAsset(res, getMimeType(assetPath));
    } catch {
      return null;
    }
  }

  async openExternal(relPath: string): Promise<void> {
    const abs = await resolveInsideRoot(this.requireRoot(), relPath, true);
    const errMsg = await shell.openPath(abs);
    if (errMsg) {
      throw new Error(errMsg);
    }
  }

  async revealInFileManager(relPath: string): Promise<void> {
    const root = this.requireRoot();
    const abs = await resolveInsideRoot(root, relPath, true);
    if (abs === root) {
      const errMsg = await shell.openPath(abs);
      if (errMsg) {
        throw new Error(errMsg);
      }
      return;
    }
    shell.showItemInFolder(abs);
  }

  async readFileContent(relPath: string): Promise<string> {
    const abs = await resolveInsideRoot(this.requireRoot(), relPath);
    return readFile(abs, "utf8");
  }

  async savePastedImage(
    rootPath: string,
    folder: string,
    mime: string,
    bytes: Uint8Array,
  ): Promise<string> {
    const root = this.requireRoot();
    if (root !== rootPath) throw new Error("Vault changed during paste");
    const ext = pastedImageExtension(mime);
    if (!ext || !(bytes instanceof Uint8Array) || !bytes.length) {
      throw new Error("Invalid clipboard image");
    }
    const dir = await resolveInsideRoot(root, folder, true);
    await mkdir(dir, { recursive: true });
    const name = `pasted-${randomUUID()}.${ext}`;
    const abs = join(dir, name);
    await writeFile(abs, bytes, { flag: "wx" });
    this.lspManager?.notifyWatchedFilesChanged([
      { uri: pathToFileURL(abs).href, type: 1 },
    ]);
    return folder ? `${folder}/${name}` : name;
  }

  private finalizeExternalImport(
    result: ExternalImportExecutionResult,
  ): ImportExternalResult {
    if (result.imported.length > 0) {
      for (const entry of result.imported) {
        this.watcher.recordSelfMutation(entry.path);
      }
      this.emitWorkspaceChanged(
        {
          changes: result.imported.map((entry) => ({
            path: entry.path,
            kind: "created",
          })),
          hasUnknownChanges: false,
        },
        result.createdAbsPaths.map((absPath) => ({
          absPath,
          kind: "created",
        })),
      );
    }
    return {
      imported: result.imported,
      skipped: result.skipped,
    };
  }

  async importExternalPaths(
    rootPath: string,
    targetFolder: string,
    sourcePaths: string[],
    options?: ImportExternalOptions,
  ): Promise<ImportExternalResult> {
    const root = this.requireRoot();
    if (root !== rootPath) throw new Error("Vault changed during import");
    const result = await importExternalPathsIntoRoot(
      root,
      targetFolder,
      sourcePaths,
      options,
    );
    return this.finalizeExternalImport(result);
  }

  async importExternalFiles(
    rootPath: string,
    targetFolder: string,
    files: ExternalMemoryFileInput[],
  ): Promise<ImportExternalResult> {
    const root = this.requireRoot();
    if (root !== rootPath) throw new Error("Vault changed during import");
    const result = await importExternalMemoryFilesIntoRoot(
      root,
      targetFolder,
      files,
    );
    return this.finalizeExternalImport(result);
  }

  async writeFileContent(relPath: string, content: string): Promise<void> {
    const root = this.requireRoot();
    const abs = await resolveInsideRoot(root, relPath);
    const dir = dirname(abs);
    const tmp = join(dir, `${TEMP_PREFIX}${randomUUID()}`);
    this.watcher.recordSelfWrite(relPath, content);
    await mkdir(dir, { recursive: true });
    try {
      await writeFile(tmp, content, "utf8");
      await rename(tmp, abs);
      this.lspManager?.notifyWorkspaceFilesChanged([abs]);
      if (this.isNotistWatchTriggerPath(relPath, "changed")) {
        void this.refreshNotistWatchedDirs(root, this.watchEpoch);
      }
    } catch (err) {
      await rm(tmp, { force: true }).catch(() => undefined);
      throw err;
    }
  }

  async createEmptyFile(relPath: string): Promise<void> {
    const root = this.requireRoot();
    const abs = await resolveInsideRoot(root, relPath);
    this.watcher.recordSelfMutation(relPath);
    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, "", { encoding: "utf8", flag: "wx" });
    this.lspManager?.notifyWatchedFilesChanged([
      { uri: pathToFileURL(abs).href, type: 1 },
    ]);
    if (this.isNotistWatchTriggerPath(relPath, "created")) {
      void this.refreshNotistWatchedDirs(root, this.watchEpoch);
    }
  }

  async createDirectory(relPath: string): Promise<void> {
    const root = this.requireRoot();
    const abs = await resolveInsideRoot(root, relPath);
    if (await exists(abs)) {
      throw new Error(`Directory already exists: ${relPath}`);
    }
    this.watcher.recordSelfMutation(relPath);
    await mkdir(abs, { recursive: true });
    if (this.isNotistWatchTriggerPath(relPath, "created")) {
      void this.refreshNotistWatchedDirs(root, this.watchEpoch);
    }
  }

  async renameOrMoveEntry(
    oldRelPath: string,
    newRelPath: string,
  ): Promise<void> {
    const root = this.requireRoot();
    const oldAbs = await resolveInsideRoot(root, oldRelPath);
    const newAbs = await resolveInsideRoot(root, newRelPath);
    if (oldAbs === newAbs) return;
    if (await exists(newAbs)) {
      throw new Error(`Destination already exists: ${newRelPath}`);
    }
    this.watcher.recordSelfMutation(oldRelPath);
    this.watcher.recordSelfMutation(newRelPath);
    await mkdir(dirname(newAbs), { recursive: true });
    await rename(oldAbs, newAbs);
    this.lspManager?.notifyWatchedFilesChanged([
      { uri: pathToFileURL(oldAbs).href, type: 3 },
      { uri: pathToFileURL(newAbs).href, type: 1 },
    ]);
    if (
      this.isNotistWatchTriggerPath(oldRelPath, "deleted") ||
      this.isNotistWatchTriggerPath(newRelPath, "created")
    ) {
      void this.refreshNotistWatchedDirs(root, this.watchEpoch);
    }
  }

  async deleteEntry(relPath: string): Promise<void> {
    const root = this.requireRoot();
    const abs = await resolveInsideRoot(root, relPath);
    this.watcher.recordSelfMutation(relPath);
    try {
      await shell.trashItem(abs);
    } catch {
      await rm(abs, { recursive: true });
    }
    this.lspManager?.notifyWatchedFilesChanged([
      { uri: pathToFileURL(abs).href, type: 3 },
    ]);
    if (this.isNotistWatchTriggerPath(relPath, "deleted")) {
      void this.refreshNotistWatchedDirs(root, this.watchEpoch);
    }
  }

  dispose(): void {
    this.stopWatcher();
  }
}

export function registerWorkspaceIpc(service: WorkspaceService): void {
  ipcMain.handle(IPC_CHANNELS.WORKSPACE_INIT, () =>
    service.getInitialWorkspace(),
  );
  ipcMain.handle(IPC_CHANNELS.WORKSPACE_PICK_FOLDER, () =>
    service.pickWorkspaceFolder(),
  );
  ipcMain.handle(IPC_CHANNELS.WORKSPACE_OPEN, (_event, dirPath: string) =>
    service.openWorkspace(dirPath),
  );
  ipcMain.handle(IPC_CHANNELS.WORKSPACE_CLOSE, () => service.closeWorkspace());
  ipcMain.handle(
    IPC_CHANNELS.WORKSPACE_REMOVE_RECENT,
    (_event, dirPath: string) => service.removeRecentWorkspace(dirPath),
  );
  ipcMain.handle(
    IPC_CHANNELS.WORKSPACE_UPDATE_VAULT_APPEARANCE,
    (_event, dirPath: string, appearance: VaultAppearance) =>
      service.updateVaultAppearance(dirPath, appearance),
  );
  ipcMain.handle(
    IPC_CHANNELS.WORKSPACE_SAVE_RAIL_ITEMS,
    (_event, railItems: VaultRailItem[]) =>
      service.saveVaultRailItems(railItems),
  );
  ipcMain.handle(IPC_CHANNELS.WORKSPACE_PICK_VAULT_ICON, () =>
    service.pickVaultIconImage(),
  );
  ipcMain.handle(IPC_CHANNELS.WORKSPACE_GIT_STATUS, () =>
    service.getGitStatus(),
  );
  ipcMain.handle(
    IPC_CHANNELS.WORKSPACE_SAVE_SETTINGS,
    (_event, settings: WorkspaceSettings) => service.saveSettings(settings),
  );
  ipcMain.handle(
    IPC_CHANNELS.WORKSPACE_SAVE_STATE,
    (_event, rootPath: string, state: WorkspaceSessionState) =>
      service.saveWorkspaceState(rootPath, state),
  );
  ipcMain.on(
    IPC_CHANNELS.WORKSPACE_SAVE_STATE,
    (_event, rootPath: string, state: WorkspaceSessionState) => {
      void service.saveWorkspaceState(rootPath, state);
    },
  );
  ipcMain.handle(
    IPC_CHANNELS.WORKSPACE_WATCH_DIRS,
    (_event, relDirs: string[]) => service.setWatchedDirs(relDirs),
  );
  ipcMain.handle(IPC_CHANNELS.FS_LIST_DIR, (_event, relFolder: string) =>
    service.listDir(relFolder),
  );
  ipcMain.handle(IPC_CHANNELS.FS_STAT_FILE, (_event, relPath: string) =>
    service.statFile(relPath),
  );
  ipcMain.handle(IPC_CHANNELS.FS_READ_FILE, (_event, relPath: string) =>
    service.readFileContent(relPath),
  );
  ipcMain.handle(
    IPC_CHANNELS.FS_SAVE_PASTED_IMAGE,
    (
      _event,
      rootPath: string,
      folder: string,
      mime: string,
      bytes: Uint8Array,
    ) => service.savePastedImage(rootPath, folder, mime, bytes),
  );
  ipcMain.handle(
    IPC_CHANNELS.FS_IMPORT_EXTERNAL_PATHS,
    (
      _event,
      rootPath: string,
      targetFolder: string,
      sourcePaths: string[],
      options?: ImportExternalOptions,
    ) =>
      service.importExternalPaths(rootPath, targetFolder, sourcePaths, options),
  );
  ipcMain.handle(
    IPC_CHANNELS.FS_IMPORT_EXTERNAL_FILES,
    (
      _event,
      rootPath: string,
      targetFolder: string,
      files: ExternalMemoryFileInput[],
    ) => service.importExternalFiles(rootPath, targetFolder, files),
  );
  ipcMain.handle(
    IPC_CHANNELS.FS_WRITE_FILE,
    (_event, relPath: string, content: string) =>
      service.writeFileContent(relPath, content),
  );
  ipcMain.handle(IPC_CHANNELS.FS_CREATE_FILE, (_event, relPath: string) =>
    service.createEmptyFile(relPath),
  );
  ipcMain.handle(IPC_CHANNELS.FS_CREATE_FOLDER, (_event, relPath: string) =>
    service.createDirectory(relPath),
  );
  ipcMain.handle(
    IPC_CHANNELS.FS_RENAME_ENTRY,
    (_event, oldRelPath: string, newRelPath: string) =>
      service.renameOrMoveEntry(oldRelPath, newRelPath),
  );
  ipcMain.handle(IPC_CHANNELS.FS_DELETE_ENTRY, (_event, relPath: string) =>
    service.deleteEntry(relPath),
  );
  ipcMain.handle(IPC_CHANNELS.FS_OPEN_EXTERNAL, (_event, relPath: string) =>
    service.openExternal(relPath),
  );
  ipcMain.handle(
    IPC_CHANNELS.FS_REVEAL_IN_FILE_MANAGER,
    (_event, relPath: string) => service.revealInFileManager(relPath),
  );
}

const MEDIA_MIME_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".bmp": "image/bmp",
  ".ico": "image/x-icon",
  ".avif": "image/avif",
  ".mp4": "video/mp4",
  ".m4v": "video/mp4",
  ".webm": "video/webm",
  ".ogv": "video/ogg",
  ".ogg": "video/ogg",
  ".mov": "video/quicktime",
  ".mkv": "video/x-matroska",
  ".pdf": "application/pdf",
  ".eml": "message/rfc822",
  ".docx":
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".pptx":
    "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".cjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".wasm": "application/wasm",
  ".bcmap": "application/octet-stream",
  ".pfb": "application/octet-stream",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".icc": "application/vnd.iccprofile",
};

const PDFJS_ASSET_DIRS = new Set(["cmaps", "standard_fonts", "wasm", "iccs"]);
const OOXML_ASSET_FILES = new Set([
  "docx_parser_bg.wasm",
  "pptx_parser_bg.wasm",
  "xlsx_parser_bg.wasm",
]);

async function resolvePdfJsAsset(relPath: string): Promise<string | null> {
  const parts = relPath.split("/").filter(Boolean);
  if (parts.length < 2 || !PDFJS_ASSET_DIRS.has(parts[0]!)) {
    return null;
  }
  if (parts.some((seg) => seg === "." || seg === ".." || seg.includes("\\"))) {
    return null;
  }

  const candidateRoots = [
    join(import.meta.dirname, "../renderer/pdfjs"),
    join(app.getAppPath(), "node_modules/pdfjs-dist"),
    join(process.cwd(), "node_modules/pdfjs-dist"),
  ];

  for (const root of candidateRoots) {
    const resolvedRoot = resolve(root);
    const candidate = resolve(resolvedRoot, ...parts);
    if (
      candidate !== resolvedRoot &&
      !candidate.startsWith(resolvedRoot + sep)
    ) {
      continue;
    }
    try {
      const info = await stat(candidate);
      if (info.isFile()) {
        return candidate;
      }
    } catch {
      // Try next root
    }
  }
  return null;
}

async function resolveOoxmlAsset(relPath: string): Promise<string | null> {
  const parts = relPath.split("/").filter(Boolean);
  if (parts.length !== 1 || !OOXML_ASSET_FILES.has(parts[0]!)) {
    return null;
  }
  const fileName = parts[0]!;

  const candidateRoots = [
    join(import.meta.dirname, "../renderer/ooxml"),
    join(app.getAppPath(), "node_modules/@silurus/ooxml/dist"),
    join(process.cwd(), "node_modules/@silurus/ooxml/dist"),
  ];

  for (const root of candidateRoots) {
    const resolvedRoot = resolve(root);
    const candidate = resolve(resolvedRoot, fileName);
    if (
      candidate !== resolvedRoot &&
      !candidate.startsWith(resolvedRoot + sep)
    ) {
      continue;
    }
    try {
      const info = await stat(candidate);
      if (info.isFile()) {
        return candidate;
      }
    } catch {
      // Try next root
    }
  }
  return null;
}

function getMimeType(absPath: string): string {
  return (
    MEDIA_MIME_TYPES[extname(absPath).toLowerCase()] ??
    "application/octet-stream"
  );
}

/**
 * Registers the sandboxed `celestite-file://workspace/<relPath>` protocol
 * with full HTTP Range streaming support for images, videos, and PDFs,
 * plus `celestite-file://pdfjs/<category>/<file>` for PDF.js CMap/font/WASM assets.
 */
export function registerMediaProtocol(service: WorkspaceService): void {
  const corsHeaders = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
    "Access-Control-Allow-Headers": "Range",
    "Access-Control-Expose-Headers":
      "Accept-Ranges, Content-Range, Content-Length",
  };

  protocol.handle("celestite-file", async (request) => {
    try {
      if (request.method === "OPTIONS") {
        return new Response(null, {
          status: 204,
          headers: corsHeaders,
        });
      }

      const url = new URL(request.url);
      const rawPath = url.pathname.replace(/^\/+/, "");
      const relPath = rawPath
        .split("/")
        .map((seg) => decodeURIComponent(seg))
        .join("/");

      let absPath: string;
      if (url.hostname === "workspace") {
        const effectiveRawPath = stripNotistRevisionPrefix(rawPath);
        if (!effectiveRawPath) {
          return new Response("Not found", {
            status: 404,
            headers: corsHeaders,
          });
        }
        const effectiveRelPath = effectiveRawPath
          .split("/")
          .map((seg) => decodeURIComponent(seg))
          .join("/");
        if (isNotistPackageAssetPath(effectiveRelPath)) {
          const asset = await service.readNotistPackageAsset(effectiveRawPath);
          if (!asset) {
            return new Response("Not found", {
              status: 404,
              headers: corsHeaders,
            });
          }
          return buildBufferResponse(
            asset.bytes,
            asset.mimeType,
            request.method,
            request.headers.get("range"),
            corsHeaders,
          );
        }
        absPath = await service.resolveWorkspaceFile(effectiveRelPath);
      } else if (url.hostname === "pdfjs") {
        const assetPath = await resolvePdfJsAsset(relPath);
        if (!assetPath) {
          return new Response("Not found", { status: 404 });
        }
        absPath = assetPath;
      } else if (url.hostname === "ooxml") {
        const assetPath = await resolveOoxmlAsset(relPath);
        if (!assetPath) {
          return new Response("Not found", { status: 404 });
        }
        absPath = assetPath;
      } else if (url.hostname === "orca-attachment") {
        if (
          !relPath ||
          relPath.includes("/") ||
          relPath.includes("\\") ||
          !/^[A-Za-z0-9._-]+\.(?:png|jpe?g|webp|gif)$/i.test(relPath)
        ) {
          return new Response("Forbidden", { status: 403 });
        }
        const attachmentsRoot = resolve(
          app.getPath("userData"),
          "orca-attachments",
        );
        const candidate = resolve(attachmentsRoot, relPath);
        if (
          candidate !== attachmentsRoot &&
          !candidate.startsWith(`${attachmentsRoot}${sep}`)
        ) {
          return new Response("Forbidden", { status: 403 });
        }
        absPath = candidate;
      } else {
        return new Response("Forbidden", { status: 403 });
      }
      const info = await stat(absPath);
      if (!info.isFile()) {
        return new Response("Not found", { status: 404 });
      }

      const totalSize = info.size;
      const contentType = getMimeType(absPath);

      if (request.method === "HEAD") {
        return new Response(null, {
          status: 200,
          headers: {
            "Content-Type": contentType,
            "Content-Length": String(totalSize),
            "Accept-Ranges": "bytes",
            "Cache-Control": "no-store",
            ...corsHeaders,
          },
        });
      }

      const rangeHeader = request.headers.get("range");

      if (rangeHeader) {
        const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
        if (!match) {
          return new Response("Range Not Satisfiable", {
            status: 416,
            headers: {
              "Content-Range": `bytes */${totalSize}`,
              ...corsHeaders,
            },
          });
        }

        const start = match[1] ? Number.parseInt(match[1], 10) : 0;
        const end = match[2]
          ? Math.min(Number.parseInt(match[2], 10), totalSize - 1)
          : totalSize - 1;

        if (
          Number.isNaN(start) ||
          Number.isNaN(end) ||
          start < 0 ||
          start > end ||
          start >= totalSize
        ) {
          return new Response("Range Not Satisfiable", {
            status: 416,
            headers: {
              "Content-Range": `bytes */${totalSize}`,
              ...corsHeaders,
            },
          });
        }

        const chunkLength = end - start + 1;
        const nodeStream = createReadStream(absPath, { start, end });
        const webStream = Readable.toWeb(
          nodeStream,
        ) as ReadableStream<Uint8Array>;

        return new Response(webStream, {
          status: 206,
          headers: {
            "Content-Type": contentType,
            "Content-Length": String(chunkLength),
            "Content-Range": `bytes ${start}-${end}/${totalSize}`,
            "Accept-Ranges": "bytes",
            "Cache-Control": "no-store",
            ...corsHeaders,
          },
        });
      }

      const nodeStream = createReadStream(absPath);
      const webStream = Readable.toWeb(
        nodeStream,
      ) as ReadableStream<Uint8Array>;

      return new Response(webStream, {
        status: 200,
        headers: {
          "Content-Type": contentType,
          "Content-Length": String(totalSize),
          "Accept-Ranges": "bytes",
          "Cache-Control": "no-store",
          ...corsHeaders,
        },
      });
    } catch {
      return new Response("Not found", { status: 404 });
    }
  });
}
