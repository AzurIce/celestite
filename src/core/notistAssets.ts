import { createHash } from "node:crypto";
import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { IGNORED_WATCH_SEGMENTS, normalizeWatchRelPath } from "./fileWatch";

export const NOTIST_PACKAGE_ASSET_PREFIX = "_notist/pkgs/";
export const NOTIST_REVISION_PREFIX = "_notist/rev/";
export const NOTIST_EXTERNAL_WATCH_PREFIX = "_notist/external/";
export const MAX_NOTIST_WATCH_DIRS = 128;

const NOTIST_REVISION_PATH_RE = /^_notist\/rev\/([A-Za-z0-9_-]+)\/(.+)$/;

export interface NotistPackageAssetResponse {
  assetPath: string;
  mimeType: string;
  encoding: string;
  content: string;
}

function hasSafePathnameSegments(pathname: string): boolean {
  const segments = pathname.split("/");
  for (const rawSeg of segments) {
    if (!rawSeg) return false;
    let decoded: string;
    try {
      decoded = decodeURIComponent(rawSeg);
    } catch {
      return false;
    }
    if (
      !decoded ||
      decoded === "." ||
      decoded === ".." ||
      decoded.includes("/") ||
      decoded.includes("\\") ||
      decoded.includes("\0")
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Strips a leading `_notist/rev/<rev>/` revision prefix used to isolate V8 ES
 * module graphs and relative `import.meta.url` resolutions per reload revision.
 *
 * - Valid revisioned paths return the inner path without leading slash.
 * - Malformed `_notist/rev/...` paths (invalid rev token, missing inner path,
 *   nested revision prefixes, traversal, query/hash, backslash, NUL) return `null`.
 * - Non-revisioned paths are returned trimmed (without leading slash), rejecting
 *   only raw query/hash/backslash/NUL control characters.
 */
export function stripNotistRevisionPrefix(rawPathname: string): string | null {
  const trimmed = rawPathname.trim().replace(/^\/+/, "");
  if (
    !trimmed ||
    trimmed.includes("?") ||
    trimmed.includes("#") ||
    trimmed.includes("\0") ||
    trimmed.includes("\\")
  ) {
    return null;
  }

  if (trimmed === "_notist/rev" || trimmed.startsWith(NOTIST_REVISION_PREFIX)) {
    const match = NOTIST_REVISION_PATH_RE.exec(trimmed);
    if (!match) return null;
    const inner = match[2];
    if (
      !inner ||
      inner.startsWith("/") ||
      inner === "_notist/rev" ||
      inner.startsWith(NOTIST_REVISION_PREFIX) ||
      !hasSafePathnameSegments(inner)
    ) {
      return null;
    }
    return inner;
  }

  return trimmed;
}

/**
 * Returns true if a decoded workspace-relative path targets the virtual
 * Notist package asset mount (`_notist/pkgs/...`).
 */
export function isNotistPackageAssetPath(relPath: string): boolean {
  const clean = relPath.replace(/^\/+/, "");
  return clean.startsWith(NOTIST_PACKAGE_ASSET_PREFIX);
}

/**
 * Validates and normalizes a URL pathname targeting `_notist/pkgs/<slug>/<file...>`.
 * Rejects traversal segments (`..`, `.`), backslashes, NUL bytes, query/hash
 * fragments, and incomplete mount paths before forwarding to `notist/readPackageAsset`.
 * Returns a clean percent-encoded relative path without a leading slash.
 */
export function normalizeNotistPackageAssetPath(
  rawPathname: string,
): string | null {
  const trimmed = rawPathname.trim().replace(/^\/+/, "");
  if (
    !trimmed ||
    trimmed.includes("?") ||
    trimmed.includes("#") ||
    trimmed.includes("\0") ||
    trimmed.includes("\\")
  ) {
    return null;
  }

  const rawSegments = trimmed.split("/");
  const decodedSegments: string[] = [];
  for (const rawSeg of rawSegments) {
    if (!rawSeg) return null;
    let decoded: string;
    try {
      decoded = decodeURIComponent(rawSeg);
    } catch {
      return null;
    }
    if (
      !decoded ||
      decoded === "." ||
      decoded === ".." ||
      decoded.includes("/") ||
      decoded.includes("\\") ||
      decoded.includes("\0")
    ) {
      return null;
    }
    decodedSegments.push(decoded);
  }

  if (
    decodedSegments.length < 4 ||
    decodedSegments[0] !== "_notist" ||
    decodedSegments[1] !== "pkgs"
  ) {
    return null;
  }

  return decodedSegments.map((seg) => encodeURIComponent(seg)).join("/");
}

/**
 * Decodes a `notist/readPackageAsset` JSON-RPC response into raw bytes + MIME type.
 */
export function decodeNotistPackageAsset(
  raw: unknown,
  fallbackMimeType = "application/octet-stream",
): { bytes: Buffer; mimeType: string } | null {
  if (!raw || typeof raw !== "object") return null;
  const rec = raw as Partial<NotistPackageAssetResponse>;
  if (typeof rec.content !== "string") return null;
  if (rec.encoding !== undefined && rec.encoding !== "base64") return null;

  const bytes = Buffer.from(rec.content, "base64");
  const serverMime =
    typeof rec.mimeType === "string" ? rec.mimeType.trim() : "";
  const mimeType =
    serverMime && serverMime !== "application/octet-stream"
      ? serverMime
      : fallbackMimeType || serverMime || "application/octet-stream";

  return { bytes, mimeType };
}

/**
 * Builds an HTTP Response for an in-memory buffer with HEAD and Range support
 * matching the `celestite-file://workspace/...` media protocol contract.
 */
export function buildBufferResponse(
  bytes: Buffer,
  contentType: string,
  method: string,
  rangeHeader: string | null,
  corsHeaders: Record<string, string>,
): Response {
  const totalSize = bytes.byteLength;
  const etag = `W/"${totalSize}-${createHash("sha256").update(bytes).digest("hex").slice(0, 16)}"`;

  if (method === "HEAD") {
    return new Response(null, {
      status: 200,
      headers: {
        "Content-Type": contentType,
        "Content-Length": String(totalSize),
        "Accept-Ranges": "bytes",
        "Cache-Control": "no-store",
        ETag: etag,
        ...corsHeaders,
      },
    });
  }

  if (rangeHeader) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
    if (!match || totalSize === 0) {
      return new Response("Range Not Satisfiable", {
        status: 416,
        headers: {
          "Content-Range": `bytes */${totalSize}`,
          ...corsHeaders,
        },
      });
    }

    const hasStart = Boolean(match[1]);
    const hasEnd = Boolean(match[2]);
    let start: number;
    let end: number;

    if (!hasStart && hasEnd) {
      const suffixLen = Number.parseInt(match[2]!, 10);
      if (Number.isNaN(suffixLen) || suffixLen <= 0) {
        return new Response("Range Not Satisfiable", {
          status: 416,
          headers: {
            "Content-Range": `bytes */${totalSize}`,
            ...corsHeaders,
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
          ...corsHeaders,
        },
      });
    }

    const slice = bytes.subarray(start, end + 1);
    return new Response(new Uint8Array(slice), {
      status: 206,
      headers: {
        "Content-Type": contentType,
        "Content-Length": String(slice.byteLength),
        "Content-Range": `bytes ${start}-${end}/${totalSize}`,
        "Accept-Ranges": "bytes",
        "Cache-Control": "no-store",
        ETag: etag,
        ...corsHeaders,
      },
    });
  }

  return new Response(new Uint8Array(bytes), {
    status: 200,
    headers: {
      "Content-Type": contentType,
      "Content-Length": String(totalSize),
      "Accept-Ranges": "bytes",
      "Cache-Control": "no-store",
      ETag: etag,
      ...corsHeaders,
    },
  });
}

function stripTomlComment(line: string): string {
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (quote === '"' && ch === "\\") {
        i += 1;
        continue;
      }
      if (ch === quote) {
        quote = null;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "#") {
      return line.slice(0, i);
    }
  }
  return line;
}

function parseTomlStringLiteral(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed.length < 2) return null;
  if (trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1);
  }
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    const inner = trimmed.slice(1, -1);
    return inner.replace(/\\(["\\ntr])/g, (_m, esc: string) => {
      switch (esc) {
        case '"':
          return '"';
        case "\\":
          return "\\";
        case "n":
          return "\n";
        case "t":
          return "\t";
        case "r":
          return "\r";
        default:
          return esc;
      }
    });
  }
  return null;
}

