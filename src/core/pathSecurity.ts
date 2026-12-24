import { TEMP_PREFIX } from "./fileWatch";

export const DEFAULT_INDEX_IGNORED_SEGMENTS = new Set([
  ".git",
  "node_modules",
  ".direnv",
  ".cache",
  "target",
  "dist",
  "out",
  ".venv",
  "__pycache__",
]);

export class ForbiddenPathError extends Error {
  readonly statusCode = 403;
  constructor(message = "Access to sensitive path is forbidden") {
    super(message);
    this.name = "ForbiddenPathError";
  }
}

export class ReadOnlyWorkspaceError extends Error {
  readonly statusCode = 403;
  constructor(message = "Workspace is mounted in read-only mode") {
    super(message);
    this.name = "ReadOnlyWorkspaceError";
  }
}

/**
 * Returns true if a vault-relative path targets sensitive repository or secret
 * files that should never be served over HTTP or exposed in search/index:
 * - `.git` directory or anything inside `.git/`
 * - `.env` or `.env.*` at any depth (e.g. `.env`, `.env.local`, `app/.env.production`)
 */
export function isBlockedSensitivePath(relPath: string): boolean {
  const normalized = relPath
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\/+|\/+$/g, "");
  if (!normalized) return false;
  const segments = normalized.split("/");
  for (const seg of segments) {
    if (!seg) continue;
    if (seg === ".git") return true;
  }
  const base = segments[segments.length - 1] ?? "";
  const lower = base.toLowerCase();
  if (lower === ".env" || lower.startsWith(".env.")) {
    return true;
  }
  return false;
}

/**
 * Returns true if a single directory/file entry name should be skipped during
 * recursive vault indexing or search traversal.
 */
export function isIgnoredIndexSegment(
  name: string,
  includeHidden = false,
): boolean {
  if (!name || name.startsWith(TEMP_PREFIX)) return true;
  if (DEFAULT_INDEX_IGNORED_SEGMENTS.has(name)) return true;
  const lower = name.toLowerCase();
  if (lower === ".env" || lower.startsWith(".env.")) return true;
  if (name === ".DS_Store") return true;
  if (!includeHidden && name.startsWith(".")) return true;
  return false;
}
