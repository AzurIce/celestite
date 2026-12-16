export interface UnsavedDraftEntry {
  path: string;
  content: string;
  baseSavedContent: string;
  updatedAt: number;
}

export interface DraftStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface LoadedDocDraftSnapshot {
  path: string;
  content: string;
  savedContent: string;
  dirty: boolean;
}

export type DraftRestoreDecision =
  | {
      action: "restore-dirty";
      content: string;
      savedContent: string;
      externalConflictContent: null;
    }
  | {
      action: "restore-conflict";
      content: string;
      savedContent: string;
      externalConflictContent: string;
    }
  | {
      action: "clear-stale";
      content: string;
      savedContent: string;
    };

const STORAGE_KEY_PREFIX = "celestite:unsaved-drafts:v1:";
export const MAX_SINGLE_DRAFT_CHARS = 1_000_000;
export const MAX_TOTAL_DRAFT_CHARS = 2_500_000;

export function getDraftStorageKey(rootPath: string): string {
  return `${STORAGE_KEY_PREFIX}${rootPath}`;
}

export function getDefaultDraftStorage(): DraftStorageLike | null {
  try {
    if (typeof window !== "undefined" && window.sessionStorage) {
      return window.sessionStorage;
    }
  } catch {
    // Accessing sessionStorage can throw in restricted contexts.
  }
  return null;
}

function isValidDraftEntry(raw: unknown): raw is UnsavedDraftEntry {
  if (!raw || typeof raw !== "object") return false;
  const obj = raw as Record<string, unknown>;
  return (
    typeof obj.path === "string" &&
    obj.path.length > 0 &&
    typeof obj.content === "string" &&
    typeof obj.baseSavedContent === "string" &&
    typeof obj.updatedAt === "number" &&
    Number.isFinite(obj.updatedAt)
  );
}

function entryCharSize(entry: UnsavedDraftEntry): number {
  return (
    entry.path.length + entry.content.length + entry.baseSavedContent.length
  );
}

export function readUnsavedDrafts(
  rootPath: string,
  storage: DraftStorageLike | null = getDefaultDraftStorage(),
): Record<string, UnsavedDraftEntry> {
  if (!rootPath || !storage) return {};
  let raw: string | null = null;
  try {
    raw = storage.getItem(getDraftStorageKey(rootPath));
  } catch {
    return {};
  }
  if (!raw) return {};

  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object") return {};
    const record = parsed as Record<string, unknown>;
    const drafts: Record<string, UnsavedDraftEntry> = {};
    for (const [key, value] of Object.entries(record)) {
      if (
        isValidDraftEntry(value) &&
        value.content !== value.baseSavedContent
      ) {
        drafts[key] = value;
      }
    }
    return drafts;
  } catch {
    return {};
  }
}

export function writeUnsavedDrafts(
  rootPath: string,
  drafts: Record<string, UnsavedDraftEntry>,
  storage: DraftStorageLike | null = getDefaultDraftStorage(),
): void {
  if (!rootPath || !storage) return;
  const key = getDraftStorageKey(rootPath);

  // Filter valid dirty entries within per-entry size cap, sorted newest-first
  const entries = Object.values(drafts)
    .filter(
      (entry) =>
        isValidDraftEntry(entry) &&
        entry.content !== entry.baseSavedContent &&
        entryCharSize(entry) <= MAX_SINGLE_DRAFT_CHARS,
    )
    .sort((a, b) => b.updatedAt - a.updatedAt);

  // Enforce aggregate budget by keeping most recently updated drafts
  const kept: UnsavedDraftEntry[] = [];
  let totalChars = 0;
  for (const entry of entries) {
    const size = entryCharSize(entry);
    if (totalChars + size > MAX_TOTAL_DRAFT_CHARS) continue;
    kept.push(entry);
    totalChars += size;
  }

  if (kept.length === 0) {
    try {
      storage.removeItem(key);
    } catch {
      // Ignore storage cleanup errors
    }
    return;
  }

  // Write with graceful QuotaExceededError fallback (evicting oldest entries)
  const working = [...kept];
  while (working.length > 0) {
    const payload: Record<string, UnsavedDraftEntry> = {};
    for (const entry of working) {
      payload[entry.path] = entry;
    }
    try {
      storage.setItem(key, JSON.stringify(payload));
      return;
    } catch {
      working.pop();
    }
  }
}

export function getUnsavedDraft(
  rootPath: string,
  relPath: string,
  storage: DraftStorageLike | null = getDefaultDraftStorage(),
): UnsavedDraftEntry | null {
  if (!rootPath || !relPath) return null;
  const drafts = readUnsavedDrafts(rootPath, storage);
  return drafts[relPath] ?? null;
}

export function hasUnsavedDraft(
  rootPath: string,
  relPath: string,
  storage: DraftStorageLike | null = getDefaultDraftStorage(),
): boolean {
  return getUnsavedDraft(rootPath, relPath, storage) !== null;
}

