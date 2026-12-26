import type { WorkspaceChangeEvent } from "../../../shared/ipc";

export interface ReconcilableDocSnapshot {
  loaded: boolean;
  content: string;
  savedContent: string;
  readOnly?: boolean;
  virtualUri?: string;
  externalConflictContent?: string | null;
  deletedOnDisk?: boolean;
}

export type ExternalReconcileDecision =
  | {
      action: "noop";
      clearDeleted: boolean;
      clearConflict: boolean;
    }
  | {
      action: "reload";
      content: string;
    }
  | {
      action: "reconcile-clean";
      content: string;
    }
  | {
      action: "conflict";
      diskContent: string;
    };

/**
 * Pure decision function for reconciling an in-memory document against fresh
 * disk content read during an external change event, focus check, or tab switch.
 */
export function decideExternalReconcile(
  doc: ReconcilableDocSnapshot,
  diskContent: string,
): ExternalReconcileDecision {
  if (!doc.loaded || doc.virtualUri) {
    return { action: "noop", clearDeleted: false, clearConflict: false };
  }

  const dirty = !doc.readOnly && doc.content !== doc.savedContent;

  if (!dirty) {
    if (diskContent === doc.savedContent && diskContent === doc.content) {
      return {
        action: "noop",
        clearDeleted: Boolean(doc.deletedOnDisk),
        clearConflict: doc.externalConflictContent != null,
      };
    }
    return { action: "reload", content: diskContent };
  }

  // Document has unsaved local edits (`dirty === true`):
  // 1. Disk now matches the user's in-memory buffer -> cleanly clear dirty & conflict.
  if (diskContent === doc.content) {
    return { action: "reconcile-clean", content: diskContent };
  }

  // 2. Disk still matches our last saved baseline (e.g. delayed echo of our own save
  //    or unrelated focus check) -> preserve local edits with no conflict banner.
  if (diskContent === doc.savedContent) {
    return {
      action: "noop",
      clearDeleted: Boolean(doc.deletedOnDisk),
      clearConflict: doc.externalConflictContent != null,
    };
  }

  // 3. Disk diverged from both our baseline and our unsaved edits -> conflict!
  return { action: "conflict", diskContent };
}

export interface ExternalReloadGuardSnapshot {
  composing: boolean;
  docText: string;
}

export type ExternalReloadGuard = () => ExternalReloadGuardSnapshot;

export type AutomaticReloadSafetyResult =
  | { allow: true }
  | {
      allow: false;
      reason: "dirty" | "edit-in-flight" | "composing" | "editor-diverged";
      latestEditorText?: string;
    };

/**
 * Verifies all invariants required before silently applying an automatic
 * external disk reload over an open document:
 * 1. The store document is still clean (`!dirty`).
 * 2. No local edits occurred while the async `readFile()` was in flight.
 * 3. No mounted editor is currently mid-IME composition (`!composing`).
 * 4. Every mounted editor's live buffer still equals `prevSavedContent`.
 */
export function evaluateAutomaticReloadSafety(params: {
  dirty: boolean;
  editVersionBeforeRead: number;
  editVersionAfterRead: number;
  prevSavedContent: string;
  guardSnapshots: readonly ExternalReloadGuardSnapshot[];
}): AutomaticReloadSafetyResult {
  if (params.dirty) {
    return { allow: false, reason: "dirty" };
  }
  if (params.editVersionAfterRead !== params.editVersionBeforeRead) {
    return { allow: false, reason: "edit-in-flight" };
  }
  for (const snap of params.guardSnapshots) {
    if (snap.composing) {
      return {
        allow: false,
        reason: "composing",
        ...(snap.docText !== params.prevSavedContent
          ? { latestEditorText: snap.docText }
          : {}),
      };
    }
    if (snap.docText !== params.prevSavedContent) {
      return {
        allow: false,
        reason: "editor-diverged",
        latestEditorText: snap.docText,
      };
    }
  }
  return { allow: true };
}

/**
 * Determines whether a document at `docPath` could have been affected by a
 * `WorkspaceChangeEvent` (direct file match, ancestor folder rename/replace,
 * or broad/unknown watcher event).
 */
export function isDocPathAffectedByEvent(
  docPath: string,
  event?: WorkspaceChangeEvent,
): boolean {
  if (!event || event.hasUnknownChanges || event.changes.length === 0) {
    return true;
  }
  for (const change of event.changes) {
    const p = change.path;
    if (!p) return true;
    if (docPath === p || docPath.startsWith(`${p}/`)) {
      return true;
    }
  }
  return false;
}

/**
 * Returns a file's direct parent folder and all ancestor directories, ordered
 * from deepest (direct parent) up to top-level directory (excluding root `""`).
 */
export function collectParentDirChain(relFilePath: string): string[] {
  const idx = relFilePath.lastIndexOf("/");
  if (idx <= 0) return [];
  const parent = relFilePath.slice(0, idx);
  const parts = parent.split("/").filter(Boolean);
  const dirs: string[] = [];
  for (let len = parts.length; len >= 1; len--) {
    dirs.push(parts.slice(0, len).join("/"));
  }
  return dirs;
}

/**
 * Builds the deduplicated list of directories to watch in the main process,
 * prioritizing open-tab / loaded-doc parent folders first so `MAX_DIR_WATCHERS`
 * never drops a directory containing an open file.
 */
export function buildPrioritizedWatchedDirs(options: {
  openDocPaths: readonly string[];
  referencedAssetDirs?: readonly string[];
  expandedFolders: Readonly<Record<string, boolean>>;
  activeScopePath: string;
}): string[] {
  const dirSet = new Set<string>();

  // 1. Highest priority: direct parent dirs and ancestor chains of open/loaded docs
  for (const docPath of options.openDocPaths) {
    for (const dir of collectParentDirChain(docPath)) {
      dirSet.add(dir);
    }
  }

  // 2. Directories containing local media assets referenced by mounted documents
  if (options.referencedAssetDirs) {
    for (const dir of options.referencedAssetDirs) {
      if (dir) {
        dirSet.add(dir);
      }
    }
  }

  // 3. Active scope path chain
  if (options.activeScopePath) {
    const parts = options.activeScopePath.split("/").filter(Boolean);
    let acc = "";
    for (const part of parts) {
      acc = acc ? `${acc}/${part}` : part;
      dirSet.add(acc);
    }
  }

  // 4. Expanded folders in the explorer
  for (const [dir, isOpen] of Object.entries(options.expandedFolders)) {
    if (isOpen && dir) {
      dirSet.add(dir);
    }
  }

  return Array.from(dirSet);
}

/**
 * Detects whether an IPC error from `readFile` / `statFile` indicates that the
 * file no longer exists on disk (ENOENT / ENOTDIR).
 */
export function isFileNotFoundError(err: unknown): boolean {
  if (!err) return false;
  if (typeof err === "object" && "code" in err) {
    const code = (err as { code?: unknown }).code;
    if (code === "ENOENT" || code === "ENOTDIR") return true;
  }
  const msg = err instanceof Error ? err.message : String(err);
  return /\bENOENT\b|\bENOTDIR\b|no such file or directory/i.test(msg);
}
