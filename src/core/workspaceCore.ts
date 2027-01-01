import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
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
import { EMPTY_GIT_STATUS, mergeGitStatus } from "../shared/gitStatus";
import {
  DEFAULT_SHORTCUTS,
  DEFAULT_WORKSPACE_SETTINGS,
  EMPTY_WORKSPACE_SESSION_STATE,
  MAX_PERSISTED_FILE_PROVIDERS,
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
  type ScopeViewMode,
  type ShortcutActionId,
  type ShortcutMap,
  type ThemePreference,
  type VaultAppearance,
  type VaultRailItem,
  type VaultRailSnapshot,
  type VaultScope,
  type VaultSearchOptions,
  type VaultSearchResult,
  type WorkspaceChangeEvent,
  type WorkspaceEntry,
  type WorkspaceSessionState,
  type WorkspaceSettings,
  type WorkspaceSnapshot,
} from "../shared/ipc";
import { sanitizeLspServerOverrides, type LspFileEvent } from "../shared/lsp";
import { pastedImageExtension } from "../shared/pastedImage";
import {
  normalizeVaultRailItems,
  sanitizeVaultAppearance,
} from "../shared/vaultRail";
import {
  importExternalMemoryFilesIntoRoot,
  importExternalPathsIntoRoot,
  type ExternalImportExecutionResult,
} from "./externalImport";
import {
  IGNORED_WATCH_SEGMENTS,
  MAX_DIR_WATCHERS,
  TEMP_PREFIX,
  WorkspaceWatcher,
} from "./fileWatch";
import type { LspManager } from "./lsp";
import {
  buildBufferResponse,
  collectNotistWatchDirs,
  decodeNotistPackageAsset,
  isNotistPackageAssetPath,
  MAX_NOTIST_WATCH_DIRS,
  normalizeNotistPackageAssetPath,
  NOTIST_EXTERNAL_WATCH_PREFIX,
  stripNotistRevisionPrefix,
  type ExternalNotistWatchTarget,
} from "./notistAssets";
import {
  ForbiddenPathError,
  isBlockedSensitivePath,
  ReadOnlyWorkspaceError,
} from "./pathSecurity";
import {
  isAbortError,
  listAllFilesInRoot,
  searchVaultInRoot,
  type InternalSearchOptions,
  type ListAllFilesOptions,
} from "./search";
import {
  DEFAULT_MAX_RECENT,
  formatDisplayPath,
  hydrateRecentWorkspaces,
  loadPersistedWorkspaceStateFromFile,
  savePersistedWorkspaceStateToFile,
  type PersistedRecentWorkspace,
  type PersistedWorkspaceState,
} from "./vaultState";

export { ForbiddenPathError, ReadOnlyWorkspaceError, isBlockedSensitivePath };

export interface FileReadWithMetaResult {
  content: string;
  mtimeMs: number;
  sha256: string;
  size: number;
}

export interface WriteFileWithLockOptions {
  expectedMtimeMs?: number;
  expectedSha256?: string;
}

export interface WriteFileResult {
  mtimeMs: number;
  sha256: string;
  size: number;
}

export class FileConflictError extends Error {
  readonly statusCode = 409;
  readonly code = "conflict" as const;
  readonly currentMtimeMs: number;
  readonly currentSha256: string;
  readonly currentContent: string;

  constructor(details: {
    relPath: string;
    currentMtimeMs: number;
    currentSha256: string;
    currentContent: string;
  }) {
    super(`File has been modified externally: ${details.relPath}`);
    this.name = "FileConflictError";
    this.currentMtimeMs = details.currentMtimeMs;
    this.currentSha256 = details.currentSha256;
    this.currentContent = details.currentContent;
  }
}

export function computeContentSha256(content: string | Uint8Array): string {
  return createHash("sha256").update(content).digest("hex");
}

const execFileAsync = promisify(execFile);

const MAX_RECENT = DEFAULT_MAX_RECENT;
const MAX_PERSISTED_SESSIONS = 50;
const WORKSPACE_CONFIG_DIR = ".celestite";
const WORKSPACE_SETTINGS_FILE = "settings.json";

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

export const MEDIA_MIME_TYPES: Record<string, string> = {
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
  ".mov": "video/quicktime",
  ".mkv": "video/x-matroska",
  ".wav": "audio/wav",
  ".mp3": "audio/mpeg",
  ".flac": "audio/flac",
  ".ogg": "audio/ogg",
  ".oga": "audio/ogg",
  ".opus": "audio/opus",
  ".m4a": "audio/mp4",
  ".aac": "audio/aac",
  ".weba": "audio/webm",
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
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".wasm": "application/wasm",
  ".bcmap": "application/octet-stream",
  ".pfb": "application/octet-stream",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".icc": "application/vnd.iccprofile",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".not": "text/plain; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
};

export function getMimeType(absPath: string): string {
  return (
    MEDIA_MIME_TYPES[extname(absPath).toLowerCase()] ??
    "application/octet-stream"
  );
}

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
    minimap:
      obj.minimap === "auto" ||
      obj.minimap === "always" ||
      obj.minimap === "never"
        ? obj.minimap
        : DEFAULT_WORKSPACE_SETTINGS.minimap,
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

export { EMPTY_GIT_STATUS };

