import type { TransportMode } from "../../../shared/capabilities";
import { getFileExtension, noteExtensions } from "../../../shared/languages";
import {
  AUDIO_EXTENSIONS,
  CSV_EXTENSIONS,
  EML_EXTENSIONS,
  IMAGE_EXTENSIONS,
  isBinaryMediaFile,
  OFFICE_EXTENSIONS,
  PDF_EXTENSIONS,
  VIDEO_EXTENSIONS,
} from "../editors/extensions";
import { slugifyHeadingId } from "../notist/documentHost";
import type { RenderedHeading } from "../notist/types";
import {
  fuzzyFilterFilePaths,
  type FuzzyFileMatch,
} from "../search/searchModel";

export { fuzzyFilterFilePaths, type FuzzyFileMatch };

export type ShellMode = "reader" | "workbench";

export type ReaderFontSize = "sm" | "md" | "lg";

export type ReaderThemeMode = "system" | "light" | "dark";

export interface ReaderPreferences {
  theme: ReaderThemeMode;
  fontSize: ReaderFontSize;
}

export interface RecentReadEntry {
  path: string;
  name: string;
  visitedAt: number;
}

export type MobileDocumentKind =
  | "notist"
  | "pdf"
  | "office"
  | "image"
  | "video"
  | "audio"
  | "eml"
  | "csv"
  | "code"
  | "unsupported";

export const READER_FONT_SIZE_PX: Record<ReaderFontSize, number> = {
  sm: 14.5,
  md: 16,
  lg: 18,
};

const READER_PREFS_KEY = "celestite.mobile.prefs.v1";
const RECENT_READS_PREFIX = "celestite.mobile.recent.v1:";
const MOBILE_FILE_VIEWS_PREFIX = "celestite.mobile.views.v1:";
const MOBILE_PACKAGE_VIEW_PREFIX = "notist-pkg-view:";
const MAX_RECENT_READS = 20;
const MAX_MOBILE_FILE_VIEWS = 200;

const NOTIST_DOC_EXTENSIONS = new Set<string>(noteExtensions);
const PDF_EXT_SET = new Set<string>(PDF_EXTENSIONS);
const OFFICE_EXT_SET = new Set<string>(OFFICE_EXTENSIONS);
const IMAGE_EXT_SET = new Set<string>(IMAGE_EXTENSIONS);
const VIDEO_EXT_SET = new Set<string>(VIDEO_EXTENSIONS);
const AUDIO_EXT_SET = new Set<string>(AUDIO_EXTENSIONS);
const EML_EXT_SET = new Set<string>(EML_EXTENSIONS);
const CSV_EXT_SET = new Set<string>(CSV_EXTENSIONS);

/**
 * Resolves whether the app should boot into the lightweight Mobile Reader shell
 * or the full Desktop Workbench.
 *
 * - Electron desktop defaults to `"workbench"`, unless `?mode=reader` is explicitly passed.
 * - Web mode honors `?mode=reader` / `?mode=workbench`, falling back to
 *   `matchMedia("(max-width: 768px)")`.
 */
export function resolveShellMode(options: {
  transportMode: TransportMode;
  search?: string;
  matchesMobileWidth?: boolean;
}): ShellMode {
  const params = new URLSearchParams(options.search ?? "");
  const explicit = params.get("mode")?.trim().toLowerCase();
  if (explicit === "reader") return "reader";
  if (explicit === "workbench") return "workbench";

  if (options.transportMode !== "web") {
    return "workbench";
  }

  return options.matchesMobileWidth ? "reader" : "workbench";
}

export function buildShellModeUrl(
  currentHref: string,
  nextMode: ShellMode,
): string {
  const url = new URL(currentHref, "http://localhost");
  url.searchParams.set("mode", nextMode);
  return `${url.pathname}${url.search}${url.hash}`;
}

export function parseReaderLocation(
  search: string,
  hash = "",
): { path: string | null; anchor: string | null } {
  const params = new URLSearchParams(search);
  const rawPath = params.get("path")?.trim() ?? "";
  const normalized = normalizeReaderRelPath(rawPath);
  const rawHash = hash.replace(/^#/, "").trim();
  let anchor: string | null = null;
  if (rawHash) {
    try {
      anchor = decodeURIComponent(rawHash);
    } catch {
      anchor = rawHash;
    }
  }
  return {
    path: normalized || null,
    anchor,
  };
}

export function buildReaderUrl(
  currentHref: string,
  relPath: string | null,
  anchor?: string | null,
): string {
  const url = new URL(currentHref, "http://localhost");
  if (relPath) {
    url.searchParams.set("path", normalizeReaderRelPath(relPath));
  } else {
    url.searchParams.delete("path");
  }
  url.hash = anchor ? `#${encodeURIComponent(anchor)}` : "";
  return `${url.pathname}${url.search}${url.hash}`;
}

export function normalizeReaderRelPath(rawPath: string): string {
  const parts: string[] = [];
  for (const seg of rawPath.replace(/\\/g, "/").split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (parts.length > 0) parts.pop();
      continue;
    }
    parts.push(seg);
  }
  return parts.join("/");
}

