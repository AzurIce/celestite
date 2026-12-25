import type { GitFileStatus, GitStatusSnapshot } from "./ipc";

export const EMPTY_GIT_STATUS: GitStatusSnapshot = {
  isRepo: false,
  statuses: {},
  ignoredDirs: [],
  untrackedDirs: [],
};

export const GIT_STATUS_WEIGHT: Record<GitFileStatus, number> = {
  ignored: 0,
  added: 1,
  modified: 2,
  conflict: 3,
};

export function normalizeGitRelPath(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/\\/g, "/")
    .replace(/^(\.\/)+/, "")
    .replace(/^\/+|\/+$/g, "");
  if (!cleaned) return "";
  return cleaned.replace(/\/+/g, "/");
}

export function isSameOrDescendantPath(
  path: string,
  ancestor: string,
): boolean {
  if (!ancestor) return false;
  return path === ancestor || path.startsWith(`${ancestor}/`);
}

export function mergeGitStatus(
  current: GitFileStatus | undefined,
  incoming: GitFileStatus,
): GitFileStatus {
  if (!current) return incoming;
  return GIT_STATUS_WEIGHT[incoming] > GIT_STATUS_WEIGHT[current]
    ? incoming
    : current;
}

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function sameGitStatusSnapshot(
  a: GitStatusSnapshot,
  b: GitStatusSnapshot,
): boolean {
  if (a === b) return true;
  if (a.isRepo !== b.isRepo) return false;
  if (!sameStringArray(a.ignoredDirs, b.ignoredDirs)) return false;
  if (!sameStringArray(a.untrackedDirs, b.untrackedDirs)) return false;
  const keysA = Object.keys(a.statuses);
  const keysB = Object.keys(b.statuses);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    if (a.statuses[key] !== b.statuses[key]) return false;
  }
  return true;
}

export interface GitStatusIndex {
  readonly isRepo: boolean;
  get(relPath: string): GitFileStatus | undefined;
}

function propagateAncestors(
  map: Map<string, GitFileStatus>,
  cleanPath: string,
  status: GitFileStatus,
): void {
  if (status === "ignored") return;
  let slash = cleanPath.lastIndexOf("/");
  while (slash > 0) {
    const ancestor = cleanPath.slice(0, slash);
    map.set(ancestor, mergeGitStatus(map.get(ancestor), status));
    slash = ancestor.lastIndexOf("/");
  }
}

/**
 * Builds an O(N) lookup index for a `GitStatusSnapshot`, normalizing paths and
 * ensuring non-ignored file/untracked-dir statuses bubble up to every ancestor
 * directory with weight precedence (`conflict > modified > added > ignored`).
 */
export function createGitStatusIndex(
  snapshot: GitStatusSnapshot | null | undefined,
): GitStatusIndex {
  if (!snapshot || !snapshot.isRepo) {
    return {
      isRepo: false,
      get: () => undefined,
    };
  }

  const statuses = new Map<string, GitFileStatus>();
  const ignoredDirs: string[] = [];
  const untrackedDirs: string[] = [];

  for (const rawDir of snapshot.ignoredDirs) {
    const dir = normalizeGitRelPath(rawDir);
    if (!dir) continue;
    ignoredDirs.push(dir);
    statuses.set(dir, mergeGitStatus(statuses.get(dir), "ignored"));
  }

  for (const rawDir of snapshot.untrackedDirs) {
    const dir = normalizeGitRelPath(rawDir);
    if (!dir) continue;
    untrackedDirs.push(dir);
    statuses.set(dir, mergeGitStatus(statuses.get(dir), "added"));
    propagateAncestors(statuses, dir, "added");
  }

  for (const [rawPath, status] of Object.entries(snapshot.statuses)) {
    const cleanPath = normalizeGitRelPath(rawPath);
    if (!cleanPath) continue;
    statuses.set(cleanPath, mergeGitStatus(statuses.get(cleanPath), status));
    propagateAncestors(statuses, cleanPath, status);
  }

  return {
    isRepo: true,
    get(relPath: string): GitFileStatus | undefined {
      const cleanPath = normalizeGitRelPath(relPath);
      if (!cleanPath) return undefined;

      const direct = statuses.get(cleanPath);
      if (direct) return direct;

      for (const dir of ignoredDirs) {
        if (isSameOrDescendantPath(cleanPath, dir)) return "ignored";
      }
      for (const dir of untrackedDirs) {
        if (isSameOrDescendantPath(cleanPath, dir)) return "added";
      }
      return undefined;
    },
  };
}

export function resolveGitStatus(
  snapshot: GitStatusSnapshot | null | undefined,
  relPath: string,
): GitFileStatus | undefined {
  return createGitStatusIndex(snapshot).get(relPath);
}

/** Compact monospace badge letter for non-ignored file statuses. */
export function getGitStatusBadge(
  status: GitFileStatus | undefined,
): string | null {
  switch (status) {
    case "modified":
      return "M";
    case "added":
      return "A";
    case "conflict":
      return "!";
    default:
      return null;
  }
}

export function getGitStatusLabel(
  status: GitFileStatus | undefined,
  kind: "file" | "folder" = "file",
): string | undefined {
  switch (status) {
    case "modified":
      return kind === "folder" ? "包含已修改文件" : "已修改";
    case "added":
      return kind === "folder" ? "包含新增文件" : "新增";
    case "conflict":
      return kind === "folder" ? "包含冲突或删除变更" : "冲突或删除";
    case "ignored":
      return "Git 已忽略";
    default:
      return undefined;
  }
}