interface StoredWorkspaceSessionEntry {
  updatedAt: number;
  state: WorkspaceSessionState;
}

interface PersistedWorkspaceSessions {
  workspaces: Record<string, StoredWorkspaceSessionEntry>;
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

function normalizeSafeFileProviderPath(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().replace(/^\/+|\/+$/g, "");
  if (!trimmed || trimmed.includes("\0") || trimmed.includes("\\")) return null;
  const segments = trimmed.split("/");
  for (const seg of segments) {
    if (!seg || seg === "." || seg === "..") return null;
  }
  return segments.join("/");
}

function sanitizeFileProviders(
  raw: unknown,
): Record<string, string> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const ordered = new Map<string, string>();
  for (const [rawPath, rawEditorId] of Object.entries(
    raw as Record<string, unknown>,
  )) {
    const cleanPath = normalizeSafeFileProviderPath(rawPath);
    if (!cleanPath) continue;
    if (typeof rawEditorId !== "string") continue;
    const cleanEditorId = rawEditorId.trim();
    if (!cleanEditorId) continue;
    ordered.delete(cleanPath);
    ordered.set(cleanPath, cleanEditorId);
  }
  if (ordered.size === 0) return undefined;
  const entries = Array.from(ordered.entries());
  const bounded =
    entries.length > MAX_PERSISTED_FILE_PROVIDERS
      ? entries.slice(-MAX_PERSISTED_FILE_PROVIDERS)
      : entries;
  return Object.fromEntries(bounded);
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
  const fileProviders = sanitizeFileProviders(obj.fileProviders);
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
  if (fileProviders) result.fileProviders = fileProviders;
  if (terminal) result.terminal = terminal;
  return result;
}