function findUnquotedChar(
  text: string,
  target: string,
  startIndex = 0,
): number {
  let quote: '"' | "'" | null = null;
  for (let i = startIndex; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (quote === '"' && ch === "\\") {
        i += 1;
        continue;
      }
      if (ch === quote) {
        quote = null;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === target) {
      return i;
    }
  }
  return -1;
}

function extractTomlStringArray(arrayBody: string): string[] {
  const items: string[] = [];
  let i = 0;
  while (i < arrayBody.length) {
    const ch = arrayBody[i];
    if (ch === '"' || ch === "'") {
      const quote = ch;
      const start = i;
      i += 1;
      while (i < arrayBody.length) {
        if (quote === '"' && arrayBody[i] === "\\") {
          i += 2;
          continue;
        }
        if (arrayBody[i] === quote) {
          i += 1;
          break;
        }
        i += 1;
      }
      const parsed = parseTomlStringLiteral(arrayBody.slice(start, i));
      if (parsed !== null) {
        items.push(parsed);
      }
      continue;
    }
    i += 1;
  }
  return items;
}

function extractInlineTablePath(tableBody: string): string | null {
  const re =
    /(?:^|[{,\s])path\s*=\s*("(?:[^"\\]|\\.)*"|'[^']*')(?=\s*(?:[,}]|$))/;
  const match = re.exec(tableBody);
  if (!match) return null;
  return parseTomlStringLiteral(match[1]);
}

