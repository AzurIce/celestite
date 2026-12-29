import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_WORKSPACE_SETTINGS } from "../shared/ipc";
import { LspManager } from "./lsp";
import { isAbortError, listAllFilesInRoot, searchVaultInRoot } from "./search";
import {
  ForbiddenPathError,
  handleWorkspaceAssetRequest,
  ReadOnlyWorkspaceError,
  WorkspaceCore,
} from "./workspaceCore";

const tempDirs: string[] = [];

async function createTempVault(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "celestite-core-test-"));
  tempDirs.push(dir);
  await mkdir(join(dir, "notes"), { recursive: true });
  await mkdir(join(dir, "projects"), { recursive: true });
  await mkdir(join(dir, ".git"), { recursive: true });
  await mkdir(join(dir, "node_modules/pkg"), { recursive: true });

  await writeFile(
    join(dir, "notes/intro.not"),
    "# Celestite Intro\nHello 世界 Celestite search\nSecond line with CELESTITE\n",
  );
  await writeFile(
    join(dir, "projects/spec.md"),
    "Architecture spec for Celestite headless server\n",
  );
  await writeFile(join(dir, ".env"), "SECRET_KEY=CelestiteTopSecret\n");
  await writeFile(
    join(dir, "notes/.env.local"),
    "LOCAL_SECRET=CelestiteLocalSecret\n",
  );
  await writeFile(join(dir, ".git/HEAD"), "ref: refs/heads/Celestite\n");
  await writeFile(
    join(dir, "node_modules/pkg/index.js"),
    "export const x = 'Celestite';\n",
  );
  await writeFile(
    join(dir, "notes/binary.dat"),
    Buffer.from([0x43, 0x65, 0x6c, 0x00, 0x01, 0x02]),
  );
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

const hasRipgrep = Boolean(Bun.which("rg"));