export function getFileBaseName(relPath: string): string {
  const clean = normalizeReaderRelPath(relPath);
  const idx = clean.lastIndexOf("/");
  return idx >= 0 ? clean.slice(idx + 1) : clean;
}

export function getParentDir(relPath: string): string {
  const clean = normalizeReaderRelPath(relPath);
  const idx = clean.lastIndexOf("/");
  return idx > 0 ? clean.slice(0, idx) : "";
}

export function classifyMobileDocumentKind(
  relPath: string,
): MobileDocumentKind {
  const ext = getFileExtension(relPath);
  if (NOTIST_DOC_EXTENSIONS.has(ext)) return "notist";
  if (PDF_EXT_SET.has(ext)) return "pdf";
  if (OFFICE_EXT_SET.has(ext)) return "office";
  if (IMAGE_EXT_SET.has(ext)) return "image";
  if (VIDEO_EXT_SET.has(ext)) return "video";
  if (AUDIO_EXT_SET.has(ext)) return "audio";
  if (EML_EXT_SET.has(ext)) return "eml";
  if (CSV_EXT_SET.has(ext)) return "csv";
  if (isBinaryMediaFile(relPath)) return "unsupported";
  return "code";
}

/**
 * Returns true if the document kind is a plain-text / note / code file suitable
 * for direct editing in the lightweight native `<textarea>` mobile editor.
 */
export function isMobileEditableDocumentKind(
  kind: MobileDocumentKind | null,
): boolean {
  return kind === "notist" || kind === "code" || kind === "csv";
}

export function readReaderPreferences(): ReaderPreferences {
  const defaults: ReaderPreferences = { theme: "system", fontSize: "md" };
  if (typeof localStorage === "undefined") return defaults;
  try {
    const raw = localStorage.getItem(READER_PREFS_KEY);
    if (!raw) return defaults;
    const parsed = JSON.parse(raw) as Partial<ReaderPreferences>;
    const theme: ReaderThemeMode =
      parsed.theme === "light" ||
      parsed.theme === "dark" ||
      parsed.theme === "system"
        ? parsed.theme
        : "system";
    const fontSize: ReaderFontSize =
      parsed.fontSize === "sm" ||
      parsed.fontSize === "md" ||
      parsed.fontSize === "lg"
        ? parsed.fontSize
        : "md";
    return { theme, fontSize };
  } catch {
    return defaults;
  }
}

export function writeReaderPreferences(prefs: ReaderPreferences): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(READER_PREFS_KEY, JSON.stringify(prefs));
  } catch {
    // Ignore storage quota errors
  }
}

export function readRecentReads(vaultKey: string): RecentReadEntry[] {
  if (typeof localStorage === "undefined" || !vaultKey) return [];
  try {
    const raw = localStorage.getItem(`${RECENT_READS_PREFIX}${vaultKey}`);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (item): item is RecentReadEntry =>
          Boolean(item) &&
          typeof item.path === "string" &&
          item.path.length > 0 &&
          typeof item.name === "string" &&
          typeof item.visitedAt === "number",
      )
      .slice(0, MAX_RECENT_READS);
  } catch {
    return [];
  }
}

export function recordRecentRead(
  vaultKey: string,
  relPath: string,
  now = Date.now(),
): RecentReadEntry[] {
  const clean = normalizeReaderRelPath(relPath);
  if (!clean) return readRecentReads(vaultKey);
  const existing = readRecentReads(vaultKey).filter(
    (entry) => entry.path !== clean,
  );
  const next: RecentReadEntry[] = [
    { path: clean, name: getFileBaseName(clean), visitedAt: now },
    ...existing,
  ].slice(0, MAX_RECENT_READS);
  if (typeof localStorage !== "undefined" && vaultKey) {
    try {
      localStorage.setItem(
        `${RECENT_READS_PREFIX}${vaultKey}`,
        JSON.stringify(next),
      );
    } catch {
      // Ignore quota errors
    }
  }
  return next;
}