function isDependencySubtableHeader(header: string): boolean {
  if (!header.startsWith("dependencies.")) return false;
  const rest = header.slice("dependencies.".length).trim();
  return rest.length > 0;
}

export interface ParsedNotistManifest {
  workspaceMembers: string[];
  localDepPaths: string[];
  componentPaths: string[];
}

/**
 * Lightweight parser for `Notist.toml` that extracts:
 * - `[workspace]` `members = [...]`
 * - `[dependencies]` / `[dependencies.<name>]` local `path` dependencies
 * - `[[component]]` `entry` / `path` / `dir` paths
 * Ignores git/registry dependencies, comments, and unrelated sections.
 */
export function parseNotistManifest(tomlContent: string): ParsedNotistManifest {
  const workspaceMembers: string[] = [];
  const localDepPaths: string[] = [];
  const componentPaths: string[] = [];
  const seenMembers = new Set<string>();
  const seenDeps = new Set<string>();
  const seenComponents = new Set<string>();

  const addUnique = (
    target: string[],
    seen: Set<string>,
    raw: string | null,
  ) => {
    if (!raw) return;
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    target.push(trimmed);
  };

  let section:
    "none" | "workspace" | "dependencies" | "dep-subtable" | "component" =
    "none";
  let pendingInline: string | null = null;
  let pendingMembersArray: string | null = null;

  for (const rawLine of tomlContent.split(/\r?\n/)) {
    const line = stripTomlComment(rawLine).trim();
    if (!line) continue;

    if (pendingInline !== null) {
      pendingInline += ` ${line}`;
      if (findUnquotedChar(pendingInline, "}") !== -1) {
        addUnique(
          localDepPaths,
          seenDeps,
          extractInlineTablePath(pendingInline),
        );
        pendingInline = null;
      }
      continue;
    }

    if (pendingMembersArray !== null) {
      const closeIdx = findUnquotedChar(line, "]");
      if (closeIdx !== -1) {
        pendingMembersArray += ` ${line.slice(0, closeIdx)}`;
        for (const member of extractTomlStringArray(pendingMembersArray)) {
          addUnique(workspaceMembers, seenMembers, member);
        }
        pendingMembersArray = null;
      } else {
        pendingMembersArray += ` ${line}`;
      }
      continue;
    }

    const arrayHeaderMatch = /^\[\[\s*([^\[\]]+?)\s*\]\]$/.exec(line);
    if (arrayHeaderMatch) {
      const header = arrayHeaderMatch[1].trim();
      section = header === "component" ? "component" : "none";
      continue;
    }

    const headerMatch = /^\[\s*([^\[\]]+?)\s*\]$/.exec(line);
    if (headerMatch) {
      const header = headerMatch[1].trim();
      if (header === "workspace") {
        section = "workspace";
      } else if (header === "dependencies") {
        section = "dependencies";
      } else if (isDependencySubtableHeader(header)) {
        section = "dep-subtable";
      } else {
        section = "none";
      }
      continue;
    }

    if (section === "workspace") {
      const membersMatch = /^members\s*=\s*(.+)$/.exec(line);
      if (!membersMatch) continue;
      const rhs = membersMatch[1].trim();
      if (!rhs.startsWith("[")) continue;
      const closeIdx = findUnquotedChar(rhs, "]", 1);
      if (closeIdx !== -1) {
        for (const member of extractTomlStringArray(rhs.slice(1, closeIdx))) {
          addUnique(workspaceMembers, seenMembers, member);
        }
      } else {
        pendingMembersArray = rhs.slice(1);
      }
    } else if (section === "dependencies") {
      const eqIdx = line.indexOf("=");
      if (eqIdx === -1) continue;
      const rhs = line.slice(eqIdx + 1).trim();
      if (!rhs.startsWith("{")) continue;
      if (findUnquotedChar(rhs, "}", 1) !== -1) {
        addUnique(localDepPaths, seenDeps, extractInlineTablePath(rhs));
      } else {
        pendingInline = rhs;
      }
    } else if (section === "dep-subtable") {
      const pathMatch = /^path\s*=\s*("(?:[^"\\]|\\.)*"|'[^']*')\s*$/.exec(
        line,
      );
      if (pathMatch) {
        addUnique(
          localDepPaths,
          seenDeps,
          parseTomlStringLiteral(pathMatch[1]),
        );
      }
    } else if (section === "component") {
      const compMatch =
        /^(?:entry|path|dir)\s*=\s*("(?:[^"\\]|\\.)*"|'[^']*')\s*$/.exec(line);
      if (compMatch) {
        addUnique(
          componentPaths,
          seenComponents,
          parseTomlStringLiteral(compMatch[1]),
        );
      }
    }
  }

  return { workspaceMembers, localDepPaths, componentPaths };
}