describe("searchVaultInRoot & listAllFilesInRoot", () => {
  for (const mode of ["rg", "node"] as const) {
    test.skipIf(mode === "rg" && !hasRipgrep)(
      `searches vault accurately and skips sensitive/ignored/binary files (${mode})`,
      async () => {
        const vault = await createTempVault();
        const outside = await mkdtemp(join(tmpdir(), "celestite-outside-"));
        tempDirs.push(outside);
        await writeFile(join(outside, "leak.md"), "Celestite outside secret\n");
        await symlink(join(outside, "leak.md"), join(vault, "notes/escape.md"));

        const opts =
          mode === "node"
            ? { forceNodeFallback: true }
            : { forceNodeFallback: false };

        const res = await searchVaultInRoot(vault, "celestite", opts);
        expect(res.engine).toBe(mode);
        const paths = new Set(res.matches.map((m) => m.path));
        expect(paths.has("notes/intro.not")).toBe(true);
        expect(paths.has("projects/spec.md")).toBe(true);
        // Blocked sensitive & ignored & binary & escaping symlink must never appear
        expect(paths.has(".env")).toBe(false);
        expect(paths.has("notes/.env.local")).toBe(false);
        expect(paths.has(".git/HEAD")).toBe(false);
        expect(paths.has("node_modules/pkg/index.js")).toBe(false);
        expect(paths.has("notes/binary.dat")).toBe(false);
        expect(paths.has("notes/escape.md")).toBe(false);

        // Verify CJK line match offsets accurately slice the match text
        const cjkMatch = res.matches.find(
          (m) => m.path === "notes/intro.not" && m.line === 2,
        );
        expect(cjkMatch).toBeDefined();
        expect(
          cjkMatch!.lineText.slice(cjkMatch!.matchStart, cjkMatch!.matchEnd),
        ).toBe("Celestite");

        // Scope filter
        const scoped = await searchVaultInRoot(vault, "celestite", {
          ...opts,
          scope: "projects",
        });
        expect(
          scoped.matches.every((m) => m.path.startsWith("projects/")),
        ).toBe(true);
        expect(scoped.matches.length).toBe(1);

        // Case sensitive
        const sensitive = await searchVaultInRoot(vault, "CELESTITE", {
          ...opts,
          caseSensitive: true,
        });
        expect(sensitive.matches.length).toBe(1);
        expect(sensitive.matches[0]?.line).toBe(3);

        // Max results truncation
        const limited = await searchVaultInRoot(vault, "celestite", {
          ...opts,
          maxResults: 2,
        });
        expect(limited.matches.length).toBe(2);
        expect(limited.truncated).toBe(true);
      },
    );
  }

  test("falls back gracefully to node engine when rg binary is missing", async () => {
    const vault = await createTempVault();
    const res = await searchVaultInRoot(vault, "Architecture", {
      rgBin: "nonexistent-rg-binary-for-test",
    });
    expect(res.engine).toBe("node");
    expect(res.matches.length).toBe(1);
    expect(res.matches[0]?.path).toBe("projects/spec.md");
  });

  test("listAllFilesInRoot returns sorted safe relative paths and honors scope", async () => {
    const vault = await createTempVault();
    const all = await listAllFilesInRoot(vault);
    expect(all).toEqual([
      "notes/binary.dat",
      "notes/intro.not",
      "projects/spec.md",
    ]);

    const scoped = await listAllFilesInRoot(vault, "notes");
    expect(scoped).toEqual(["notes/binary.dat", "notes/intro.not"]);
  });

  for (const mode of ["rg", "node"] as const) {
    test.skipIf(mode === "rg" && !hasRipgrep)(
      `supports wholeWord, regex, invalidRegex, include/exclude globs, .gitignore, and includeHidden (${mode})`,
      async () => {
        const vault = await createTempVault();
        await mkdir(join(vault, ".notes"), { recursive: true });
        await mkdir(join(vault, "ignored_dir"), { recursive: true });
        await writeFile(
          join(vault, ".gitignore"),
          "ignored_dir/\n*.ignored.md\n",
        );
        await writeFile(
          join(vault, "ignored_dir/skip.md"),
          "NeedleWord inside ignored dir\n",
        );
        await writeFile(
          join(vault, "notes/temp.ignored.md"),
          "NeedleWord inside ignored file\n",
        );
        await writeFile(
          join(vault, ".notes/hidden.md"),
          "NeedleWord inside hidden note\n",
        );
        await writeFile(
          join(vault, "notes/words.md"),
          "cat category concat\nSpec 42 ready\n",
        );

        const baseOpts =
          mode === "node"
            ? { forceNodeFallback: true }
            : { forceNodeFallback: false };

        // 1. Respect .gitignore by default in both listAllFilesInRoot and searchVaultInRoot
        const indexedDefault = await listAllFilesInRoot(vault, baseOpts);
        expect(indexedDefault).not.toContain("ignored_dir/skip.md");
        expect(indexedDefault).not.toContain("notes/temp.ignored.md");
        expect(indexedDefault).not.toContain(".notes/hidden.md");

        const indexedNoIgnore = await listAllFilesInRoot(vault, {
          ...baseOpts,
          respectGitignore: false,
          includeHidden: true,
        });
        expect(indexedNoIgnore).toContain("ignored_dir/skip.md");
        expect(indexedNoIgnore).toContain("notes/temp.ignored.md");
        expect(indexedNoIgnore).toContain(".notes/hidden.md");
        // Sensitive paths remain hard-blocked even with includeHidden + no-ignore
        expect(indexedNoIgnore).not.toContain(".env");
        expect(indexedNoIgnore).not.toContain(".git/HEAD");
        expect(indexedNoIgnore).not.toContain("notes/.env.local");

        // 2. Whole word
        const whole = await searchVaultInRoot(vault, "cat", {
          ...baseOpts,
          wholeWord: true,
        });
        expect(whole.matches.length).toBe(1);
        expect(whole.fileCount).toBe(1);
        expect(whole.matches[0]?.path).toBe("notes/words.md");

        // 3. Regex & invalidRegex
        const rx = await searchVaultInRoot(vault, "Spec\\s+\\d+", {
          ...baseOpts,
          regex: true,
        });
        expect(rx.invalidRegex).toBeUndefined();
        expect(rx.matches.length).toBe(1);
        expect(rx.matches[0]?.path).toBe("notes/words.md");

        const badRx = await searchVaultInRoot(vault, "[unclosed", {
          ...baseOpts,
          regex: true,
        });
        expect(typeof badRx.invalidRegex).toBe("string");
        expect(badRx.invalidRegex!.length).toBeGreaterThan(0);
        expect(badRx.matches).toEqual([]);

        // 4. Include / exclude globs
        const onlyNot = await searchVaultInRoot(vault, "celestite", {
          ...baseOpts,
          includeGlobs: ["*.not"],
        });
        expect(onlyNot.matches.length).toBeGreaterThan(0);
        expect(onlyNot.matches.every((m) => m.path.endsWith(".not"))).toBe(
          true,
        );

        const excludeProjects = await searchVaultInRoot(vault, "celestite", {
          ...baseOpts,
          excludeGlobs: ["projects/**"],
        });
        expect(
          excludeProjects.matches.some((m) => m.path.startsWith("projects/")),
        ).toBe(false);

        // 5. includeHidden & respectGitignore in searchVaultInRoot
        const hiddenSearch = await searchVaultInRoot(vault, "NeedleWord", {
          ...baseOpts,
          includeHidden: true,
          respectGitignore: true,
        });
        expect(hiddenSearch.matches.map((m) => m.path)).toEqual([
          ".notes/hidden.md",
        ]);

        const noIgnoreSearch = await searchVaultInRoot(vault, "NeedleWord", {
          ...baseOpts,
          includeHidden: false,
          respectGitignore: false,
        });
        expect(noIgnoreSearch.matches.map((m) => m.path).sort()).toEqual([
          "ignored_dir/skip.md",
          "notes/temp.ignored.md",
        ]);
      },
    );
  }

  test("honors AbortSignal cancellation and WorkspaceCore file index cache invalidation", async () => {
    const vault = await createTempVault();
    const ac = new AbortController();
    ac.abort();
    let caught: unknown;
    try {
      await searchVaultInRoot(vault, "celestite", { signal: ac.signal });
    } catch (err) {
      caught = err;
    }
    expect(isAbortError(caught)).toBe(true);

    const core = new WorkspaceCore({ readOnly: false, enableGit: false });
    try {
      await core.openWorkspace(vault);
      const first = await core.listAllFiles();
      expect(first).not.toContain("notes/fresh.md");

      await core.createEmptyFile("notes/fresh.md");
      const second = await core.listAllFiles();
      expect(second).toContain("notes/fresh.md");
    } finally {
      core.dispose();
    }
  });
});

