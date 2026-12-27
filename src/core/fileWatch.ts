import { createHash } from "node:crypto";
import { watch, type FSWatcher } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";
import type { WorkspaceChangeEvent, WorkspaceFileChange } from "../shared/ipc";

export const TEMP_PREFIX = ".celestite-tmp-";
export const MAX_DIR_WATCHERS = 512;

/**
 * Media file extensions that receive lightweight write-stability verification
 * before emitting watcher events so in-place encoders (e.g. Ranim/ffmpeg) do
 * not trigger premature reloads on truncated or partial files.
 */
export const MEDIA_WATCH_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".svg",
  ".bmp",
  ".ico",
  ".avif",
  ".mp4",
  ".m4v",
  ".webm",
  ".ogv",
  ".mov",
  ".mkv",
  ".wav",
  ".mp3",
  ".flac",
  ".ogg",
  ".oga",
  ".opus",
  ".m4a",
  ".aac",
  ".weba",
]);

export function isMediaWatchPath(relPath: string): boolean {
  const ext = extname(relPath).toLowerCase();
  return ext.length > 0 && MEDIA_WATCH_EXTENSIONS.has(ext);
}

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

interface PendingMediaStability {
  absPath: string;
  firstSeenAt: number;
  lastSize: number;
  lastMtimeMs: number;
  stableSince: number;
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
  /** Quiet window (ms) required for media file `(size, mtimeMs)` to stabilize (default: 300) */
  mediaStabilityMs?: number;
  /** Poll interval (ms) while verifying media file write stability (default: 100) */
  mediaPollIntervalMs?: number;
  /** Maximum wait (ms) before emitting a continuously growing media file anyway (default: 3000) */
  mediaMaxWaitMs?: number;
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
  private readonly mediaStabilityMs: number;
  private readonly mediaPollIntervalMs: number;
  private readonly mediaMaxWaitMs: number;

  private rootPath: string | null = null;
  private epoch = 0;
  private dirWatchers = new Map<string, FSWatcher>();
  private desiredDirs = new Set<string>();
  private selfMutations = new Map<string, SelfMutationRecord>();
  private pendingRelPaths = new Set<string>();
  private pendingHasUnknown = false;
  private pendingReattachDirs = new Set<string>();
  private pendingMediaChecks = new Map<string, PendingMediaStability>();
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private mediaPollTimer: ReturnType<typeof setTimeout> | null = null;
  private flushing = false;
  private flushAgain = false;
  private pollingMedia = false;

