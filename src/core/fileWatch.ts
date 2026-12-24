import { createHash } from "node:crypto";
import { watch, type FSWatcher } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { resolve, sep } from "node:path";
import type { WorkspaceChangeEvent, WorkspaceFileChange } from "../shared/ipc";

export const TEMP_PREFIX = ".celestite-tmp-";
export const MAX_DIR_WATCHERS = 512;

/** Heavy/noisy directory segments skipped when attaching worktree dir watchers. */
export const IGNORED_WATCH_SEGMENTS = new Set([
  ".git",
  "node_modules",
  "target",
  ".direnv",
  ".venv",
  ".cache",
]);

interface SelfMutationRecord {
  kind: "write" | "structural";
  contentHash?: string;
  expiresAt: number;
}

export interface WorkspaceWatcherCallbacks {
  onChanges: (
    event: WorkspaceChangeEvent,
    resolvedAbsChanges: Array<{
      absPath: string;
      kind: WorkspaceFileChange["kind"];
    }>,
  ) => void;
  onGitRootDetected?: () => void;
}

export interface WorkspaceWatcherOptions {
  debounceMs?: number;
  selfWriteTtlMs?: number;
  selfMutationTtlMs?: number;
  maxDirWatchers?: number;
}

export function hashUtf8Content(content: string | Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

export function normalizeWatchRelPath(raw: string): string | null {
  const trimmed = raw
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\/+|\/+$/g, "");
  if (!trimmed || trimmed.includes("\0")) return null;
  const parts = trimmed.split("/");
  if (parts.some((seg) => !seg || seg === "." || seg === "..")) return null;
  return parts.join("/");
}

async function isDirectoryPath(absPath: string): Promise<boolean> {
  try {
    const info = await stat(absPath);
    return info.isDirectory();
  } catch {
    return false;
  }
}

/**
 * Per-directory filesystem watcher with path-scoped, content-verified self-write
 * suppression and Linux atomic-save / replaced-directory resilience.
 */
export class WorkspaceWatcher {
  private readonly callbacks: WorkspaceWatcherCallbacks;
  private readonly debounceMs: number;
  private readonly selfWriteTtlMs: number;
  private readonly selfMutationTtlMs: number;
  private readonly maxDirWatchers: number;

  private rootPath: string | null = null;
  private epoch = 0;
  private dirWatchers = new Map<string, FSWatcher>();
  private desiredDirs = new Set<string>();
  private selfMutations = new Map<string, SelfMutationRecord>();
  private pendingRelPaths = new Set<string>();
  private pendingHasUnknown = false;
  private pendingReattachDirs = new Set<string>();
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private flushing = false;
  private flushAgain = false;

  constructor(
    callbacks: WorkspaceWatcherCallbacks,
    options: WorkspaceWatcherOptions = {},
  ) {
    this.callbacks = callbacks;
    this.debounceMs = options.debounceMs ?? 120;
    this.selfWriteTtlMs = options.selfWriteTtlMs ?? 1200;
    this.selfMutationTtlMs = options.selfMutationTtlMs ?? 700;
    this.maxDirWatchers = options.maxDirWatchers ?? MAX_DIR_WATCHERS;
  }

  get watchedDirCount(): number {
    return this.dirWatchers.size;
  }

  getWatchedDirs(): string[] {
    return Array.from(this.dirWatchers.keys());
  }

  start(rootRealPath: string): void {
    this.stop();
    this.rootPath = rootRealPath;
    this.desiredDirs.add("");
    this.attachDirWatcher("", rootRealPath);
  }

  stop(): void {
    this.epoch += 1;
    this.rootPath = null;
    this.desiredDirs.clear();
    this.selfMutations.clear();
    this.pendingRelPaths.clear();
    this.pendingHasUnknown = false;
    this.pendingReattachDirs.clear();
    this.flushAgain = false;
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    for (const watcher of this.dirWatchers.values()) {
      try {
        watcher.close();
      } catch {
        // Ignore close errors
      }
    }
    this.dirWatchers.clear();
  }