function writeRecentReadsList(
  vaultKey: string,
  entries: RecentReadEntry[],
): RecentReadEntry[] {
  const bounded = entries.slice(0, MAX_RECENT_READS);
  if (typeof localStorage !== "undefined" && vaultKey) {
    try {
      localStorage.setItem(
        `${RECENT_READS_PREFIX}${vaultKey}`,
        JSON.stringify(bounded),
      );
    } catch {
      // Ignore quota errors
    }
  }
  return bounded;
}

export function removeRecentReadsByPrefix(
  vaultKey: string,
  deletedPath: string,
): RecentReadEntry[] {
  const clean = normalizeReaderRelPath(deletedPath);
  if (!clean) return readRecentReads(vaultKey);
  const prefix = `${clean}/`;
  const next = readRecentReads(vaultKey).filter(
    (entry) => entry.path !== clean && !entry.path.startsWith(prefix),
  );
  return writeRecentReadsList(vaultKey, next);
}

export function renameRecentReadsByPrefix(
  vaultKey: string,
  oldPath: string,
  newPath: string,
): RecentReadEntry[] {
  const cleanOld = normalizeReaderRelPath(oldPath);
  const cleanNew = normalizeReaderRelPath(newPath);
  if (!cleanOld || !cleanNew || cleanOld === cleanNew) {
    return readRecentReads(vaultKey);
  }
  const prefix = `${cleanOld}/`;
  const seen = new Set<string>();
  const next: RecentReadEntry[] = [];
  for (const entry of readRecentReads(vaultKey)) {
    const mappedPath =
      entry.path === cleanOld
        ? cleanNew
        : entry.path.startsWith(prefix)
          ? `${cleanNew}${entry.path.slice(cleanOld.length)}`
          : entry.path;
    if (seen.has(mappedPath)) continue;
    seen.add(mappedPath);
    next.push({
      ...entry,
      path: mappedPath,
      name: getFileBaseName(mappedPath),
    });
  }
  return writeRecentReadsList(vaultKey, next);
}

function isValidMobilePackageViewId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.startsWith(MOBILE_PACKAGE_VIEW_PREFIX) &&
    value.length > MOBILE_PACKAGE_VIEW_PREFIX.length
  );
}

function writeMobileFileViewsMap(
  vaultKey: string,
  views: Record<string, string>,
): Record<string, string> {
  const entries = Object.entries(views);
  const bounded =
    entries.length > MAX_MOBILE_FILE_VIEWS
      ? Object.fromEntries(entries.slice(-MAX_MOBILE_FILE_VIEWS))
      : views;
  if (typeof localStorage !== "undefined" && vaultKey) {
    try {
      const storageKey = `${MOBILE_FILE_VIEWS_PREFIX}${vaultKey}`;
      if (Object.keys(bounded).length === 0) {
        localStorage.removeItem(storageKey);
      } else {
        localStorage.setItem(storageKey, JSON.stringify(bounded));
      }
    } catch {
      // Ignore quota errors
    }
  }
  return bounded;
}

export function readMobileFileViews(vaultKey: string): Record<string, string> {
  if (typeof localStorage === "undefined" || !vaultKey) return {};
  try {
    const raw = localStorage.getItem(`${MOBILE_FILE_VIEWS_PREFIX}${vaultKey}`);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }
    const ordered = new Map<string, string>();
    for (const [rawPath, rawViewId] of Object.entries(
      parsed as Record<string, unknown>,
    )) {
      const cleanPath = normalizeReaderRelPath(rawPath);
      if (!cleanPath || !isValidMobilePackageViewId(rawViewId)) continue;
      ordered.delete(cleanPath);
      ordered.set(cleanPath, rawViewId);
    }
    const entries = Array.from(ordered.entries());
    const bounded =
      entries.length > MAX_MOBILE_FILE_VIEWS
        ? entries.slice(-MAX_MOBILE_FILE_VIEWS)
        : entries;
    return Object.fromEntries(bounded);
  } catch {
    return {};
  }
}

