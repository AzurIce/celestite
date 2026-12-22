import { afterEach, describe, expect, test } from "bun:test";
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  formatDeduplicatedName,
  importExternalMemoryFilesIntoRoot,
  importExternalPathsIntoRoot,
  isAllowedAppNavigation,
  resolveImportTargetDir,
} from "./externalImport";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe("externalImport", () => {
  test("imports single and multiple external files into root and nested target directories", async () => {
    const vault = await makeTempDir("celestite-vault-");
    const external = await makeTempDir("celestite-ext-");

    const fileA = join(external, "alpha.md");
    const fileB = join(external, "diagram.png");
    await writeFile(fileA, "# Alpha\n", "utf8");
    await writeFile(fileB, new Uint8Array([0x89, 0x50, 0x4e, 0x47]));

    const rootResult = await importExternalPathsIntoRoot(vault, "", [fileA]);
    expect(rootResult.skipped).toEqual([]);
    expect(rootResult.imported).toEqual([
      { kind: "file", path: "alpha.md", sourceName: "alpha.md" },
    ]);
    expect(await readFile(join(vault, "alpha.md"), "utf8")).toBe("# Alpha\n");

    const nestedResult = await importExternalPathsIntoRoot(
      vault,
      "notes/assets",
      [fileA, fileB],
    );
    expect(nestedResult.skipped).toEqual([]);
    expect(nestedResult.imported).toEqual([
      {
        kind: "file",
        path: "notes/assets/alpha.md",
        sourceName: "alpha.md",
      },
      {
        kind: "file",
        path: "notes/assets/diagram.png",
        sourceName: "diagram.png",
      },
    ]);
    expect(
      Array.from(await readFile(join(vault, "notes/assets/diagram.png"))),
    ).toEqual([0x89, 0x50, 0x4e, 0x47]);
  });

  test("recursively imports directories and preserves nested structure", async () => {
    const vault = await makeTempDir("celestite-vault-");
    const external = await makeTempDir("celestite-ext-");

    const bundle = join(external, "research");
    await mkdir(join(bundle, "sub/deep"), { recursive: true });
    await writeFile(join(bundle, "index.md"), "root note", "utf8");
    await writeFile(join(bundle, "sub/deep/data.txt"), "deep data", "utf8");

    const res = await importExternalPathsIntoRoot(vault, "imports", [bundle]);
    expect(res.skipped).toEqual([]);
    expect(res.imported).toEqual([
      { kind: "folder", path: "imports/research", sourceName: "research" },
    ]);
    expect(
      await readFile(join(vault, "imports/research/index.md"), "utf8"),
    ).toBe("root note");
    expect(
      await readFile(join(vault, "imports/research/sub/deep/data.txt"), "utf8"),
    ).toBe("deep data");
  });

  test("deduplicates colliding file and folder names without overwriting existing entries", async () => {
    const vault = await makeTempDir("celestite-vault-");
    const external = await makeTempDir("celestite-ext-");

    await writeFile(join(vault, "photo.png"), "original-0", "utf8");
    await writeFile(join(vault, "photo (1).png"), "original-1", "utf8");
    await mkdir(join(vault, "docs.v1"));
    await writeFile(join(vault, "docs.v1/keep.txt"), "keep", "utf8");

    const extPhoto = join(external, "photo.png");
    await writeFile(extPhoto, "incoming", "utf8");
    const extDir = join(external, "docs.v1");
    await mkdir(extDir);
    await writeFile(join(extDir, "new.txt"), "new", "utf8");

    const res = await importExternalPathsIntoRoot(vault, "", [
      extPhoto,
      extDir,
    ]);
    expect(res.skipped).toEqual([]);
    expect(res.imported).toEqual([
      { kind: "file", path: "photo (2).png", sourceName: "photo.png" },
      { kind: "folder", path: "docs.v1 (1)", sourceName: "docs.v1" },
    ]);
    expect(await readFile(join(vault, "photo.png"), "utf8")).toBe("original-0");
    expect(await readFile(join(vault, "photo (1).png"), "utf8")).toBe(
      "original-1",
    );
    expect(await readFile(join(vault, "photo (2).png"), "utf8")).toBe(
      "incoming",
    );
    expect(await readFile(join(vault, "docs.v1/keep.txt"), "utf8")).toBe(
      "keep",
    );
    expect(await readFile(join(vault, "docs.v1 (1)/new.txt"), "utf8")).toBe(
      "new",
    );

    expect(formatDeduplicatedName(".gitignore", 1, false)).toBe(
      ".gitignore (1)",
    );
    expect(formatDeduplicatedName("Makefile", 2, false)).toBe("Makefile (2)");
    expect(formatDeduplicatedName("v1.2", 1, true)).toBe("v1.2 (1)");
  });

  test("prevents copying a folder into itself or one of its descendant directories", async () => {
    const vault = await makeTempDir("celestite-vault-");
    const subDir = join(vault, "project");
    const nestedDir = join(subDir, "nested");
    await mkdir(nestedDir, { recursive: true });
    await writeFile(join(subDir, "a.md"), "a", "utf8");

    const intoSelf = await importExternalPathsIntoRoot(vault, "project", [
      subDir,
    ]);
    expect(intoSelf.imported).toEqual([]);
    expect(intoSelf.skipped).toHaveLength(1);
    expect(intoSelf.skipped[0]?.reason).toContain("into itself");

    const intoDescendant = await importExternalPathsIntoRoot(
      vault,
      "project/nested",
      [subDir],
    );
    expect(intoDescendant.imported).toEqual([]);
    expect(intoDescendant.skipped).toHaveLength(1);
    expect(intoDescendant.skipped[0]?.reason).toContain("into itself");

    const vaultIntoSub = await importExternalPathsIntoRoot(vault, "project", [
      vault,
    ]);
    expect(vaultIntoSub.imported).toEqual([]);
    expect(vaultIntoSub.skipped).toHaveLength(1);
  });

  test("rejects target directories escaping the vault root via traversal or symlinks", async () => {
    const vault = await makeTempDir("celestite-vault-");
    const outside = await makeTempDir("celestite-outside-");

    await expect(resolveImportTargetDir(vault, "../escape")).rejects.toThrow();
    await expect(
      resolveImportTargetDir(vault, "notes/../../escape"),
    ).rejects.toThrow();
    await expect(resolveImportTargetDir(vault, "/etc")).rejects.toThrow();
    await expect(resolveImportTargetDir(vault, "a\\b")).rejects.toThrow();

    await symlink(outside, join(vault, "link-out"));
    await expect(resolveImportTargetDir(vault, "link-out")).rejects.toThrow(
      "symlink escapes workspace root",
    );
    await expect(resolveImportTargetDir(vault, "link-out/sub")).rejects.toThrow(
      "symlink escapes workspace root",
    );
  });

  test("skips top-level and nested symlinks without creating symlinks or leaking external files", async () => {
    const vault = await makeTempDir("celestite-vault-");
    const external = await makeTempDir("celestite-ext-");
    const secret = join(external, "secret.txt");
    await writeFile(secret, "top-secret", "utf8");

    const topSymlink = join(external, "top-link.txt");
    await symlink(secret, topSymlink);

    const folder = join(external, "bundle");
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, "safe.md"), "safe content", "utf8");
    await symlink(secret, join(folder, "leak.txt"));
    await symlink(join(external, "does-not-exist"), join(folder, "broken.txt"));
    await symlink(folder, join(folder, "loop"));

    const res = await importExternalPathsIntoRoot(vault, "", [
      topSymlink,
      folder,
    ]);
    expect(res.imported).toEqual([
      { kind: "folder", path: "bundle", sourceName: "bundle" },
    ]);
    // top-link.txt + leak.txt + broken.txt + loop
    expect(res.skipped).toHaveLength(4);
    expect(await readFile(join(vault, "bundle/safe.md"), "utf8")).toBe(
      "safe content",
    );
    await expect(lstat(join(vault, "top-link.txt"))).rejects.toThrow();
    await expect(lstat(join(vault, "bundle/leak.txt"))).rejects.toThrow();
    await expect(lstat(join(vault, "bundle/broken.txt"))).rejects.toThrow();
    await expect(lstat(join(vault, "bundle/loop"))).rejects.toThrow();
  });

  test("skips directories when allowDirectories is false", async () => {
    const vault = await makeTempDir("celestite-vault-");
    const external = await makeTempDir("celestite-ext-");

    const dir = join(external, "folder");
    const file = join(external, "note.md");
    await mkdir(dir);
    await writeFile(file, "hello", "utf8");

    const res = await importExternalPathsIntoRoot(
      vault,
      ".celestite/assets",
      [dir, file],
      { allowDirectories: false },
    );
    expect(res.imported).toEqual([
      {
        kind: "file",
        path: ".celestite/assets/note.md",
        sourceName: "note.md",
      },
    ]);
    expect(res.skipped).toHaveLength(1);
    expect(res.skipped[0]?.reason).toContain("Folders cannot be dropped");
  });

  test("imports memory fallback files with deduplication, filename validation, and size limits", async () => {
    const vault = await makeTempDir("celestite-vault-");
    await writeFile(join(vault, "clip.png"), "existing", "utf8");

    const res = await importExternalMemoryFilesIntoRoot(
      vault,
      "",
      [
        { name: "clip.png", bytes: new Uint8Array([1, 2, 3]) },
        { name: "../evil.txt", bytes: new Uint8Array([4]) },
        { name: "huge.bin", bytes: new Uint8Array(20) },
        { name: "ok.txt", bytes: new TextEncoder().encode("hello") },
      ],
      { maxFileBytes: 10, maxTotalBytes: 15 },
    );

    expect(res.imported).toEqual([
      { kind: "file", path: "clip (1).png", sourceName: "clip.png" },
      { kind: "file", path: "ok.txt", sourceName: "ok.txt" },
    ]);
    expect(res.skipped).toHaveLength(2);
    expect(res.skipped[0]?.source).toBe("../evil.txt");
    expect(res.skipped[1]?.source).toBe("huge.bin");
    expect(await readFile(join(vault, "clip.png"), "utf8")).toBe("existing");
    expect(Array.from(await readFile(join(vault, "clip (1).png")))).toEqual([
      1, 2, 3,
    ]);
    expect(await readFile(join(vault, "ok.txt"), "utf8")).toBe("hello");
  });

  test("isAllowedAppNavigation permits only app entry URL and blocks dropped file/external URLs", () => {
    const prodEntry = "file:///app/out/renderer/index.html";
    expect(isAllowedAppNavigation(prodEntry, prodEntry)).toBe(true);
    expect(isAllowedAppNavigation("file:///tmp/photo.png", prodEntry)).toBe(
      false,
    );
    expect(isAllowedAppNavigation("https://example.com", prodEntry)).toBe(
      false,
    );

    const devEntry = "http://localhost:5173/";
    expect(isAllowedAppNavigation("http://localhost:5173/", devEntry)).toBe(
      true,
    );
    expect(isAllowedAppNavigation("file:///tmp/photo.png", devEntry)).toBe(
      false,
    );
    expect(
      isAllowedAppNavigation("http://localhost:5173/other", devEntry),
    ).toBe(false);
    expect(isAllowedAppNavigation("not-a-url", devEntry)).toBe(false);
  });
});