/**
 * Lightweight parser for `Notist.toml` that extracts local `path` values
 * declared under `[dependencies]` (inline tables and `[dependencies.<name>]`
 * subtables). Ignores git/registry dependencies and unrelated sections.
 */
export function parseNotistManifestLocalDepPaths(
  tomlContent: string,
): string[] {
  return parseNotistManifest(tomlContent).localDepPaths;
}

export interface ExternalNotistWatchTarget {
  /** Real absolute path of the watched directory outside the vault root. */
  realPath: string;
  /** Real absolute root path of the external dependency package. */
  packageRootRealPath: string;
  /** Sanitized single-segment label for synthetic change notifications (never a host path). */
  packageLabel: string;
  /** Package-relative POSIX directory path (`""` for package root, `"dist"`, etc.). */
  relDirInPackage: string;
}

export interface NotistWatchDiscoveryResult {
  /** Deduplicated vault-relative directories to watch (excludes root `""`). */
  watchDirs: string[];
  /** Vault-relative root directories of discovered packages / component trees. */
  watchRoots: string[];
  /**
   * Read-only watch targets outside the vault root discovered strictly from
   * explicit `[dependencies]` local `path = "..."` entries in root `Notist.toml`
   * (and their transitive local `path` dependencies). Used ONLY for change
   * notifications to invalidate caches / bump `_notist/rev/<rev>` — NEVER
   * relaxes `handleWorkspaceAssetRequest` or workspace read/write sandboxes.
   */
  externalWatchDirs: ExternalNotistWatchTarget[];
  /** Real absolute root directories of external local `path` dependencies. */
  externalWatchRoots: string[];
}