describe("WorkspaceCore read-only, sensitive path blocking & asset streaming", () => {
  test("enforces readOnly and blockSensitivePaths while serving 206 Range and revision prefixes", async () => {
    const vault = await createTempVault();
    const core = new WorkspaceCore({
      readOnly: true,
      enableGit: false,
      blockSensitivePaths: true,
    });
    try {
      const snap = await core.openWorkspace(vault);
      expect(snap).not.toBeNull();
      // .env and .git must be hidden from root listing
      const rootNames = snap!.entries.map((e) => e.name);
      expect(rootNames).not.toContain(".env");
      expect(rootNames).not.toContain(".git");
      expect(rootNames).toContain("notes");

      // All mutating methods throw ReadOnlyWorkspaceError
      await expect(core.writeFileContent("notes/a.md", "hi")).rejects.toThrow(
        ReadOnlyWorkspaceError,
      );
      await expect(core.createEmptyFile("notes/b.md")).rejects.toThrow(
        ReadOnlyWorkspaceError,
      );
      await expect(core.createDirectory("newdir")).rejects.toThrow(
        ReadOnlyWorkspaceError,
      );
      await expect(
        core.renameOrMoveEntry("notes/intro.not", "notes/intro2.not"),
      ).rejects.toThrow(ReadOnlyWorkspaceError);
      await expect(core.deleteEntry("notes/intro.not")).rejects.toThrow(
        ReadOnlyWorkspaceError,
      );
      await expect(
        core.saveSettings(DEFAULT_WORKSPACE_SETTINGS),
      ).rejects.toThrow(ReadOnlyWorkspaceError);

      // Sensitive paths rejected with ForbiddenPathError
      await expect(core.readFileContent(".env")).rejects.toThrow(
        ForbiddenPathError,
      );
      await expect(core.readFileContent(".git/HEAD")).rejects.toThrow(
        ForbiddenPathError,
      );
      await expect(core.statFile("notes/.env.local")).rejects.toThrow(
        ForbiddenPathError,
      );

      // handleWorkspaceAssetRequest blocks .env / .git with 403
      const blockedEnv = await handleWorkspaceAssetRequest(
        core,
        ".env",
        "GET",
        null,
      );
      expect(blockedEnv.status).toBe(403);
      const blockedGit = await handleWorkspaceAssetRequest(
        core,
        ".git/HEAD",
        "GET",
        null,
      );
      expect(blockedGit.status).toBe(403);

      // handleWorkspaceAssetRequest streams full, HEAD, 206 Range, and _notist/rev/<rev>/...
      const fullRes = await handleWorkspaceAssetRequest(
        core,
        "projects/spec.md",
        "GET",
        null,
      );
      expect(fullRes.status).toBe(200);
      expect(await fullRes.text()).toContain("Architecture spec");

      const revRes = await handleWorkspaceAssetRequest(
        core,
        "_notist/rev/42/projects/spec.md",
        "GET",
        "bytes=0-11",
      );
      expect(revRes.status).toBe(206);
      expect(revRes.headers.get("content-range")).toMatch(/^bytes 0-11\/\d+$/);
      expect(await revRes.text()).toBe("Architecture");

      const headRes = await handleWorkspaceAssetRequest(
        core,
        "projects/spec.md",
        "HEAD",
        null,
      );
      expect(headRes.status).toBe(200);
      expect(headRes.headers.get("accept-ranges")).toBe("bytes");
    } finally {
      core.dispose();
    }
  });
});

