import { describe, expect, it } from "bun:test";
import {
  decideDraftRestore,
  getDraftStorageKey,
  getUnsavedDraft,
  hasUnsavedDraft,
  MAX_SINGLE_DRAFT_CHARS,
  MAX_TOTAL_DRAFT_CHARS,
  readUnsavedDrafts,
  removeUnsavedDraft,
  removeUnsavedDraftsUnderFolder,
  renameUnsavedDraft,
  renameUnsavedDraftsUnderFolder,
  syncLoadedDocumentDrafts,
  writeUnsavedDrafts,
  type DraftStorageLike,
} from "./draftStorage";

function createMemoryStorage(options?: {
  quotaChars?: number;
}): DraftStorageLike & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem(key: string) {
      return data.has(key) ? data.get(key)! : null;
    },
    setItem(key: string, value: string) {
      if (
        options?.quotaChars !== undefined &&
        value.length > options.quotaChars
      ) {
        throw new Error("QuotaExceededError");
      }
      data.set(key, value);
    },
    removeItem(key: string) {
      data.delete(key);
    },
  };
}

describe("draftStorage pure helpers", () => {
  it("decides restore-dirty, restore-conflict, and clear-stale accurately", () => {
    const draft = {
      path: "note.md",
      content: "my unsaved draft",
      baseSavedContent: "v1",
      updatedAt: 1000,
    };

    // Disk unchanged since reload -> seamlessly restore dirty draft
    expect(decideDraftRestore(draft, "v1")).toEqual({
      action: "restore-dirty",
      content: "my unsaved draft",
      savedContent: "v1",
      externalConflictContent: null,
    });

    // Disk ALSO changed externally -> restore draft with conflict banner
    expect(decideDraftRestore(draft, "external v2")).toEqual({
      action: "restore-conflict",
      content: "my unsaved draft",
      savedContent: "v1",
      externalConflictContent: "external v2",
    });

    // Disk already matches draft content -> clear stale draft cleanly
    expect(decideDraftRestore(draft, "my unsaved draft")).toEqual({
      action: "clear-stale",
      content: "my unsaved draft",
      savedContent: "my unsaved draft",
    });
  });

  it("syncs loaded dirty/clean docs while preserving unloaded background drafts across reloads", () => {
    const storage = createMemoryStorage();
    const root = "/vault/alpha";

    // Initial dirty state for two files
    syncLoadedDocumentDrafts(
      root,
      [
        {
          path: "a.md",
          content: "a dirty",
          savedContent: "a base",
          dirty: true,
        },
        {
          path: "b.md",
          content: "b dirty",
          savedContent: "b base",
          dirty: true,
        },
      ],
      storage,
      1000,
    );

    expect(hasUnsavedDraft(root, "a.md", storage)).toBe(true);
    expect(hasUnsavedDraft(root, "b.md", storage)).toBe(true);

    // After HMR #1, only a.md is loaded; b.md is still an unloaded background tab.
    // Editing a.md must NOT drop b.md's stored draft!
    syncLoadedDocumentDrafts(
      root,
      [
        {
          path: "a.md",
          content: "a dirty v2",
          savedContent: "a base",
          dirty: true,
        },
      ],
      storage,
      2000,
    );

    expect(getUnsavedDraft(root, "a.md", storage)?.content).toBe("a dirty v2");
    expect(getUnsavedDraft(root, "b.md", storage)?.content).toBe("b dirty");

    // Reverting a.md to clean removes only a.md, keeping b.md
    syncLoadedDocumentDrafts(
      root,
      [
        {
          path: "a.md",
          content: "a base",
          savedContent: "a base",
          dirty: false,
        },
      ],
      storage,
      3000,
    );
    expect(hasUnsavedDraft(root, "a.md", storage)).toBe(false);
    expect(hasUnsavedDraft(root, "b.md", storage)).toBe(true);

    // Cleaning b.md removes the entire storage key cleanly
    removeUnsavedDraft(root, "b.md", storage);
    expect(storage.data.has(getDraftStorageKey(root))).toBe(false);
  });

  it("enforces per-entry and total size caps and handles QuotaExceededError by evicting oldest drafts", () => {
    const storage = createMemoryStorage();
    const root = "/vault/sized";

    // Oversized single entry is skipped safely
    writeUnsavedDrafts(
      root,
      {
        "huge.md": {
          path: "huge.md",
          content: "x".repeat(MAX_SINGLE_DRAFT_CHARS + 10),
          baseSavedContent: "",
          updatedAt: 5000,
        },
        "small.md": {
          path: "small.md",
          content: "hello",
          baseSavedContent: "",
          updatedAt: 1000,
        },
      },
      storage,
    );
    expect(hasUnsavedDraft(root, "huge.md", storage)).toBe(false);
    expect(hasUnsavedDraft(root, "small.md", storage)).toBe(true);

    // Total size cap keeps newest drafts and evicts oldest
    const chunk = "z".repeat(Math.floor(MAX_SINGLE_DRAFT_CHARS * 0.9));
    const entries: Record<
      string,
      {
        path: string;
        content: string;
        baseSavedContent: string;
        updatedAt: number;
      }
    > = {};
    for (let i = 1; i <= 5; i++) {
      entries[`f${i}.md`] = {
        path: `f${i}.md`,
        content: chunk,
        baseSavedContent: "",
        updatedAt: i * 100,
      };
    }
    writeUnsavedDrafts(root, entries, storage);
    const persisted = readUnsavedDrafts(root, storage);
    expect(Object.keys(persisted).length).toBeLessThan(5);
    expect(persisted["f5.md"]).toBeDefined();
    expect(persisted["f1.md"]).toBeUndefined();
    expect(
      Object.values(persisted).reduce(
        (sum, d) => sum + d.content.length + d.baseSavedContent.length,
        0,
      ),
    ).toBeLessThanOrEqual(MAX_TOTAL_DRAFT_CHARS);

    // QuotaExceededError retries by dropping oldest entries without throwing
    const tinyQuotaStorage = createMemoryStorage({ quotaChars: 140 });
    writeUnsavedDrafts(
      root,
      {
        "old.md": {
          path: "old.md",
          content: "old content",
          baseSavedContent: "old",
          updatedAt: 10,
        },
        "new.md": {
          path: "new.md",
          content: "new content",
          baseSavedContent: "new",
          updatedAt: 20,
        },
      },
      tinyQuotaStorage,
    );
    const afterQuota = readUnsavedDrafts(root, tinyQuotaStorage);
    expect(afterQuota["new.md"]?.content).toBe("new content");
    expect(afterQuota["old.md"]).toBeUndefined();
  });

  it("migrates and cleans up drafts on file and folder renames/deletes", () => {
    const storage = createMemoryStorage();
    const root = "/vault/paths";

    syncLoadedDocumentDrafts(
      root,
      [
        { path: "a.md", content: "a1", savedContent: "a0", dirty: true },
        {
          path: "dir/sub/x.md",
          content: "x1",
          savedContent: "x0",
          dirty: true,
        },
      ],
      storage,
      100,
    );

    renameUnsavedDraft(root, "a.md", "renamed.md", storage);
    expect(hasUnsavedDraft(root, "a.md", storage)).toBe(false);
    expect(getUnsavedDraft(root, "renamed.md", storage)?.content).toBe("a1");

    renameUnsavedDraftsUnderFolder(root, "dir", "archive", storage);
    expect(hasUnsavedDraft(root, "dir/sub/x.md", storage)).toBe(false);
    expect(getUnsavedDraft(root, "archive/sub/x.md", storage)?.content).toBe(
      "x1",
    );

    removeUnsavedDraftsUnderFolder(root, "archive", storage);
    expect(hasUnsavedDraft(root, "archive/sub/x.md", storage)).toBe(false);
    expect(hasUnsavedDraft(root, "renamed.md", storage)).toBe(true);
  });
});
