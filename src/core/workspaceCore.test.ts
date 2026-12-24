import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { VaultRailItem, WorkspaceSessionState } from "../shared/ipc";
import { WorkspaceCore } from "./workspaceCore";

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

describe("WorkspaceCore desktop dataDir & persisted history recovery", () => {
  test("lazy dataDir getter resolves userData after construction and restores recent vaults, rail folders, and session state", async () => {
    const dataDir = await makeTempDir("celestite-userdata-");
    const vaultA = await makeTempDir("celestite-vault-a-");
    const vaultB = await makeTempDir("celestite-vault-b-");
    await mkdir(join(vaultA, "notes"), { recursive: true });
    await writeFile(join(vaultA, "notes", "intro.md"), "# Intro\n", "utf8");
    await writeFile(join(vaultB, "README.md"), "# Vault B\n", "utf8");

    const persistedRail: VaultRailItem[] = [
      {
        kind: "folder",
        id: "folder-work",
        name: "Work",
        collapsed: false,
        vaultPaths: [vaultA, vaultB],
      },
    ];
    await writeFile(
      join(dataDir, "recent-workspaces.json"),
      JSON.stringify(
        {
          lastOpened: vaultA,
          recent: [
            {
              path: vaultA,
              name: "Vault A",
              displayPath: vaultA,
              lastOpenedAt: 1700000001000,
              color: "blue",
            },
            {
              path: vaultB,
              name: "Vault B",
              displayPath: vaultB,
              lastOpenedAt: 1700000000500,
              color: "emerald",
            },
          ],
          railItems: persistedRail,
        },
        null,
        2,
      ),
      "utf8",
    );

    const persistedSession: WorkspaceSessionState = {
      expandedFolders: ["notes"],
      tabs: [{ path: "notes/intro.md", editorId: "markdown", preview: false }],
      activeTabPath: "notes/intro.md",
      activeScopePath: "",
      scopeViewMode: "tree",
      scopeTreeCollapsed: true,
    };
    await writeFile(
      join(dataDir, "workspace-state.json"),
      JSON.stringify(
        {
          workspaces: {
            [vaultA]: {
              updatedAt: 1700000001000,
              state: persistedSession,
            },
            [vaultB]: {
              updatedAt: 1700000000500,
              state: {
                expandedFolders: [],
                tabs: [
                  { path: "README.md", editorId: "markdown", preview: false },
                ],
                activeTabPath: "README.md",
              },
            },
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    // Simulate WorkspaceService being instantiated before Electron's app.whenReady()
    // resolves the final userData path.
    let activeUserDataDir: string | null = null;
    const core = new WorkspaceCore({
      dataDir: () => activeUserDataDir,
      enableGit: false,
    });

    // Finalize userData after construction
    activeUserDataDir = dataDir;

    const snapshot = await core.openWorkspace(vaultA);
    expect(snapshot).not.toBeNull();
    expect(snapshot!.rootPath).toBe(vaultA);
    expect(snapshot!.recent.map((r) => r.path)).toEqual([vaultA, vaultB]);
    expect(snapshot!.railItems).toEqual(persistedRail);
    expect(snapshot!.sessionState.expandedFolders).toEqual(["notes"]);
    expect(snapshot!.sessionState.activeTabPath).toBe("notes/intro.md");
    expect(snapshot!.sessionState.scopeViewMode).toBe("tree");
    expect(snapshot!.sessionState.scopeTreeCollapsed).toBe(true);

    // Saving updated session state preserves other vaults' persisted sessions
    await core.saveWorkspaceState(vaultA, {
      ...persistedSession,
      expandedFolders: ["notes", "archive"],
    });
    await core.flushSessionSaves();

    const rawSessions = JSON.parse(
      await readFile(join(dataDir, "workspace-state.json"), "utf8"),
    ) as { workspaces: Record<string, { state: WorkspaceSessionState }> };
    expect(Object.keys(rawSessions.workspaces).sort()).toEqual(
      [vaultA, vaultB].sort(),
    );
    expect(rawSessions.workspaces[vaultA]?.state.expandedFolders).toEqual([
      "notes",
      "archive",
    ]);
    expect(rawSessions.workspaces[vaultB]?.state.activeTabPath).toBe(
      "README.md",
    );

    core.dispose();
  });
});