describe("LspManager headless options", () => {
  test("supports allowedServerIds, notistBin override, and disableDirenv", async () => {
    const vault = await createTempVault();
    await writeFile(join(vault, ".envrc"), "export FOO=bar\n");

    let seenUseDirenv: boolean | null = null;
    const manager = new LspManager(undefined, {
      disableDirenv: true,
      notistBin: "/custom/bin/notist",
      allowedServerIds: ["notist"],
      resolveVaultEnv: async (_root, useDirenv) => {
        seenUseDirenv = useDirenv;
        return { ...process.env };
      },
      resolveCommandPath: async () => null,
    });

    try {
      await manager.setWorkspace(vault, {
        ...DEFAULT_WORKSPACE_SETTINGS,
        lspUseDirenv: true,
      });

      const statuses = manager.listStatus();
      expect(statuses.map((s) => s.serverId)).toEqual(["notist"]);
      expect(statuses[0]?.command).toBe("/custom/bin/notist");
      expect(manager.getServerConfigForPath("main.rs")).toBeNull();
      expect(manager.getServerConfigForPath("notes/intro.not")?.command).toBe(
        "/custom/bin/notist",
      );

      await manager.ensureStarted("notist");
      expect(seenUseDirenv).toBe(false);
    } finally {
      manager.dispose();
    }
  });
});