function isInsideRoot(
  rootRealPath: string,
  candidateRealPath: string,
): boolean {
  return (
    candidateRealPath === rootRealPath ||
    candidateRealPath.startsWith(rootRealPath + sep)
  );
}

function toRelDirInside(
  baseRealPath: string,
  absRealPath: string,
): string | null {
  if (!isInsideRoot(baseRealPath, absRealPath)) return null;
  if (absRealPath === baseRealPath) return "";
  const rel = relative(baseRealPath, absRealPath).split(sep).join("/");
  return normalizeWatchRelPath(rel);
}

function hasIgnoredSegment(relDir: string): boolean {
  if (!relDir) return false;
  return relDir.split("/").some((seg) => IGNORED_WATCH_SEGMENTS.has(seg));
}

function sanitizeExternalPackageLabel(pkgRealPath: string): string {
  const raw = basename(pkgRealPath)
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return raw || "pkg";
}

async function resolveSafeDirectory(
  baseRealPath: string,
  absCandidate: string,
): Promise<{ realPath: string; relDir: string } | null> {
  try {
    const real = await realpath(absCandidate);
    if (!isInsideRoot(baseRealPath, real)) return null;
    const info = await stat(real);
    if (!info.isDirectory()) return null;
    const relDir = toRelDirInside(baseRealPath, real);
    if (relDir === null || hasIgnoredSegment(relDir)) return null;
    return { realPath: real, relDir };
  } catch {
    return null;
  }
}

async function resolveExternalPackageRoot(
  vaultRootRealPath: string,
  absCandidate: string,
): Promise<string | null> {
  try {
    const real = await realpath(absCandidate);
    if (isInsideRoot(vaultRootRealPath, real)) return null;
    const info = await stat(real);
    if (!info.isDirectory()) return null;
    if (IGNORED_WATCH_SEGMENTS.has(basename(real))) return null;
    return real;
  } catch {
    return null;
  }
}

const LOCAL_COMPONENT_DIR_NAMES = ["components", "_components"] as const;
const LOCAL_DEP_EXTRA_DIR_NAMES = [
  "dist",
  "components",
  "_components",
] as const;

/**
 * Discovers directories to watch for Notist component & `@!View` hot-reload:
 * 1. In-vault (`watchDirs` / `watchRoots`, strictly inside `rootRealPath`):
 *    - Root `Notist.toml`: local `path` dependencies (including their `dist/`,
 *      `components/`, and `_components/` trees), `[[component]]` directories,
 *      local `components/` & `_components/` trees, and `[workspace] members`.
 *    - The configured `componentsDir` setting and its subdirectory tree.
 * 2. Out-of-vault read-only (`externalWatchDirs` / `externalWatchRoots`):
 *    - Strictly limited to explicit `[dependencies]` local `path = "..."` entries
 *      in root `Notist.toml` (and transitive local `path` deps of those packages)
 *      that resolve outside `rootRealPath`, watching each package's root, `dist/`,
 *      `components/`, `_components/`, and `[[component]]` subtrees strictly inside
 *      that external package root.
 *
 * Skips ignored segments (`.git`, `node_modules`, `target`, etc.), protects
 * against symlink escapes/cycles, and caps output at `maxDirs` / `maxExternalDirs`.
 */