export function setMobileFileView(
  vaultKey: string,
  relPath: string,
  viewId: string,
): Record<string, string> {
  const clean = normalizeReaderRelPath(relPath);
  const current = readMobileFileViews(vaultKey);
  if (!clean) return current;

  if (viewId === "reader" || !isValidMobilePackageViewId(viewId)) {
    if (!(clean in current)) return current;
    const next = { ...current };
    delete next[clean];
    return writeMobileFileViewsMap(vaultKey, next);
  }

  const next: Record<string, string> = {};
  for (const [k, v] of Object.entries(current)) {
    if (k === clean) continue;
    next[k] = v;
  }
  next[clean] = viewId;
  return writeMobileFileViewsMap(vaultKey, next);
}

export function removeMobileFileViewsByPrefix(
  vaultKey: string,
  deletedPath: string,
): Record<string, string> {
  const clean = normalizeReaderRelPath(deletedPath);
  const current = readMobileFileViews(vaultKey);
  if (!clean) return current;
  const prefix = `${clean}/`;
  let changed = false;
  const next: Record<string, string> = {};
  for (const [k, v] of Object.entries(current)) {
    if (k === clean || k.startsWith(prefix)) {
      changed = true;
      continue;
    }
    next[k] = v;
  }
  return changed ? writeMobileFileViewsMap(vaultKey, next) : current;
}

export function renameMobileFileViewsByPrefix(
  vaultKey: string,
  oldPath: string,
  newPath: string,
): Record<string, string> {
  const cleanOld = normalizeReaderRelPath(oldPath);
  const cleanNew = normalizeReaderRelPath(newPath);
  const current = readMobileFileViews(vaultKey);
  if (!cleanOld || !cleanNew || cleanOld === cleanNew) {
    return current;
  }
  const prefix = `${cleanOld}/`;
  let changed = false;
  const ordered = new Map<string, string>();
  for (const [k, v] of Object.entries(current)) {
    const mappedPath =
      k === cleanOld
        ? cleanNew
        : k.startsWith(prefix)
          ? `${cleanNew}${k.slice(cleanOld.length)}`
          : k;
    if (mappedPath !== k) {
      changed = true;
      if (classifyMobileDocumentKind(mappedPath) !== "notist") {
        continue;
      }
    }
    ordered.delete(mappedPath);
    ordered.set(mappedPath, v);
  }
  return changed
    ? writeMobileFileViewsMap(vaultKey, Object.fromEntries(ordered))
    : current;
}

/**
 * Extracts Markdown headings for outline fallback when Notist rendering is
 * unavailable or fails for a single document.
 */