  constructor(
    callbacks: WorkspaceWatcherCallbacks,
    options: WorkspaceWatcherOptions = {},
  ) {
    this.callbacks = callbacks;
    this.debounceMs = options.debounceMs ?? 120;
    this.selfWriteTtlMs = options.selfWriteTtlMs ?? 1200;
    this.selfMutationTtlMs = options.selfMutationTtlMs ?? 700;
    this.maxDirWatchers = options.maxDirWatchers ?? MAX_DIR_WATCHERS;
    this.mediaStabilityMs = options.mediaStabilityMs ?? 300;
    this.mediaPollIntervalMs = options.mediaPollIntervalMs ?? 100;
    this.mediaMaxWaitMs = options.mediaMaxWaitMs ?? 3000;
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
    this.pendingMediaChecks.clear();
    this.flushAgain = false;
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    if (this.mediaPollTimer) {
      clearTimeout(this.mediaPollTimer);
      this.mediaPollTimer = null;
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
    const addDesiredWithAncestors = (normalized: string) => {
      const parts = normalized.split("/");
      if (parts.some((seg) => IGNORED_WATCH_SEGMENTS.has(seg))) {
        return;
      }
      // Add target directory first, then ensure missing intermediate ancestors
      // are also desired so creating a missing subdirectory tree (e.g. `video/output`)
      // automatically attaches child watchers via `pendingReattachDirs`.
      if (!desired.has(normalized) && desired.size < this.maxDirWatchers) {
        desired.add(normalized);
      }
      for (let len = parts.length - 1; len >= 1; len--) {
        if (desired.size >= this.maxDirWatchers) break;
        const ancestor = parts.slice(0, len).join("/");
        desired.add(ancestor);
      }
    };

    for (const raw of relDirs) {
      const normalized = normalizeWatchRelPath(raw);
      if (!normalized) continue;
      addDesiredWithAncestors(normalized);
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

  private scheduleMediaPoll(): void {
    if (this.mediaPollTimer || this.pendingMediaChecks.size === 0) {
      return;
    }
    this.mediaPollTimer = setTimeout(() => {
      this.mediaPollTimer = null;
      void this.pollPendingMedia();
    }, this.mediaPollIntervalMs);
  }

  private async pollPendingMedia(): Promise<void> {
    if (this.pollingMedia) return;
    const root = this.rootPath;
    if (!root || this.pendingMediaChecks.size === 0) return;

    const expectedEpoch = this.epoch;
    this.pollingMedia = true;

    try {
      const now = Date.now();
      const changes: WorkspaceFileChange[] = [];
      const resolvedAbsChanges: Array<{
        absPath: string;
        kind: WorkspaceFileChange["kind"];
      }> = [];

      for (const [relPath, check] of Array.from(
        this.pendingMediaChecks.entries(),
      )) {
        if (this.epoch !== expectedEpoch) return;

        let info: Awaited<ReturnType<typeof stat>> | null = null;
        try {
          info = await stat(check.absPath);
        } catch {
          info = null;
        }
        if (this.epoch !== expectedEpoch) return;

        if (!info) {
          this.pendingMediaChecks.delete(relPath);
          changes.push({ path: relPath, kind: "deleted" });
          resolvedAbsChanges.push({ absPath: check.absPath, kind: "deleted" });
          continue;
        }

        if (!info.isFile()) {
          this.pendingMediaChecks.delete(relPath);
          continue;
        }

        const changedSinceLast =
          info.size !== check.lastSize || info.mtimeMs !== check.lastMtimeMs;
        if (changedSinceLast) {
          check.lastSize = info.size;
          check.lastMtimeMs = info.mtimeMs;
          check.stableSince = info.size > 0 ? now : 0;
        }

        const elapsedTotal = now - check.firstSeenAt;
        const timedOut = elapsedTotal >= this.mediaMaxWaitMs;

        if (info.size > 0) {
          if (check.stableSince === 0) {
            check.stableSince = now;
          }
          const stableElapsed = now - check.stableSince;
          if (
            (!changedSinceLast && stableElapsed >= this.mediaStabilityMs) ||
            timedOut
          ) {
            this.pendingMediaChecks.delete(relPath);
            changes.push({
              path: relPath,
              kind: "changed",
              mtimeMs: info.mtimeMs,
              size: info.size,
            });
            resolvedAbsChanges.push({
              absPath: check.absPath,
              kind: "changed",
            });
          }
        } else if (timedOut) {
          this.pendingMediaChecks.delete(relPath);
          changes.push({
            path: relPath,
            kind: "changed",
            mtimeMs: info.mtimeMs,
            size: info.size,
          });
          resolvedAbsChanges.push({
            absPath: check.absPath,
            kind: "changed",
          });
        }
      }

      if (this.epoch !== expectedEpoch) return;

      if (changes.length > 0) {
        this.callbacks.onChanges(
          { changes, hasUnknownChanges: false },
          resolvedAbsChanges,
        );
      }
    } finally {
      this.pollingMedia = false;
      if (this.rootPath && this.pendingMediaChecks.size > 0) {
        this.scheduleMediaPoll();
      }
    }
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
            this.pendingMediaChecks.delete(relPath);
            if (hasActiveSelf && selfRec?.kind === "structural") {
              continue;
            }
            changes.push({ path: relPath, kind: "deleted" });
            resolvedAbsChanges.push({ absPath, kind: "deleted" });
            continue;
          }

          if (hasActiveSelf && selfRec?.kind === "structural") {
            this.pendingMediaChecks.delete(relPath);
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

          if (
            entryStat.isFile() &&
            isMediaWatchPath(relPath) &&
            this.mediaStabilityMs > 0
          ) {
            const existing = this.pendingMediaChecks.get(relPath);
            if (existing) {
              if (
                existing.lastSize !== entryStat.size ||
                existing.lastMtimeMs !== entryStat.mtimeMs
              ) {
                existing.lastSize = entryStat.size;
                existing.lastMtimeMs = entryStat.mtimeMs;
                existing.stableSince = entryStat.size > 0 ? now : 0;
              }
            } else {
              this.pendingMediaChecks.set(relPath, {
                absPath,
                firstSeenAt: now,
                lastSize: entryStat.size,
                lastMtimeMs: entryStat.mtimeMs,
                stableSince: entryStat.size > 0 ? now : 0,
              });
            }
            this.scheduleMediaPoll();
            continue;
          }

          changes.push({
            path: relPath,
            kind: "changed",
            ...(entryStat.isFile()
              ? { mtimeMs: entryStat.mtimeMs, size: entryStat.size }
              : {}),
          });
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
