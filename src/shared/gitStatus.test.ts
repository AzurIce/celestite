import { describe, expect, test } from "bun:test";
import type { GitStatusSnapshot } from "./ipc";
import {
  createGitStatusIndex,
  EMPTY_GIT_STATUS,
  getGitStatusBadge,
  getGitStatusLabel,
  mergeGitStatus,
  normalizeGitRelPath,
  resolveGitStatus,
  sameGitStatusSnapshot,
} from "./gitStatus";

describe("shared gitStatus helpers", () => {
  test("normalizeGitRelPath cleans leading/trailing slashes, dot prefix, and backslashes", () => {
    expect(normalizeGitRelPath("scopes/default/AI/index.md")).toBe(
      "scopes/default/AI/index.md",
    );
    expect(normalizeGitRelPath("./scopes\\default//AI/")).toBe(
      "scopes/default/AI",
    );
    expect(normalizeGitRelPath("/README.md/")).toBe("README.md");
    expect(normalizeGitRelPath("   /  ")).toBe("");
  });

  test("returns undefined for all paths when not a git repo or snapshot is missing", () => {
    expect(resolveGitStatus(null, "README.md")).toBeUndefined();
    expect(resolveGitStatus(undefined, "README.md")).toBeUndefined();
    expect(
      resolveGitStatus(
        {
          ...EMPTY_GIT_STATUS,
          statuses: { "README.md": "modified" },
        },
        "README.md",
      ),
    ).toBeUndefined();
  });

  test("resolves direct file statuses and bubbles dirty status up to parent folders by weight", () => {
    const snapshot: GitStatusSnapshot = {
      isRepo: true,
      statuses: {
        "scopes/default/AI/index.md": "modified",
        "scopes/default/Models/new.md": "added",
        "scopes/default/Projects/conflict.md": "conflict",
        "scopes/default/Projects/other.md": "modified",
        "scopes/default/ignored-only/secret.tmp": "ignored",
      },
      ignoredDirs: [],
      untrackedDirs: [],
    };

    const index = createGitStatusIndex(snapshot);

    // Direct files
    expect(index.get("scopes/default/AI/index.md")).toBe("modified");
    expect(index.get("scopes/default/Models/new.md")).toBe("added");
    expect(index.get("scopes/default/Projects/conflict.md")).toBe("conflict");
    expect(index.get("scopes/default/ignored-only/secret.tmp")).toBe("ignored");
    expect(index.get("scopes/default/clean.md")).toBeUndefined();

    // Parent folder bubbling & weight precedence (conflict > modified > added)
    expect(index.get("scopes/default/AI")).toBe("modified");
    expect(index.get("scopes/default/Models")).toBe("added");
    expect(index.get("scopes/default/Projects")).toBe("conflict");
    expect(index.get("scopes/default")).toBe("conflict");
    expect(index.get("scopes")).toBe("conflict");

    // Ignored files do NOT bubble up to parent directory
    expect(index.get("scopes/default/ignored-only")).toBeUndefined();

    // Normalized lookups match the same entries
    expect(index.get("./scopes\\default/AI/index.md")).toBe("modified");
  });

  test("handles ignoredDirs and untrackedDirs inheritance and parent bubbling", () => {
    const snapshot: GitStatusSnapshot = {
      isRepo: true,
      statuses: {
        "build/tracked.md": "modified",
      },
      ignoredDirs: ["__Notist/__pycache__", "build"],
      untrackedDirs: ["scopes/default/new-folder"],
    };

    const index = createGitStatusIndex(snapshot);

    // Ignored dir and descendants
    expect(index.get("__Notist/__pycache__")).toBe("ignored");
    expect(index.get("__Notist/__pycache__/mod.pyc")).toBe("ignored");
    expect(index.get("__Notist/__pycache__/nested/a.pyc")).toBe("ignored");
    // Ignored dir does not taint parent
    expect(index.get("__Notist")).toBeUndefined();

    // Direct tracked change inside ignored dir takes precedence over ignored
    expect(index.get("build/tracked.md")).toBe("modified");
    expect(index.get("build")).toBe("modified");
    expect(index.get("build/untracked.o")).toBe("ignored");

    // Untracked dir, its descendants, and its ancestors become "added"
    expect(index.get("scopes/default/new-folder")).toBe("added");
    expect(index.get("scopes/default/new-folder/child.md")).toBe("added");
    expect(index.get("scopes/default/new-folder/sub/deep.md")).toBe("added");
    expect(index.get("scopes/default")).toBe("added");
    expect(index.get("scopes")).toBe("added");
  });

  test("mergeGitStatus and sameGitStatusSnapshot follow exact weight and equality semantics", () => {
    expect(mergeGitStatus(undefined, "added")).toBe("added");
    expect(mergeGitStatus("ignored", "added")).toBe("added");
    expect(mergeGitStatus("added", "modified")).toBe("modified");
    expect(mergeGitStatus("modified", "added")).toBe("modified");
    expect(mergeGitStatus("modified", "conflict")).toBe("conflict");

    const a: GitStatusSnapshot = {
      isRepo: true,
      statuses: { "a.md": "modified" },
      ignoredDirs: ["dist"],
      untrackedDirs: ["drafts"],
    };
    const b: GitStatusSnapshot = {
      isRepo: true,
      statuses: { "a.md": "modified" },
      ignoredDirs: ["dist"],
      untrackedDirs: ["drafts"],
    };
    expect(sameGitStatusSnapshot(a, b)).toBe(true);
    expect(
      sameGitStatusSnapshot(a, { ...b, statuses: { "a.md": "added" } }),
    ).toBe(false);
    expect(
      sameGitStatusSnapshot(a, { ...b, untrackedDirs: ["drafts", "tmp"] }),
    ).toBe(false);
    expect(sameGitStatusSnapshot(a, { ...b, isRepo: false })).toBe(false);
  });

  test("getGitStatusBadge and getGitStatusLabel map statuses cleanly", () => {
    expect(getGitStatusBadge("modified")).toBe("M");
    expect(getGitStatusBadge("added")).toBe("A");
    expect(getGitStatusBadge("conflict")).toBe("!");
    expect(getGitStatusBadge("ignored")).toBeNull();
    expect(getGitStatusBadge(undefined)).toBeNull();

    expect(getGitStatusLabel("modified", "file")).toBeTruthy();
    expect(getGitStatusLabel("modified", "folder")).toBeTruthy();
    expect(getGitStatusLabel("ignored", "file")).toBeTruthy();
    expect(getGitStatusLabel(undefined)).toBeUndefined();
  });
});