export function removeUnsavedDraft(
  rootPath: string,
  relPath: string,
  storage: DraftStorageLike | null = getDefaultDraftStorage(),
): void {
  if (!rootPath || !relPath || !storage) return;
  const drafts = readUnsavedDrafts(rootPath, storage);
  if (!(relPath in drafts)) return;
  delete drafts[relPath];
  writeUnsavedDrafts(rootPath, drafts, storage);
}

export function removeUnsavedDraftsUnderFolder(
  rootPath: string,
  folderPath: string,
  storage: DraftStorageLike | null = getDefaultDraftStorage(),
): void {
  if (!rootPath || !folderPath || !storage) return;
  const prefix = `${folderPath}/`;
  const drafts = readUnsavedDrafts(rootPath, storage);
  let changed = false;
  for (const path of Object.keys(drafts)) {
    if (path === folderPath || path.startsWith(prefix)) {
      delete drafts[path];
      changed = true;
    }
  }
  if (changed) {
    writeUnsavedDrafts(rootPath, drafts, storage);
  }
}

export function renameUnsavedDraft(
  rootPath: string,
  oldPath: string,
  newPath: string,
  storage: DraftStorageLike | null = getDefaultDraftStorage(),
): void {
  if (!rootPath || !oldPath || !newPath || oldPath === newPath || !storage) {
    return;
  }
  const drafts = readUnsavedDrafts(rootPath, storage);
  const existing = drafts[oldPath];
  if (!existing) return;
  delete drafts[oldPath];
  drafts[newPath] = {
    ...existing,
    path: newPath,
    updatedAt: Date.now(),
  };
  writeUnsavedDrafts(rootPath, drafts, storage);
}

export function renameUnsavedDraftsUnderFolder(
  rootPath: string,
  oldFolder: string,
  newFolder: string,
  storage: DraftStorageLike | null = getDefaultDraftStorage(),
): void {
  if (
    !rootPath ||
    !oldFolder ||
    !newFolder ||
    oldFolder === newFolder ||
    !storage
  ) {
    return;
  }
  const prefix = `${oldFolder}/`;
  const drafts = readUnsavedDrafts(rootPath, storage);
  let changed = false;
  for (const [path, entry] of Object.entries({ ...drafts })) {
    if (path.startsWith(prefix)) {
      const nextPath = `${newFolder}/${path.slice(prefix.length)}`;
      delete drafts[path];
      drafts[nextPath] = {
        ...entry,
        path: nextPath,
        updatedAt: Date.now(),
      };
      changed = true;
    }
  }
  if (changed) {
    writeUnsavedDrafts(rootPath, drafts, storage);
  }
}

/**
 * Merges currently loaded documents into the workspace's persisted draft map.
 * Unloaded background documents keep any previously stored draft intact so
 * consecutive HMR/reloads never discard background unsaved buffers.
 */
export function syncLoadedDocumentDrafts(
  rootPath: string,
  loadedDocs: readonly LoadedDocDraftSnapshot[],
  storage: DraftStorageLike | null = getDefaultDraftStorage(),
  now = Date.now(),
): void {
  if (!rootPath || !storage) return;
  const drafts = readUnsavedDrafts(rootPath, storage);
  let changed = false;

  for (const doc of loadedDocs) {
    if (!doc.path) continue;
    if (doc.dirty && doc.content !== doc.savedContent) {
      const prev = drafts[doc.path];
      if (
        !prev ||
        prev.content !== doc.content ||
        prev.baseSavedContent !== doc.savedContent
      ) {
        drafts[doc.path] = {
          path: doc.path,
          content: doc.content,
          baseSavedContent: doc.savedContent,
          updatedAt: now,
        };
        changed = true;
      }
    } else if (doc.path in drafts) {
      delete drafts[doc.path];
      changed = true;
    }
  }

  if (changed) {
    writeUnsavedDrafts(rootPath, drafts, storage);
  }
}

/**
 * Pure decision function for restoring a saved draft against current disk
 * content when a document is loaded after a renderer reload / HMR.
 */
export function decideDraftRestore(
  draft: UnsavedDraftEntry,
  diskContent: string,
): DraftRestoreDecision {
  if (
    draft.content === diskContent ||
    draft.content === draft.baseSavedContent
  ) {
    return {
      action: "clear-stale",
      content: diskContent,
      savedContent: diskContent,
    };
  }
  if (diskContent === draft.baseSavedContent) {
    return {
      action: "restore-dirty",
      content: draft.content,
      savedContent: diskContent,
      externalConflictContent: null,
    };
  }
  return {
    action: "restore-conflict",
    content: draft.content,
    savedContent: draft.baseSavedContent,
    externalConflictContent: diskContent,
  };
}