export async function isDirectory(dirPath: string): Promise<boolean> {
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

export async function resolveInsideRoot(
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

async function listDirectoryEntries(
  rootRealPath: string,
  relFolder: string,
  blockSensitivePaths: boolean,
): Promise<WorkspaceEntry[]> {
  if (blockSensitivePaths && relFolder && isBlockedSensitivePath(relFolder)) {
    throw new ForbiddenPathError(`Access to ${relFolder} is forbidden`);
  }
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
    if (blockSensitivePaths && isBlockedSensitivePath(relPath)) continue;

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

    statuses[cleanPath] = mergeGitStatus(statuses[cleanPath], status);

    if (isDirEntry) {
      if (status === "ignored") {
        ignoredDirs.push(cleanPath);
      } else if (status === "added") {
        untrackedDirs.push(cleanPath);
      }
    }

    if (status !== "ignored") {
      const parts = cleanPath.split("/");
      let acc = "";
      for (let j = 0; j < parts.length - 1; j++) {
        acc = acc ? `${acc}/${parts[j]}` : parts[j];
        statuses[acc] = mergeGitStatus(statuses[acc], status);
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

export interface WorkspaceEventEmitter {
  onWorkspaceChanged?: (event: WorkspaceChangeEvent) => void;
  onGitChanged?: () => void;
}

export interface WorkspaceCoreOptions {
  lspManager?: LspManager;
  /**
   * Optional directory (or lazy getter) to persist `recent-workspaces.json`
   * and `workspace-state.json`. A lazy getter avoids reading `app.getPath("userData")`
   * before Electron's `app.whenReady()`.
   */
  dataDir?: string | (() => string | null | undefined);
  emitter?: WorkspaceEventEmitter;
  onRootChange?: () => void;
  /** Optional platform trash helper (falls back to `rm -rf` when omitted or on error) */
  trashFn?: (absPath: string) => Promise<void>;
  /** Enforce read-only policy on all workspace mutations (default: false) */
  readOnly?: boolean;
  /** Enable git status computation and `.git` watchers (default: true) */
  enableGit?: boolean;
  /** Block `.git/` and `.env*` sensitive paths (default: false; enabled by headless HTTP server) */
  blockSensitivePaths?: boolean;
}

export function isNotistWatchTriggerPath(
  relPath: string,
  watchRoots: readonly string[],
  kind?: "created" | "changed" | "deleted",
): boolean {
  const clean = relPath.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (!clean) return false;
  if (basename(clean).toLowerCase() === "notist.toml") return true;
  for (const root of watchRoots) {
    if (clean === root) return true;
    if (clean.startsWith(`${root}/`)) {
      const base = basename(clean);
      if (kind === "deleted" || !base.includes(".")) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Pure Node/TypeScript workspace engine with zero Electron dependency.
 * Shared between Electron desktop (`WorkspaceService`) and headless HTTP server (`celestite serve`).
 */
export class WorkspaceCore {
  protected readonly lspManager: LspManager | null;
  private readonly dataDirSource:
    string | (() => string | null | undefined) | null;
  protected readonly emitter: WorkspaceEventEmitter;
  protected readonly onRootChange?: () => void;
  protected readonly trashFn?: (absPath: string) => Promise<void>;
  readonly readOnly: boolean;
  readonly enableGit: boolean;
  readonly blockSensitivePaths: boolean;

  private readonly watcher: WorkspaceWatcher;
  private rootRealPath: string | null = null;
  private currentSettings: WorkspaceSettings = {
    ...DEFAULT_WORKSPACE_SETTINGS,
  };
  private gitWatchers: FSWatcher[] = [];
  private watchEpoch = 0;
  private rendererWatchedDirs: string[] = [];
  private notistWatchedDirs: string[] = [];
  private notistWatchRoots: string[] = [];
  private externalNotistWatchTargets: ExternalNotistWatchTarget[] = [];
  private externalNotistWatchers = new Map<string, FSWatcher>();
  private externalNotistNotifyTimer: ReturnType<typeof setTimeout> | null =
    null;
  private pendingExternalNotistChanges = new Map<
    string,
    { syntheticPath: string; absPath: string; refreshNeeded: boolean }
  >();
  private pendingExternalNotistReattach = new Set<string>();
  private notistComponentsDir = "";
  private gitNotifyTimer: ReturnType<typeof setTimeout> | null = null;
  private sessionWriteQueue: Promise<void> = Promise.resolve();
  private recentStateQueue: Promise<void> = Promise.resolve();
  private gitStatusInflight: {
    root: string;
    promise: Promise<GitStatusSnapshot>;
  } | null = null;
  private readonly writeLocks = new Map<string, Promise<void>>();
  private readonly fileIndexCache = new Map<string, string[]>();
  private readonly activeSearchControllers = new Map<string, AbortController>();

  constructor(options: WorkspaceCoreOptions = {}) {
    this.lspManager = options.lspManager ?? null;
    this.dataDirSource = options.dataDir ?? null;
    this.emitter = options.emitter ?? {};
    this.onRootChange = options.onRootChange;
    this.trashFn = options.trashFn;
    this.readOnly = Boolean(options.readOnly);
    this.enableGit = options.enableGit ?? true;
    this.blockSensitivePaths = Boolean(options.blockSensitivePaths);

    this.watcher = new WorkspaceWatcher({
      onChanges: (event, resolvedAbsChanges) => {
        this.emitWorkspaceChanged(event, resolvedAbsChanges);
      },
      onGitRootDetected: () => {
        if (
          this.enableGit &&
          this.gitWatchers.length === 0 &&
          this.rootRealPath
        ) {
          void this.startGitWatchers(this.rootRealPath, this.watchEpoch);
          this.scheduleGitChanged();
        }
      },
    });
  }

  getRootPath(): string | null {
    return this.rootRealPath;
  }

  getSettings(): WorkspaceSettings {
    return this.currentSettings;
  }

  protected assertWritable(): void {
    if (this.readOnly) {
      throw new ReadOnlyWorkspaceError();
    }
  }

  protected assertAllowedRelPath(relPath: string): void {
    if (this.blockSensitivePaths && isBlockedSensitivePath(relPath)) {
      throw new ForbiddenPathError(`Access to ${relPath} is forbidden`);
    }
  }

  protected resolveDataDir(): string | null {
    const raw =
      typeof this.dataDirSource === "function"
        ? this.dataDirSource()
        : this.dataDirSource;
    return typeof raw === "string" && raw.trim() ? raw : null;
  }

  private getStateFilePath(): string | null {
    const dir = this.resolveDataDir();
    return dir ? join(dir, "recent-workspaces.json") : null;
  }

  private getSessionStateFilePath(): string | null {
    const dir = this.resolveDataDir();
    return dir ? join(dir, "workspace-state.json") : null;
  }

  protected async loadPersistedState(): Promise<PersistedWorkspaceState> {
    const filePath = this.getStateFilePath();
    if (!filePath) {
      return { lastOpened: null, recent: [], railItems: [] };
    }
    return loadPersistedWorkspaceStateFromFile(filePath, MAX_RECENT);
  }

  private async savePersistedState(
    state: PersistedWorkspaceState,
  ): Promise<void> {
    const filePath = this.getStateFilePath();
    if (!filePath) return;
    return savePersistedWorkspaceStateToFile(filePath, state);
  }

  private async loadAllWorkspaceSessions(): Promise<PersistedWorkspaceSessions> {
    const filePath = this.getSessionStateFilePath();
    if (!filePath) return { workspaces: {} };
    try {
      const raw = await readFile(filePath, "utf8");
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

  private async saveAllWorkspaceSessions(
    sessions: PersistedWorkspaceSessions,
  ): Promise<void> {
    const filePath = this.getSessionStateFilePath();
    if (!filePath) return;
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

  private async loadWorkspaceSessionState(
    rootRealPath: string,
  ): Promise<WorkspaceSessionState> {
    const all = await this.loadAllWorkspaceSessions();
    const entry = all.workspaces[rootRealPath];
    return entry
      ? sanitizeSessionState(entry.state)
      : { ...EMPTY_WORKSPACE_SESSION_STATE, expandedFolders: [], tabs: [] };
  }

  protected async waitForRecentStateQueue(): Promise<void> {
    await this.recentStateQueue.catch(() => undefined);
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
        const current = await this.loadPersistedState();
        const outcome = await mutator(current);
        await this.savePersistedState(outcome.next);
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

    if (
      event.hasUnknownChanges ||
      event.changes.some(
        (c) =>
          c.kind === "created" ||
          c.kind === "deleted" ||
          c.path === ".gitignore" ||
          c.path.endsWith("/.gitignore"),
      )
    ) {
      this.invalidateFileIndexCache();
    }

    const filteredEvent: WorkspaceChangeEvent = this.blockSensitivePaths
      ? {
          changes: event.changes.filter((c) => !isBlockedSensitivePath(c.path)),
          hasUnknownChanges: event.hasUnknownChanges,
        }
      : event;

    this.emitter.onWorkspaceChanged?.(filteredEvent);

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
    return isNotistWatchTriggerPath(relPath, this.notistWatchRoots, kind);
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
    forceReattachExternal?: ReadonlySet<string>,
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
    this.externalNotistWatchTargets = discovered.externalWatchDirs;
    await this.syncWatchedDirs();
    this.syncExternalNotistWatchers(forceReattachExternal);
  }

  private scheduleExternalNotistFlush(): void {
    if (this.externalNotistNotifyTimer) {
      clearTimeout(this.externalNotistNotifyTimer);
    }
    this.externalNotistNotifyTimer = setTimeout(() => {
      this.externalNotistNotifyTimer = null;
      void this.flushExternalNotistChanges();
    }, 120);
  }

  private syncExternalNotistWatchers(
    forceReattach?: ReadonlySet<string>,
  ): void {
    const desired = new Map<string, ExternalNotistWatchTarget>();
    for (const target of this.externalNotistWatchTargets) {
      desired.set(target.realPath, target);
    }

    const shouldReattach = (realDir: string): boolean => {
      if (!forceReattach || forceReattach.size === 0) return false;
      for (const prefix of forceReattach) {
        if (realDir === prefix || realDir.startsWith(prefix + sep)) {
          return true;
        }
      }
      return false;
    };

    for (const [realDir, watcher] of Array.from(
      this.externalNotistWatchers.entries(),
    )) {
      if (!desired.has(realDir) || shouldReattach(realDir)) {
        try {
          watcher.close();
        } catch {
          // Ignore close errors
        }
        this.externalNotistWatchers.delete(realDir);
      }
    }

    for (const [realDir, target] of desired) {
      if (this.externalNotistWatchers.has(realDir)) continue;
      try {
        const watcher = watch(realDir, (eventType, filename) => {
          const rawName =
            typeof filename === "string"
              ? filename
              : filename
                ? String(filename)
                : null;
          if (rawName) {
            if (
              rawName.startsWith(TEMP_PREFIX) ||
              rawName.endsWith(".lock") ||
              IGNORED_WATCH_SEGMENTS.has(rawName)
            ) {
              return;
            }
          }

          const relInPkg = rawName
            ? target.relDirInPackage
              ? `${target.relDirInPackage}/${rawName}`
              : rawName
            : target.relDirInPackage || "Notist.toml";
          const syntheticPath = `${NOTIST_EXTERNAL_WATCH_PREFIX}${target.packageLabel}/${relInPkg}`;
          const absPath = rawName ? join(realDir, rawName) : realDir;
          const refreshNeeded =
            !rawName ||
            rawName.toLowerCase() === "notist.toml" ||
            eventType === "rename";

          if (eventType === "rename" && rawName) {
            this.pendingExternalNotistReattach.add(absPath);
          }

          const prev = this.pendingExternalNotistChanges.get(syntheticPath);
          this.pendingExternalNotistChanges.set(syntheticPath, {
            syntheticPath,
            absPath,
            refreshNeeded: Boolean(prev?.refreshNeeded || refreshNeeded),
          });
          this.scheduleExternalNotistFlush();
        });

        watcher.on("error", () => {
          try {
            watcher.close();
          } catch {
            // Ignore close errors
          }
          if (this.externalNotistWatchers.get(realDir) === watcher) {
            this.externalNotistWatchers.delete(realDir);
          }
        });

        this.externalNotistWatchers.set(realDir, watcher);
      } catch {
        // Ignore transient ENOENT / ENOSPC on individual external dep dir watch
      }
    }
  }

  private async flushExternalNotistChanges(): Promise<void> {
    const root = this.rootRealPath;
    const expectedEpoch = this.watchEpoch;
    if (!root || this.pendingExternalNotistChanges.size === 0) return;

    const batch = Array.from(this.pendingExternalNotistChanges.values());
    const reattach = new Set(this.pendingExternalNotistReattach);
    this.pendingExternalNotistChanges.clear();
    this.pendingExternalNotistReattach.clear();

    const changes: WorkspaceChangeEvent["changes"] = [];
    const lspEvents: LspFileEvent[] = [];
    let needsRefresh = false;

    for (const item of batch) {
      if (this.watchEpoch !== expectedEpoch || this.rootRealPath !== root) {
        return;
      }
      if (item.refreshNeeded) {
        needsRefresh = true;
      }
      let info: Awaited<ReturnType<typeof stat>> | null = null;
      try {
        info = await stat(item.absPath);
      } catch {
        info = null;
      }
      if (this.watchEpoch !== expectedEpoch || this.rootRealPath !== root) {
        return;
      }

      const kind: "changed" | "deleted" = info ? "changed" : "deleted";
      changes.push({
        path: item.syntheticPath,
        kind,
        ...(info?.isFile() ? { mtimeMs: info.mtimeMs, size: info.size } : {}),
      });
      lspEvents.push({
        uri: pathToFileURL(item.absPath).href,
        type: kind === "deleted" ? 3 : 2,
      });
    }

    if (this.lspManager && lspEvents.length > 0) {
      this.lspManager.notifyWatchedFilesChanged(lspEvents);
    }

    if (changes.length > 0) {
      this.emitter.onWorkspaceChanged?.({
        changes,
        hasUnknownChanges: false,
      });
    }

    if (needsRefresh && this.watchEpoch === expectedEpoch) {
      void this.refreshNotistWatchedDirs(root, expectedEpoch, reattach);
    }
  }

  private stopExternalNotistWatchers(): void {
    if (this.externalNotistNotifyTimer) {
      clearTimeout(this.externalNotistNotifyTimer);
      this.externalNotistNotifyTimer = null;
    }
    this.pendingExternalNotistChanges.clear();
    this.pendingExternalNotistReattach.clear();
    for (const watcher of this.externalNotistWatchers.values()) {
      try {
        watcher.close();
      } catch {
        // Ignore close errors
      }
    }
    this.externalNotistWatchers.clear();
    this.externalNotistWatchTargets = [];
  }

  private scheduleGitChanged(): void {
    if (!this.enableGit) return;
    if (this.gitNotifyTimer) clearTimeout(this.gitNotifyTimer);
    this.gitNotifyTimer = setTimeout(() => {
      this.gitNotifyTimer = null;
      this.emitter.onGitChanged?.();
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
    this.stopExternalNotistWatchers();
    this.stopGitWatchers();
  }

  private async startGitWatchers(
    rootPath: string,
    expectedEpoch: number,
  ): Promise<void> {
    this.stopGitWatchers();
    if (!this.enableGit) return;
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

    addGitWatcher(dirs.gitDir, { recursive: false }, (name) => {
      if (!name) return true;
      return GIT_METADATA_FILES.has(name);
    });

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
    if (this.enableGit) {
      void this.startGitWatchers(rootPath, epoch);
    }
  }

  async setWatchedDirs(relDirs: readonly string[]): Promise<void> {
    if (!this.rootRealPath) return;
    this.rendererWatchedDirs = this.blockSensitivePaths
      ? Array.from(relDirs).filter((d) => !isBlockedSensitivePath(d))
      : Array.from(relDirs);
    await this.syncWatchedDirs();
  }

  protected requireRoot(): string {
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
    this.invalidateFileIndexCache();
    this.abortAllActiveSearches();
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
        listDirectoryEntries(real, "", this.blockSensitivePaths),
        this.enableGit
          ? computeGitStatus(real)
          : Promise.resolve(EMPTY_GIT_STATUS),
        loadWorkspaceSettings(real),
        this.sessionWriteQueue.then(() => this.loadWorkspaceSessionState(real)),
        hydrateRecentWorkspaces(persistedRecent),
      ]);

    this.currentSettings = settings;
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

  async closeWorkspace(): Promise<void> {
    this.stopWatcher();
    this.invalidateFileIndexCache();
    this.abortAllActiveSearches();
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

  saveWorkspaceState(
    rootPath: string,
    state: WorkspaceSessionState,
  ): Promise<void> {
    if (!rootPath || !this.resolveDataDir()) return Promise.resolve();
    const clean = sanitizeSessionState(state);
    this.sessionWriteQueue = this.sessionWriteQueue
      .catch(() => undefined)
      .then(async () => {
        const all = await this.loadAllWorkspaceSessions();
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
        await this.saveAllWorkspaceSessions(all);
      });
    return this.sessionWriteQueue;
  }

  flushSessionSaves(): Promise<void> {
    return this.sessionWriteQueue.catch(() => undefined);
  }

  private deleteWorkspaceSession(rootPath: string): Promise<void> {
    if (!this.resolveDataDir()) return Promise.resolve();
    this.sessionWriteQueue = this.sessionWriteQueue
      .catch(() => undefined)
      .then(async () => {
        const all = await this.loadAllWorkspaceSessions();
        if (!(rootPath in all.workspaces)) return;
        delete all.workspaces[rootPath];
        await this.saveAllWorkspaceSessions(all);
      });
    return this.sessionWriteQueue;
  }

  async listDir(relFolder: string): Promise<WorkspaceEntry[]> {
    return listDirectoryEntries(
      this.requireRoot(),
      relFolder,
      this.blockSensitivePaths,
    );
  }

  invalidateFileIndexCache(): void {
    this.fileIndexCache.clear();
  }

  cancelSearch(queryId: string): void {
    const key = queryId.trim();
    if (!key) return;
    const ctrl = this.activeSearchControllers.get(key);
    if (ctrl) {
      this.activeSearchControllers.delete(key);
      ctrl.abort();
    }
  }

  private abortAllActiveSearches(): void {
    for (const ctrl of this.activeSearchControllers.values()) {
      ctrl.abort();
    }
    this.activeSearchControllers.clear();
  }

  async listAllFiles(
    scopeOrOptions?: string | ListAllFilesOptions,
    extraOptions?: ListAllFilesOptions,
  ): Promise<string[]> {
    const root = this.requireRoot();
    const opts: ListAllFilesOptions =
      typeof scopeOrOptions === "string"
        ? { ...(extraOptions ?? {}), scope: scopeOrOptions }
        : { ...(scopeOrOptions ?? {}), ...(extraOptions ?? {}) };

    const canUseCache =
      !opts.forceNodeFallback &&
      !opts.rgBin &&
      !opts.signal &&
      opts.maxFiles === undefined;
    const normalizedScope = (opts.scope ?? "")
      .trim()
      .replace(/\\/g, "/")
      .replace(/^\/+|\/+$/g, "");
    const cacheKey = `${root}\0${normalizedScope}\0${opts.includeHidden ? 1 : 0}\0${opts.respectGitignore === false ? 0 : 1}`;

    if (canUseCache) {
      const cached = this.fileIndexCache.get(cacheKey);
      if (cached) return [...cached];
    }

    const files = await listAllFilesInRoot(root, opts);
    if (canUseCache && this.rootRealPath === root) {
      if (this.fileIndexCache.size >= 32) {
        const oldest = this.fileIndexCache.keys().next().value;
        if (oldest !== undefined) this.fileIndexCache.delete(oldest);
      }
      this.fileIndexCache.set(cacheKey, files);
    }
    return [...files];
  }

  async searchVault(
    query: string,
    options?: VaultSearchOptions & InternalSearchOptions,
  ): Promise<VaultSearchResult> {
    const root = this.requireRoot();
    const streamKey = options?.queryId?.trim() || "";
    if (!streamKey) {
      return searchVaultInRoot(root, query, options);
    }

    const prev = this.activeSearchControllers.get(streamKey);
    if (prev) {
      prev.abort();
    }
    const ctrl = new AbortController();
    this.activeSearchControllers.set(streamKey, ctrl);

    const externalSignal = options?.signal;
    const onExternalAbort = () => ctrl.abort();
    if (externalSignal) {
      if (externalSignal.aborted) {
        ctrl.abort();
      } else {
        externalSignal.addEventListener("abort", onExternalAbort, {
          once: true,
        });
      }
    }

    try {
      return await searchVaultInRoot(root, query, {
        ...options,
        signal: ctrl.signal,
      });
    } catch (err) {
      if (isAbortError(err) && !externalSignal?.aborted) {
        return {
          query: query.trim(),
          matches: [],
          fileCount: 0,
          truncated: false,
          engine: options?.forceNodeFallback ? "node" : "rg",
          elapsedMs: 0,
        };
      }
      throw err;
    } finally {
      if (externalSignal) {
        externalSignal.removeEventListener("abort", onExternalAbort);
      }
      if (this.activeSearchControllers.get(streamKey) === ctrl) {
        this.activeSearchControllers.delete(streamKey);
      }
    }
  }

  async getGitStatus(): Promise<GitStatusSnapshot> {
    const root = this.rootRealPath;
    if (!root || !this.enableGit) return EMPTY_GIT_STATUS;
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
    this.assertWritable();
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
      this.currentSettings = clean;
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
    this.assertAllowedRelPath(relPath);
    const abs = await resolveInsideRoot(this.requireRoot(), relPath);
    const info = await stat(abs);
    return {
      size: info.size,
      mtimeMs: info.mtimeMs,
    };
  }

  async resolveWorkspaceFile(relPath: string): Promise<string> {
    this.assertAllowedRelPath(relPath);
    return resolveInsideRoot(this.requireRoot(), relPath);
  }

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

  async readFileContent(relPath: string): Promise<string> {
    this.assertAllowedRelPath(relPath);
    const abs = await resolveInsideRoot(this.requireRoot(), relPath);
    return readFile(abs, "utf8");
  }

  async readFileWithMeta(relPath: string): Promise<FileReadWithMetaResult> {
    this.assertAllowedRelPath(relPath);
    const abs = await resolveInsideRoot(this.requireRoot(), relPath);
    const [buf, info] = await Promise.all([readFile(abs), stat(abs)]);
    return {
      content: buf.toString("utf8"),
      mtimeMs: info.mtimeMs,
      sha256: computeContentSha256(buf),
      size: info.size,
    };
  }

  async savePastedImage(
    rootPath: string,
    folder: string,
    mime: string,
    bytes: Uint8Array,
  ): Promise<string> {
    this.assertWritable();
    const root = this.requireRoot();
    if (root !== rootPath) throw new Error("Vault changed during paste");
    const ext = pastedImageExtension(mime);
    if (!ext || !(bytes instanceof Uint8Array) || !bytes.length) {
      throw new Error("Invalid clipboard image");
    }
    this.assertAllowedRelPath(folder);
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
    this.assertWritable();
    const root = this.requireRoot();
    if (root !== rootPath) throw new Error("Vault changed during import");
    this.assertAllowedRelPath(targetFolder);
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
    this.assertWritable();
    const root = this.requireRoot();
    if (root !== rootPath) throw new Error("Vault changed during import");
    this.assertAllowedRelPath(targetFolder);
    const result = await importExternalMemoryFilesIntoRoot(
      root,
      targetFolder,
      files,
    );
    return this.finalizeExternalImport(result);
  }

  private runSerializedWrite<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.writeLocks.get(key) ?? Promise.resolve();
    const run = prev.catch(() => undefined).then(fn);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.writeLocks.set(key, tail);
    void tail.finally(() => {
      if (this.writeLocks.get(key) === tail) {
        this.writeLocks.delete(key);
      }
    });
    return run;
  }

  async writeFileWithLock(
    relPath: string,
    content: string,
    options?: WriteFileWithLockOptions,
  ): Promise<WriteFileResult> {
    this.assertWritable();
    this.assertAllowedRelPath(relPath);
    const root = this.requireRoot();
    const abs = await resolveInsideRoot(root, relPath);

    return this.runSerializedWrite(abs, async () => {
      const hasExpectedMtime =
        typeof options?.expectedMtimeMs === "number" &&
        Number.isFinite(options.expectedMtimeMs);
      const hasExpectedSha =
        typeof options?.expectedSha256 === "string" &&
        options.expectedSha256.length > 0;

      if (hasExpectedMtime || hasExpectedSha) {
        let currentMtimeMs = 0;
        let currentSha256 = "";
        let currentContent = "";
        let fileExists = true;
        try {
          const [buf, info] = await Promise.all([readFile(abs), stat(abs)]);
          currentMtimeMs = info.mtimeMs;
          currentSha256 = computeContentSha256(buf);
          currentContent = buf.toString("utf8");
        } catch (err) {
          const code =
            err && typeof err === "object" && "code" in err
              ? String((err as { code?: unknown }).code)
              : "";
          if (code === "ENOENT") {
            fileExists = false;
          } else {
            throw err;
          }
        }

        const shaMismatch =
          hasExpectedSha &&
          (!fileExists ||
            currentSha256.toLowerCase() !==
              options!.expectedSha256!.toLowerCase());
        const mtimeMismatch =
          hasExpectedMtime &&
          (!fileExists ||
            Math.abs(currentMtimeMs - options!.expectedMtimeMs!) > 0.5);

        if (shaMismatch || mtimeMismatch) {
          throw new FileConflictError({
            relPath,
            currentMtimeMs,
            currentSha256,
            currentContent,
          });
        }
      }

      const dir = dirname(abs);
      const tmp = join(dir, `${TEMP_PREFIX}${randomUUID()}`);
      const contentBuf = Buffer.from(content, "utf8");
      const sha256 = computeContentSha256(contentBuf);
      this.watcher.recordSelfWrite(relPath, content);
      await mkdir(dir, { recursive: true });
      try {
        await writeFile(tmp, contentBuf);
        await rename(tmp, abs);
        const info = await stat(abs);
        this.lspManager?.notifyWorkspaceFilesChanged([abs]);
        if (this.isNotistWatchTriggerPath(relPath, "changed")) {
          void this.refreshNotistWatchedDirs(root, this.watchEpoch);
        }
        return {
          mtimeMs: info.mtimeMs,
          sha256,
          size: info.size,
        };
      } catch (err) {
        await rm(tmp, { force: true }).catch(() => undefined);
        throw err;
      }
    });
  }

  async writeFileContent(relPath: string, content: string): Promise<void> {
    await this.writeFileWithLock(relPath, content);
  }

  async createEmptyFile(relPath: string): Promise<void> {
    this.assertWritable();
    this.assertAllowedRelPath(relPath);
    const root = this.requireRoot();
    const abs = await resolveInsideRoot(root, relPath);
    this.watcher.recordSelfMutation(relPath);
    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, "", { encoding: "utf8", flag: "wx" });
    this.invalidateFileIndexCache();
    this.lspManager?.notifyWatchedFilesChanged([
      { uri: pathToFileURL(abs).href, type: 1 },
    ]);
    if (this.isNotistWatchTriggerPath(relPath, "created")) {
      void this.refreshNotistWatchedDirs(root, this.watchEpoch);
    }
  }

  async createDirectory(relPath: string): Promise<void> {
    this.assertWritable();
    this.assertAllowedRelPath(relPath);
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
    this.assertWritable();
    this.assertAllowedRelPath(oldRelPath);
    this.assertAllowedRelPath(newRelPath);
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
    this.invalidateFileIndexCache();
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
    this.assertWritable();
    this.assertAllowedRelPath(relPath);
    const root = this.requireRoot();
    const abs = await resolveInsideRoot(root, relPath);
    this.watcher.recordSelfMutation(relPath);
    if (this.trashFn) {
      try {
        await this.trashFn(abs);
      } catch {
        await rm(abs, { recursive: true });
      }
    } else {
      await rm(abs, { recursive: true });
    }
    this.invalidateFileIndexCache();
    this.lspManager?.notifyWatchedFilesChanged([
      { uri: pathToFileURL(abs).href, type: 3 },
    ]);
    if (this.isNotistWatchTriggerPath(relPath, "deleted")) {
      void this.refreshNotistWatchedDirs(root, this.watchEpoch);
    }
  }

  dispose(): void {
    this.stopWatcher();
    this.invalidateFileIndexCache();
    this.abortAllActiveSearches();
  }
}

export interface WorkspaceAssetRequestOptions {
  extraHeaders?: Record<string, string>;
}

/**
 * Pure Web Request/Response asset handler shared between Electron's
 * `celestite-file://workspace/*` protocol and the headless HTTP server's
 * `/api/files/*` route.
 *
 * Supports:
 * - `_notist/rev/<rev>/...` revision prefix stripping
 * - `_notist/pkgs/<slug>/...` PublishPlan-authorized package asset proxying
 * - Full HTTP 206 Range streaming and HEAD requests
 * - Strict vault root containment & sensitive-path blocking
 */
export async function handleWorkspaceAssetRequest(
  service: Pick<
    WorkspaceCore,
    "readNotistPackageAsset" | "resolveWorkspaceFile"
  >,
  rawPathname: string,
  method: string,
  rangeHeader: string | null,
  options: WorkspaceAssetRequestOptions = {},
): Promise<Response> {
  const extraHeaders = options.extraHeaders ?? {};
  const upperMethod = method.toUpperCase();

  if (upperMethod === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: extraHeaders,
    });
  }

  if (upperMethod !== "GET" && upperMethod !== "HEAD") {
    return new Response("Method Not Allowed", {
      status: 405,
      headers: {
        Allow: "GET, HEAD, OPTIONS",
        ...extraHeaders,
      },
    });
  }

  const trimmedRaw = rawPathname.replace(/^\/+/, "");
  const effectiveRawPath = stripNotistRevisionPrefix(trimmedRaw);
  if (!effectiveRawPath) {
    return new Response("Not found", { status: 404, headers: extraHeaders });
  }

  let effectiveRelPath: string;
  try {
    effectiveRelPath = effectiveRawPath
      .split("/")
      .map((seg) => decodeURIComponent(seg))
      .join("/");
  } catch {
    return new Response("Bad Request", { status: 400, headers: extraHeaders });
  }

  if (isNotistPackageAssetPath(effectiveRelPath)) {
    const asset = await service.readNotistPackageAsset(effectiveRawPath);
    if (!asset) {
      return new Response("Not found", { status: 404, headers: extraHeaders });
    }
    return buildBufferResponse(
      asset.bytes,
      asset.mimeType,
      upperMethod,
      rangeHeader,
      extraHeaders,
    );
  }

  let absPath: string;
  try {
    absPath = await service.resolveWorkspaceFile(effectiveRelPath);
  } catch (err) {
    if (err instanceof ForbiddenPathError) {
      return new Response("Forbidden", { status: 403, headers: extraHeaders });
    }
    return new Response("Not found", { status: 404, headers: extraHeaders });
  }

  return streamLocalFileResponse(
    absPath,
    upperMethod,
    rangeHeader,
    extraHeaders,
  );
}

/**
 * Streams a validated local file with full HTTP HEAD and 206 Range support.
 */
export async function streamLocalFileResponse(
  absPath: string,
  method: string,
  rangeHeader: string | null,
  extraHeaders: Record<string, string> = {},
): Promise<Response> {
  let info;
  try {
    info = await stat(absPath);
  } catch {
    return new Response("Not found", { status: 404, headers: extraHeaders });
  }
  if (!info.isFile()) {
    return new Response("Not found", { status: 404, headers: extraHeaders });
  }

  const totalSize = info.size;
  const contentType = getMimeType(absPath);
  const etag = `W/"${totalSize}-${Math.trunc(info.mtimeMs)}"`;

  if (method.toUpperCase() === "HEAD") {
    return new Response(null, {
      status: 200,
      headers: {
        "Content-Type": contentType,
        "Content-Length": String(totalSize),
        "Accept-Ranges": "bytes",
        "Cache-Control": "no-store",
        ETag: etag,
        ...extraHeaders,
      },
    });
  }

  if (rangeHeader) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
    if (!match) {
      return new Response("Range Not Satisfiable", {
        status: 416,
        headers: {
          "Content-Range": `bytes */${totalSize}`,
          ...extraHeaders,
        },
      });
    }

    const hasStart = Boolean(match[1]);
    const hasEnd = Boolean(match[2]);
    let start: number;
    let end: number;

    if (!hasStart && hasEnd) {
      // Suffix byte range: bytes=-N
      const suffixLen = Number.parseInt(match[2]!, 10);
      if (Number.isNaN(suffixLen) || suffixLen <= 0 || totalSize === 0) {
        return new Response("Range Not Satisfiable", {
          status: 416,
          headers: {
            "Content-Range": `bytes */${totalSize}`,
            ...extraHeaders,
          },
        });
      }
      start = Math.max(0, totalSize - suffixLen);
      end = totalSize - 1;
    } else {
      start = hasStart ? Number.parseInt(match[1]!, 10) : 0;
      end = hasEnd
        ? Math.min(Number.parseInt(match[2]!, 10), totalSize - 1)
        : totalSize - 1;
    }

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
          ...extraHeaders,
        },
      });
    }

    const chunkLength = end - start + 1;
    const nodeStream = createReadStream(absPath, { start, end });
    const webStream = Readable.toWeb(nodeStream) as ReadableStream<Uint8Array>;

    return new Response(webStream, {
      status: 206,
      headers: {
        "Content-Type": contentType,
        "Content-Length": String(chunkLength),
        "Content-Range": `bytes ${start}-${end}/${totalSize}`,
        "Accept-Ranges": "bytes",
        "Cache-Control": "no-store",
        ETag: etag,
        ...extraHeaders,
      },
    });
  }

  const nodeStream = createReadStream(absPath);
  const webStream = Readable.toWeb(nodeStream) as ReadableStream<Uint8Array>;

  return new Response(webStream, {
    status: 200,
    headers: {
      "Content-Type": contentType,
      "Content-Length": String(totalSize),
      "Accept-Ranges": "bytes",
      "Cache-Control": "no-store",
      ETag: etag,
      ...extraHeaders,
    },
  });
}
