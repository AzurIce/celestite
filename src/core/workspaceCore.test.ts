import { afterEach, describe, expect, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  VaultRailItem,
  WorkspaceChangeEvent,
  WorkspaceSessionState,
} from "../shared/ipc";
import { isNotistWatchTriggerPath, WorkspaceCore } from "./workspaceCore";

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

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 2500,
  stepMs = 25,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  return predicate();
}

describe("Notist watch refresh triggers for workspace member manifests", () => {
  test("isNotistWatchTriggerPath matches root and subpackage Notist.toml changes without matching unrelated files", () => {
    const roots = ["packages/docs", "packages/docs/components"];

    expect(isNotistWatchTriggerPath("Notist.toml", roots, "changed")).toBe(
      true,
    );
    expect(
      isNotistWatchTriggerPath("packages/docs/Notist.toml", roots, "changed"),
    ).toBe(true);
    expect(
      isNotistWatchTriggerPath(
        "packages/nested/sub/Notist.toml",
        roots,
        "created",
      ),
    ).toBe(true);
    expect(
      isNotistWatchTriggerPath("packages\\docs\\notist.toml", roots, "deleted"),
    ).toBe(true);

    // Ordinary component files and similarly named files do not trigger dir refresh on edit
    expect(
      isNotistWatchTriggerPath(
        "packages/docs/components/card.js",
        roots,
        "changed",
      ),
    ).toBe(false);
    expect(
      isNotistWatchTriggerPath(
        "packages/docs/my-Notist.toml",
        roots,
        "changed",
      ),
    ).toBe(false);
    expect(isNotistWatchTriggerPath("Notist.toml.bak", roots, "changed")).toBe(
      false,
    );
    expect(isNotistWatchTriggerPath("notes/readme.md", roots, "changed")).toBe(
      false,
    );
  });

  test("updating a subpackage Notist.toml refreshes watched component directories", async () => {
    const rawRoot = await makeTempDir("celestite-notist-member-refresh-");
    const root = await realpath(rawRoot);

    await mkdir(join(root, "packages/docs/widgets/chart"), { recursive: true });
    await writeFile(
      join(root, "Notist.toml"),
      `[workspace]\nmembers = ["packages/docs"]\n`,
      "utf8",
    );
    await writeFile(
      join(root, "packages/docs/Notist.toml"),
      `[package]\nname = "docs"\n`,
      "utf8",
    );
    const chartEntry = join(root, "packages/docs/widgets/chart/index.js");
    await writeFile(chartEntry, "export default class ChartV1 {}\n", "utf8");

    const received: WorkspaceChangeEvent[] = [];
    const core = new WorkspaceCore({
      enableGit: false,
      emitter: {
        onWorkspaceChanged: (event) => {
          received.push(event);
        },
      },
    });

    try {
      const snapshot = await core.openWorkspace(root);
      expect(snapshot).not.toBeNull();
      // Give initial async refreshNotistWatchedDirs a brief moment to settle
      await new Promise((r) => setTimeout(r, 80));

      // Edit subpackage Notist.toml to declare [[component]] pointing to widgets/chart/index.js
      await core.writeFileContent(
        "packages/docs/Notist.toml",
        `[package]\nname = "docs"\n\n[[component]]\nname = "chart"\nentry = "widgets/chart/index.js"\n`,
      );
      await new Promise((r) => setTimeout(r, 120));

      // External edit to the newly watched component file must now be observed
      await writeFile(chartEntry, "export default class ChartV2 {}\n", "utf8");

      const observed = await waitForCondition(() =>
        received.some((e) =>
          e.changes.some(
            (c) =>
              c.path === "packages/docs/widgets/chart/index.js" &&
              c.kind === "changed",
          ),
        ),
      );
      expect(observed).toBe(true);
    } finally {
      core.dispose();
    }
  });
});

describe("WorkspaceCore settings sanitization", () => {
  test("sanitizes minimap mode and toggleMinimap shortcut from persisted settings.json", async () => {
    const root = await makeTempDir("celestite-minimap-settings-");
    await mkdir(join(root, ".celestite"), { recursive: true });
    await writeFile(
      join(root, ".celestite", "settings.json"),
      JSON.stringify({
        minimap: "invalid-mode",
        shortcuts: { toggleMinimap: "Mod+Shift+M" },
      }),
      "utf8",
    );

    const core = new WorkspaceCore({ enableGit: false });
    try {
      const snap = await core.openWorkspace(root);
      expect(snap).not.toBeNull();
      expect(snap!.settings.minimap).toBe("auto");
      expect(snap!.settings.shortcuts.toggleMinimap).toBe("Mod+Shift+M");

      await core.saveSettings({
        ...snap!.settings,
        minimap: "always",
      });
      const persisted = JSON.parse(
        await readFile(join(root, ".celestite", "settings.json"), "utf8"),
      ) as { minimap: string };
      expect(persisted.minimap).toBe("always");
    } finally {
      core.dispose();
    }
  });
});