  /**
   * Records a Celestite-originated file content write so our own rename/change
   * event is suppressed ONLY if on-disk content still matches `content`.
   * Immediate external overwrites (even milliseconds later) are never swallowed.
   */
  recordSelfWrite(relPath: string, content: string): void {
    const norm = normalizeWatchRelPath(relPath);
    if (!norm) return;
    this.selfMutations.set(norm, {
      kind: "write",
      contentHash: hashUtf8Content(content),
      expiresAt: Date.now() + this.selfWriteTtlMs,
    });
  }

  /**
   * Records a Celestite-originated structural filesystem operation (create,
   * mkdir, rename, delete, settings write) scoped strictly to the affected path(s).
   */
  recordSelfMutation(relPath: string): void {
    const norm = normalizeWatchRelPath(relPath);
    if (!norm) return;
    this.selfMutations.set(norm, {
      kind: "structural",
      expiresAt: Date.now() + this.selfMutationTtlMs,
    });
  }

  async setWatchedDirs(relDirs: readonly string[]): Promise<void> {
    const root = this.rootPath;
    if (!root) return;
    const expectedEpoch = this.epoch;

    const desired = new Set<string>([""]);
    for (const raw of relDirs) {
      const normalized = normalizeWatchRelPath(raw);
      if (!normalized) continue;
      if (
        normalized.split("/").some((seg) => IGNORED_WATCH_SEGMENTS.has(seg))
      ) {
        continue;
      }
      desired.add(normalized);
      if (desired.size >= this.maxDirWatchers) break;
    }

    this.desiredDirs = desired;

    for (const [dir, watcher] of Array.from(this.dirWatchers.entries())) {
      if (!desired.has(dir)) {
        try {
          watcher.close();
        } catch {
          // Ignore close errors
        }
        this.dirWatchers.delete(dir);
      }
    }

    for (const relDir of desired) {
      if (this.epoch !== expectedEpoch) return;
      if (this.dirWatchers.has(relDir)) continue;
      const absDir = this.resolveChildPath(root, relDir);
      if (!absDir) continue;
      if (await isDirectoryPath(absDir)) {
        if (this.epoch !== expectedEpoch) return;
        this.attachDirWatcher(relDir, absDir);
      }
    }
  }

  private resolveChildPath(root: string, relPath: string): string | null {
    if (relPath === "") return root;
    const segments = relPath.split("/");
    const candidate = resolve(root, ...segments);
    if (candidate !== root && !candidate.startsWith(root + sep)) {
      return null;
    }
    return candidate;
  }

  private attachDirWatcher(
    relDir: string,
    absDir: string,
    force = false,
  ): void {
    if (!force && this.dirWatchers.has(relDir)) return;
    if (force) {
      const existing = this.dirWatchers.get(relDir);
      if (existing) {
        try {
          existing.close();
        } catch {
          // Ignore close errors
        }
        this.dirWatchers.delete(relDir);
      }
    }

    try {
      const watcher = watch(absDir, (eventType, filename) => {
        const name =
          typeof filename === "string"
            ? filename
            : filename
              ? String(filename)
              : null;

        if (name) {
          if (name.startsWith(TEMP_PREFIX) || name.endsWith(".lock")) {
            return;
          }
          if (name === ".git") {
            if (relDir === "") {
              this.callbacks.onGitRootDetected?.();
            }
            return;
          }
          const cleanRel = normalizeWatchRelPath(
            relDir ? `${relDir}/${name}` : name,
          );
          if (!cleanRel) return;

          // If a watched subdirectory was renamed/replaced (e.g. `rm -rf dir && mkdir dir`
          // or `git checkout`), its old inotify descriptor can become orphaned on Linux.
          // Queue a re-attach for it and any desired descendants.
          if (eventType === "rename") {
            const prefix = `${cleanRel}/`;
            let matchedDesiredDir = false;
            for (const dir of this.desiredDirs) {
              if (dir === cleanRel || dir.startsWith(prefix)) {
                this.pendingReattachDirs.add(dir);
                matchedDesiredDir = true;
              }
            }
            if (matchedDesiredDir) {
              this.pendingHasUnknown = true;
            }
          }

          this.pendingRelPaths.add(cleanRel);
        } else {
          this.pendingHasUnknown = true;
        }

        this.scheduleFlush();
      });

      watcher.on("error", () => {
        try {
          watcher.close();
        } catch {
          // Ignore close errors
        }
        if (this.dirWatchers.get(relDir) === watcher) {
          this.dirWatchers.delete(relDir);
        }
      });

      this.dirWatchers.set(relDir, watcher);
    } catch {
      // Ignore transient ENOENT / ENOSPC on individual directory watch
    }
  }