export function extractMarkdownHeadings(source: string): RenderedHeading[] {
  const headings: RenderedHeading[] = [];
  const usedIds = new Map<string, number>();
  const lines = source.split(/\r?\n/);
  let inFence = false;
  let fenceChar = "";

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const fenceMatch = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (fenceMatch) {
      const ch = fenceMatch[1]![0]!;
      if (!inFence) {
        inFence = true;
        fenceChar = ch;
      } else if (ch === fenceChar) {
        inFence = false;
        fenceChar = "";
      }
      continue;
    }
    if (inFence) continue;

    const match = /^ {0,3}(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    if (!match) continue;
    const level = match[1]!.length;
    const text = match[2]!
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
      .replace(/[`*_~]/g, "")
      .trim();
    if (!text) continue;

    const baseId = slugifyHeadingId(text) || `heading-${i + 1}`;
    const seen = usedIds.get(baseId) ?? 0;
    usedIds.set(baseId, seen + 1);
    const id = seen === 0 ? baseId : `${baseId}-${seen}`;
    headings.push({ level, id, text, line: i + 1 });
  }

  return headings;
}

export type ResolvedMobileLink =
  | { kind: "external"; href: string }
  | { kind: "hash"; id: string }
  | { kind: "file"; relPath: string; anchor?: string }
  | { kind: "ignore" };

const WIKILINK_EXTENSIONS = ["md", "not", "nmd", "notmd", "markdown"];

/**
 * Resolves relative links, root-relative links, `#anchors`, external URLs,
 * and Obsidian/Notist `[[wikilink]]` targets against the Vault file index.
 */
export function resolveMobileLinkTarget(
  rawTarget: string,
  currentRelPath: string,
  allFiles: readonly string[],
): ResolvedMobileLink {
  let target = rawTarget.trim();
  if (!target || /[\0-\x1f\x7f]/.test(target)) {
    return { kind: "ignore" };
  }

  // Strip surrounding [[...]] if passed directly
  if (target.startsWith("[[") && target.endsWith("]]")) {
    target = target.slice(2, -2).trim();
    const pipeIdx = target.indexOf("|");
    if (pipeIdx >= 0) target = target.slice(0, pipeIdx).trim();
  }

  if (target.startsWith("#")) {
    const id = target.slice(1).trim();
    return id ? { kind: "hash", id } : { kind: "ignore" };
  }

  if (target.startsWith("//")) {
    try {
      return { kind: "external", href: new URL(`https:${target}`).href };
    } catch {
      return { kind: "ignore" };
    }
  }

  if (/^(?:https?:\/\/|mailto:|tel:)/i.test(target)) {
    try {
      return { kind: "external", href: new URL(target).href };
    } catch {
      return { kind: "ignore" };
    }
  }

  if (/^[a-z][a-z0-9+.-]*:/i.test(target)) {
    return { kind: "ignore" };
  }

  const hashIdx = target.indexOf("#");
  const beforeHash = hashIdx >= 0 ? target.slice(0, hashIdx) : target;
  const rawAnchor = hashIdx >= 0 ? target.slice(hashIdx + 1) : "";
  const queryIdx = beforeHash.indexOf("?");
  const rawPath = queryIdx >= 0 ? beforeHash.slice(0, queryIdx) : beforeHash;

  let decodedPath = rawPath;
  let decodedAnchor = rawAnchor;
  try {
    decodedPath = decodeURIComponent(rawPath);
    decodedAnchor = rawAnchor ? decodeURIComponent(rawAnchor) : "";
  } catch {
    return { kind: "ignore" };
  }

  if (!decodedPath) {
    return decodedAnchor
      ? { kind: "hash", id: decodedAnchor }
      : { kind: "ignore" };
  }

  const baseDir = getParentDir(currentRelPath);
  const directPath = decodedPath.startsWith("/")
    ? normalizeReaderRelPath(decodedPath.slice(1))
    : normalizeReaderRelPath(
        baseDir ? `${baseDir}/${decodedPath}` : decodedPath,
      );

  const fileSet = new Set(allFiles);
  const tryWithExtensions = (candidate: string): string | null => {
    if (!candidate) return null;
    if (fileSet.has(candidate)) return candidate;
    const base = getFileBaseName(candidate);
    if (!base.includes(".")) {
      for (const ext of WIKILINK_EXTENSIONS) {
        const withExt = `${candidate}.${ext}`;
        if (fileSet.has(withExt)) return withExt;
      }
    }
    return null;
  };

  // 1. Direct relative / root-relative match
  const directHit = tryWithExtensions(directPath);
  if (directHit) {
    return {
      kind: "file",
      relPath: directHit,
      ...(decodedAnchor ? { anchor: decodedAnchor } : {}),
    };
  }

  // 2. Vault-root match for bare/non-dotted paths (e.g. `scopes/default/foo`)
  if (
    !decodedPath.startsWith("./") &&
    !decodedPath.startsWith("../") &&
    !decodedPath.startsWith("/")
  ) {
    const rootCandidate = normalizeReaderRelPath(decodedPath);
    const rootHit = tryWithExtensions(rootCandidate);
    if (rootHit) {
      return {
        kind: "file",
        relPath: rootHit,
        ...(decodedAnchor ? { anchor: decodedAnchor } : {}),
      };
    }

    // 3. Suffix / basename wikilink match across vault index
    const lowerCandidates = new Set<string>([
      rootCandidate.toLowerCase(),
      ...WIKILINK_EXTENSIONS.map(
        (ext) => `${rootCandidate.toLowerCase()}.${ext}`,
      ),
    ]);
    const suffixMatches = allFiles.filter((file) => {
      const lower = file.toLowerCase();
      for (const cand of lowerCandidates) {
        if (lower === cand || lower.endsWith(`/${cand}`)) return true;
      }
      return false;
    });
    if (suffixMatches.length > 0) {
      // Prefer file in same directory or sharing longest prefix with currentRelPath
      suffixMatches.sort((a, b) => {
        const aSame = getParentDir(a) === baseDir ? 1 : 0;
        const bSame = getParentDir(b) === baseDir ? 1 : 0;
        if (aSame !== bSame) return bSame - aSame;
        return a.length - b.length || a.localeCompare(b);
      });
      return {
        kind: "file",
        relPath: suffixMatches[0]!,
        ...(decodedAnchor ? { anchor: decodedAnchor } : {}),
      };
    }
  }

  // Fallback to direct normalized path if index wasn't loaded yet
  if (directPath) {
    return {
      kind: "file",
      relPath: directPath,
      ...(decodedAnchor ? { anchor: decodedAnchor } : {}),
    };
  }
  return { kind: "ignore" };
}