export async function collectNotistWatchDirs(
  rootRealPath: string,
  options: {
    componentsDir?: string;
    maxDirs?: number;
    maxExternalDirs?: number;
  } = {},
): Promise<NotistWatchDiscoveryResult> {
  const maxDirs = Math.max(0, options.maxDirs ?? MAX_NOTIST_WATCH_DIRS);
  const maxExternalDirs = Math.max(
    0,
    options.maxExternalDirs ?? MAX_NOTIST_WATCH_DIRS,
  );
  const watchDirs: string[] = [];
  const watchDirSet = new Set<string>();
  const watchRoots: string[] = [];
  const watchRootSet = new Set<string>();
  const visitedRealDirs = new Set<string>();

  const externalWatchDirs: ExternalNotistWatchTarget[] = [];
  const externalWatchDirSet = new Set<string>();
  const externalWatchRoots: string[] = [];
  const externalWatchRootSet = new Set<string>();
  const pendingExternalDepRoots: string[] = [];
  const queuedExternalDepSet = new Set<string>();

  const addWatchDir = (relDir: string): boolean => {
    if (!relDir || hasIgnoredSegment(relDir)) return true;
    if (watchDirSet.has(relDir)) return true;
    if (watchDirs.length >= maxDirs) return false;
    watchDirSet.add(relDir);
    watchDirs.push(relDir);
    return true;
  };

  const addWatchRoot = (relDir: string): void => {
    if (!relDir || watchRootSet.has(relDir)) return;
    watchRootSet.add(relDir);
    watchRoots.push(relDir);
  };

  const queueExternalDepRoot = (realPath: string): void => {
    if (queuedExternalDepSet.has(realPath)) return;
    queuedExternalDepSet.add(realPath);
    pendingExternalDepRoots.push(realPath);
  };

  const addExternalWatchDir = (target: ExternalNotistWatchTarget): boolean => {
    if (hasIgnoredSegment(target.relDirInPackage)) return true;
    if (externalWatchDirSet.has(target.realPath)) return true;
    if (externalWatchDirs.length >= maxExternalDirs) return false;
    externalWatchDirSet.add(target.realPath);
    externalWatchDirs.push(target);
    return true;
  };

  const addExternalWatchRoot = (realPath: string): void => {
    if (externalWatchRootSet.has(realPath)) return;
    externalWatchRootSet.add(realPath);
    externalWatchRoots.push(realPath);
  };

  const walkDirectoryTree = async (
    startRealPath: string,
    startRelDir: string,
  ): Promise<void> => {
    const queue: Array<{ realPath: string; relDir: string }> = [
      { realPath: startRealPath, relDir: startRelDir },
    ];
    while (queue.length > 0 && watchDirs.length < maxDirs) {
      const current = queue.shift()!;
      if (visitedRealDirs.has(current.realPath)) continue;
      visitedRealDirs.add(current.realPath);

      if (current.relDir && !addWatchDir(current.relDir)) {
        break;
      }

      let entries;
      try {
        entries = await readdir(current.realPath, { withFileTypes: true });
      } catch {
        continue;
      }

      for (const entry of entries) {
        if (IGNORED_WATCH_SEGMENTS.has(entry.name)) continue;
        if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
        const childAbs = join(current.realPath, entry.name);
        const resolved = await resolveSafeDirectory(rootRealPath, childAbs);
        if (!resolved || visitedRealDirs.has(resolved.realPath)) continue;
        queue.push(resolved);
      }
    }
  };

  const walkExternalDirectoryTree = async (
    pkgRootRealPath: string,
    packageLabel: string,
    startRealPath: string,
    startRelDir: string,
    visitedExtDirs: Set<string>,
  ): Promise<void> => {
    const queue: Array<{ realPath: string; relDir: string }> = [
      { realPath: startRealPath, relDir: startRelDir },
    ];
    while (queue.length > 0 && externalWatchDirs.length < maxExternalDirs) {
      const current = queue.shift()!;
      if (visitedExtDirs.has(current.realPath)) continue;
      visitedExtDirs.add(current.realPath);

      if (
        !addExternalWatchDir({
          realPath: current.realPath,
          packageRootRealPath: pkgRootRealPath,
          packageLabel,
          relDirInPackage: current.relDir,
        })
      ) {
        break;
      }

      let entries;
      try {
        entries = await readdir(current.realPath, { withFileTypes: true });
      } catch {
        continue;
      }

      for (const entry of entries) {
        if (IGNORED_WATCH_SEGMENTS.has(entry.name)) continue;
        if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
        const childAbs = join(current.realPath, entry.name);
        const resolved = await resolveSafeDirectory(pkgRootRealPath, childAbs);
        if (!resolved || visitedExtDirs.has(resolved.realPath)) continue;
        queue.push(resolved);
      }
    }
  };

  const watchLocalComponentDirs = async (
    pkgRealPath: string,
    includeDist = false,
  ): Promise<void> => {
    const dirNames = includeDist
      ? LOCAL_DEP_EXTRA_DIR_NAMES
      : LOCAL_COMPONENT_DIR_NAMES;
    for (const dirName of dirNames) {
      if (watchDirs.length >= maxDirs) break;
      const resolvedSub = await resolveSafeDirectory(
        rootRealPath,
        join(pkgRealPath, dirName),
      );
      if (resolvedSub && resolvedSub.relDir) {
        addWatchRoot(resolvedSub.relDir);
        await walkDirectoryTree(resolvedSub.realPath, resolvedSub.relDir);
      }
    }
  };

  const visitedManifestPackages = new Set<string>();

  const watchManifestPackage = async (
    pkgRealPath: string,
    manifestContent: string,
    opts: { allowExternalDeps?: boolean; includeDist?: boolean } = {},
  ): Promise<ParsedNotistManifest> => {
    visitedManifestPackages.add(pkgRealPath);
    const parsed = parseNotistManifest(manifestContent);

    for (const depPath of parsed.localDepPaths) {
      const absPkg = resolve(pkgRealPath, depPath);
      const resolvedPkg = await resolveSafeDirectory(rootRealPath, absPkg);
      if (!resolvedPkg) {
        if (opts.allowExternalDeps) {
          const extRoot = await resolveExternalPackageRoot(
            rootRealPath,
            absPkg,
          );
          if (extRoot) {
            queueExternalDepRoot(extRoot);
          }
        }
        continue;
      }

      if (watchDirs.length >= maxDirs) continue;

      if (resolvedPkg.relDir) {
        addWatchRoot(resolvedPkg.relDir);
        if (!addWatchDir(resolvedPkg.relDir)) continue;
      }

      if (!visitedManifestPackages.has(resolvedPkg.realPath)) {
        let depManifest: string | null = null;
        try {
          depManifest = await readFile(
            join(resolvedPkg.realPath, "Notist.toml"),
            "utf8",
          );
        } catch {
          depManifest = null;
        }
        if (depManifest) {
          await watchManifestPackage(resolvedPkg.realPath, depManifest, {
            allowExternalDeps: false,
            includeDist: true,
          });
          continue;
        }
      }

      await watchLocalComponentDirs(resolvedPkg.realPath, true);
    }

    for (const compPath of parsed.componentPaths) {
      if (watchDirs.length >= maxDirs) break;
      const absComp = resolve(pkgRealPath, compPath);
      const resolvedCompDir =
        (await resolveSafeDirectory(rootRealPath, absComp)) ??
        (await resolveSafeDirectory(rootRealPath, dirname(absComp)));
      if (!resolvedCompDir || !resolvedCompDir.relDir) continue;

      addWatchRoot(resolvedCompDir.relDir);
      if (resolvedCompDir.realPath === pkgRealPath) {
        if (!addWatchDir(resolvedCompDir.relDir)) break;
      } else {
        await walkDirectoryTree(
          resolvedCompDir.realPath,
          resolvedCompDir.relDir,
        );
      }
    }

    await watchLocalComponentDirs(pkgRealPath, Boolean(opts.includeDist));
    return parsed;
  };

  // 1. Root `Notist.toml` and any `[workspace] members` manifests
  let manifestContent: string | null = null;
  try {
    manifestContent = await readFile(join(rootRealPath, "Notist.toml"), "utf8");
  } catch {
    manifestContent = null;
  }

  if (manifestContent) {
    const rootParsed = await watchManifestPackage(
      rootRealPath,
      manifestContent,
      { allowExternalDeps: true, includeDist: false },
    );

    const visitedMembers = new Set<string>([rootRealPath]);
    for (const memberPath of rootParsed.workspaceMembers) {
      if (watchDirs.length >= maxDirs) break;
      const absMember = resolve(rootRealPath, memberPath);
      const resolvedMember = await resolveSafeDirectory(
        rootRealPath,
        absMember,
      );
      if (!resolvedMember || visitedMembers.has(resolvedMember.realPath)) {
        continue;
      }
      visitedMembers.add(resolvedMember.realPath);

      let memberManifestContent: string | null = null;
      try {
        memberManifestContent = await readFile(
          join(resolvedMember.realPath, "Notist.toml"),
          "utf8",
        );
      } catch {
        memberManifestContent = null;
      }

      if (resolvedMember.relDir) {
        addWatchRoot(resolvedMember.relDir);
        if (!addWatchDir(resolvedMember.relDir)) break;
      }

      if (memberManifestContent) {
        await watchManifestPackage(
          resolvedMember.realPath,
          memberManifestContent,
          { allowExternalDeps: false, includeDist: false },
        );
      }
    }
  }

  // 2. Configured `settings.notistComponentsDir`
  const normComponentsDir = options.componentsDir
    ? normalizeWatchRelPath(options.componentsDir)
    : null;
  if (normComponentsDir && watchDirs.length < maxDirs) {
    const absCustom = resolve(rootRealPath, normComponentsDir);
    const resolvedCustom = await resolveSafeDirectory(rootRealPath, absCustom);
    if (resolvedCustom) {
      addWatchRoot(resolvedCustom.relDir);
      await walkDirectoryTree(resolvedCustom.realPath, resolvedCustom.relDir);
    }
  }

  // 3. Explicit external `[dependencies]` local `path` packages (read-only watch only)
  const visitedExternalPackages = new Set<string>();
  const visitedExtDirs = new Set<string>();
  for (let i = 0; i < pendingExternalDepRoots.length; i++) {
    if (externalWatchDirs.length >= maxExternalDirs) break;
    const extPkgRealPath = pendingExternalDepRoots[i]!;
    if (visitedExternalPackages.has(extPkgRealPath)) continue;
    visitedExternalPackages.add(extPkgRealPath);

    const packageLabel = sanitizeExternalPackageLabel(extPkgRealPath);
    addExternalWatchRoot(extPkgRealPath);
    if (
      !addExternalWatchDir({
        realPath: extPkgRealPath,
        packageRootRealPath: extPkgRealPath,
        packageLabel,
        relDirInPackage: "",
      })
    ) {
      break;
    }

    let extManifest: string | null = null;
    try {
      extManifest = await readFile(join(extPkgRealPath, "Notist.toml"), "utf8");
    } catch {
      extManifest = null;
    }

    if (extManifest) {
      const extParsed = parseNotistManifest(extManifest);
      for (const subDepPath of extParsed.localDepPaths) {
        const absSub = resolve(extPkgRealPath, subDepPath);
        const subExtRoot = await resolveExternalPackageRoot(
          rootRealPath,
          absSub,
        );
        if (subExtRoot) {
          queueExternalDepRoot(subExtRoot);
        }
      }

      for (const compPath of extParsed.componentPaths) {
        if (externalWatchDirs.length >= maxExternalDirs) break;
        const absComp = resolve(extPkgRealPath, compPath);
        const resolvedCompDir =
          (await resolveSafeDirectory(extPkgRealPath, absComp)) ??
          (await resolveSafeDirectory(extPkgRealPath, dirname(absComp)));
        if (!resolvedCompDir || !resolvedCompDir.relDir) continue;
        await walkExternalDirectoryTree(
          extPkgRealPath,
          packageLabel,
          resolvedCompDir.realPath,
          resolvedCompDir.relDir,
          visitedExtDirs,
        );
      }
    }

    for (const dirName of LOCAL_DEP_EXTRA_DIR_NAMES) {
      if (externalWatchDirs.length >= maxExternalDirs) break;
      const resolvedSub = await resolveSafeDirectory(
        extPkgRealPath,
        join(extPkgRealPath, dirName),
      );
      if (resolvedSub && resolvedSub.relDir) {
        await walkExternalDirectoryTree(
          extPkgRealPath,
          packageLabel,
          resolvedSub.realPath,
          resolvedSub.relDir,
          visitedExtDirs,
        );
      }
    }
  }

  return {
    watchDirs,
    watchRoots,
    externalWatchDirs,
    externalWatchRoots,
  };
}