  private scheduleFlush(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
    }
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      void this.flushPending();
    }, this.debounceMs);
  }

  private pruneExpiredSelfMutations(now: number): void {
    for (const [key, rec] of Array.from(this.selfMutations.entries())) {
      if (rec.expiresAt <= now) {
        this.selfMutations.delete(key);
      }
    }
  }

  private async flushPending(): Promise<void> {
    if (this.flushing) {
      this.flushAgain = true;
      return;
    }

    const root = this.rootPath;
    if (!root) return;
    const expectedEpoch = this.epoch;
    this.flushing = true;

    try {
      do {
        this.flushAgain = false;
        const batchPaths = Array.from(this.pendingRelPaths);
        const hasUnknownChanges = this.pendingHasUnknown;
        const reattachDirs = Array.from(this.pendingReattachDirs);

        this.pendingRelPaths.clear();
        this.pendingHasUnknown = false;
        this.pendingReattachDirs.clear();

        // Re-attach watchers for any desired directories that were replaced/recreated
        for (const relDir of reattachDirs) {
          if (this.epoch !== expectedEpoch) return;
          if (!this.desiredDirs.has(relDir)) continue;
          const absDir = this.resolveChildPath(root, relDir);
          if (absDir && (await isDirectoryPath(absDir))) {
            if (this.epoch !== expectedEpoch) return;
            this.attachDirWatcher(relDir, absDir, true);
          }
        }

        const now = Date.now();
        this.pruneExpiredSelfMutations(now);

        const changes: WorkspaceFileChange[] = [];
        const resolvedAbsChanges: Array<{
          absPath: string;
          kind: WorkspaceFileChange["kind"];
        }> = [];

        for (const relPath of batchPaths) {
          if (this.epoch !== expectedEpoch) return;
          const absPath = this.resolveChildPath(root, relPath);
          if (!absPath) continue;

          const selfRec = this.selfMutations.get(relPath);
          const hasActiveSelf = Boolean(selfRec && selfRec.expiresAt > now);

          let entryStat: Awaited<ReturnType<typeof stat>> | null = null;
          try {
            entryStat = await stat(absPath);
          } catch {
            entryStat = null;
          }

          if (this.epoch !== expectedEpoch) return;

          if (!entryStat) {
            if (hasActiveSelf && selfRec?.kind === "structural") {
              continue;
            }
            changes.push({ path: relPath, kind: "deleted" });
            resolvedAbsChanges.push({ absPath, kind: "deleted" });
            continue;
          }

          if (hasActiveSelf && selfRec?.kind === "structural") {
            continue;
          }

          if (
            hasActiveSelf &&
            selfRec?.kind === "write" &&
            selfRec.contentHash &&
            entryStat.isFile()
          ) {
            try {
              const diskBytes = await readFile(absPath);
              if (this.epoch !== expectedEpoch) return;
              if (hashUtf8Content(diskBytes) === selfRec.contentHash) {
                // Disk still matches our own write — suppress echo cleanly
                continue;
              }
              // Disk content differs from our self-write: genuine external edit!
              this.selfMutations.delete(relPath);
            } catch {
              // Fall through and emit change if file disappeared mid-read
            }
          }

          changes.push({ path: relPath, kind: "changed" });
          resolvedAbsChanges.push({ absPath, kind: "changed" });
        }

        if (this.epoch !== expectedEpoch) return;

        if (changes.length > 0 || hasUnknownChanges) {
          this.callbacks.onChanges(
            { changes, hasUnknownChanges },
            resolvedAbsChanges,
          );
        }
      } while (this.flushAgain && this.epoch === expectedEpoch);
    } finally {
      this.flushing = false;
    }
  }
}
