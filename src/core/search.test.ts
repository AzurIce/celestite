import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_WORKSPACE_SETTINGS } from "../shared/ipc";
import { LspManager } from "./lsp";
import { listAllFilesInRoot, searchVaultInRoot } from "./search";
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
