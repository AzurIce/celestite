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
import {
  getMimeType,
  handleWorkspaceAssetRequest,
  isNotistWatchTriggerPath,
  MEDIA_MIME_TYPES,
  WorkspaceCore,
} from "./workspaceCore";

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

  test("persists and sanitizes fileProviders with safe relative paths and 300-entry LRU bound", async () => {
    const root = await makeTempDir("celestite-file-providers-");
    const dataDir = join(root, "userData");
    const vault = join(root, "vault");
    await mkdir(dataDir, { recursive: true });
    await mkdir(vault, { recursive: true });

    const core = new WorkspaceCore({
      dataDir,
      enableGit: false,
    });

    const opened = await core.openWorkspace(vault);
    expect(opened).not.toBeNull();
    const realVault = opened!.rootPath;

    const oversized: Record<string, string> = {
      "../escape.md": "plain-text",
      "bad\\path.md": "markdown",
      "notes/empty-editor.md": "   ",
      "": "plain-text",
    };
    for (let i = 0; i < 310; i += 1) {
      oversized[`notes/doc-${i}.md`] =
        i % 2 === 0 ? "plain-text" : "notist-pkg-view:view:timeline";
    }
    oversized["/notes/leading-slash.md/"] = "markdown";

    await core.saveWorkspaceState(realVault, {
      expandedFolders: [],
      tabs: [],
      activeTabPath: null,
      fileProviders: oversized,
    });
    await core.flushSessionSaves();

    const reloaded = await core.openWorkspace(vault);
    expect(reloaded).not.toBeNull();
    const fp = reloaded!.sessionState.fileProviders ?? {};
    const keys = Object.keys(fp);
    expect(keys).toHaveLength(300);
    // Unsafe paths and oldest entries evicted; newest 300 preserved in LRU order
    expect(fp["../escape.md"]).toBeUndefined();
    expect(fp["bad\\path.md"]).toBeUndefined();
    expect(fp["notes/empty-editor.md"]).toBeUndefined();
    expect(fp["notes/doc-0.md"]).toBeUndefined();
    expect(fp["notes/doc-10.md"]).toBeUndefined();
    expect(fp["notes/doc-11.md"]).toBe("notist-pkg-view:view:timeline");
    expect(fp["notes/leading-slash.md"]).toBe("markdown");
    expect(keys[keys.length - 1]).toBe("notes/leading-slash.md");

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

  test("watches [[component]] dist directories declared inside in-vault local path dependencies", async () => {
    const rawRoot = await makeTempDir("celestite-notist-local-dep-dist-");
    const root = await realpath(rawRoot);

    await mkdir(join(root, "packages/demo-pkg/dist"), { recursive: true });
    await writeFile(
      join(root, "Notist.toml"),
      `[package]\nname = "vault"\n\n[dependencies]\ndemo = { path = "packages/demo-pkg" }\n`,
      "utf8",
    );
    await writeFile(
      join(root, "packages/demo-pkg/Notist.toml"),
      `[package]\nname = "demo-pkg"\n\n[[component]]\nname = "View"\npath = "dist/view.js"\n`,
      "utf8",
    );
    const bundlePath = join(root, "packages/demo-pkg/dist/view.js");
    await writeFile(
      bundlePath,
      "export const celestiteView = { id: 'v1' };\n",
      "utf8",
    );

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
      await new Promise((r) => setTimeout(r, 120));

      await writeFile(
        bundlePath,
        "export const celestiteView = { id: 'v2' };\n",
        "utf8",
      );

      const observed = await waitForCondition(() =>
        received.some((e) =>
          e.changes.some(
            (c) =>
              c.path === "packages/demo-pkg/dist/view.js" &&
              c.kind === "changed",
          ),
        ),
      );
      expect(observed).toBe(true);
    } finally {
      core.dispose();
    }
  });

  test("watches out-of-vault local path dependency dist/ read-only without relaxing handleWorkspaceAssetRequest sandbox", async () => {
    const rawParent = await makeTempDir("celestite-notist-ext-watch-");
    const parent = await realpath(rawParent);
    const vaultRoot = join(parent, "vault");
    const extPkg = join(parent, "notist-timeline");

    await mkdir(vaultRoot, { recursive: true });
    await mkdir(join(extPkg, "dist"), { recursive: true });

    await writeFile(
      join(vaultRoot, "Notist.toml"),
      `[package]\nname = "vault"\n\n[dependencies]\nnotist-timeline = { path = "../notist-timeline" }\n`,
      "utf8",
    );
    // Pure @!View package (zero [[component]] entries)
    await writeFile(
      join(extPkg, "Notist.toml"),
      `[package]\nname = "notist-timeline"\n`,
      "utf8",
    );
    const bundlePath = join(extPkg, "dist", "timeline.js");
    await writeFile(bundlePath, "export default { mount() {} };\n", "utf8");

    const received: WorkspaceChangeEvent[] = [];
    const lspNotifiedUris: string[] = [];
    const fakeLspManager = {
      setWorkspace: async () => undefined,
      dispose: () => undefined,
      notifyWatchedFilesChanged: (
        events: Array<{ uri: string; type: number }>,
      ) => {
        for (const ev of events) lspNotifiedUris.push(ev.uri);
      },
    };

    const core = new WorkspaceCore({
      enableGit: false,
      lspManager: fakeLspManager as never,
      emitter: {
        onWorkspaceChanged: (event) => {
          received.push(event);
        },
      },
    });

    try {
      const snapshot = await core.openWorkspace(vaultRoot);
      expect(snapshot).not.toBeNull();
      await new Promise((r) => setTimeout(r, 150));

      // 1. Modify external dist bundle -> read-only synthetic event + LSP file:// notification
      await writeFile(
        bundlePath,
        "export default { mount() { return { dispose() {} }; } };\n",
        "utf8",
      );

      const observed = await waitForCondition(() =>
        received.some((e) =>
          e.changes.some(
            (c) =>
              c.path === "_notist/external/notist-timeline/dist/timeline.js" &&
              c.kind === "changed",
          ),
        ),
      );
      expect(observed).toBe(true);
      // Host absolute path must NEVER leak into WorkspaceChangeEvent
      expect(
        received.every((e) => e.changes.every((c) => !c.path.includes(parent))),
      ).toBe(true);
      // LSP receives the real file:// URI so it invalidates its package cache
      expect(
        lspNotifiedUris.some((u) =>
          u.endsWith("/notist-timeline/dist/timeline.js"),
        ),
      ).toBe(true);

      // 2. Recreate dist/ (simulating `rm -rf dist && bun run build`) -> re-attaches cleanly
      received.length = 0;
      await rm(join(extPkg, "dist"), { recursive: true, force: true });
      await new Promise((r) => setTimeout(r, 180));
      await mkdir(join(extPkg, "dist"), { recursive: true });
      await new Promise((r) => setTimeout(r, 180));
      await writeFile(
        bundlePath,
        "export default { mount() { return { dispose() {} }; } }; // v3\n",
        "utf8",
      );
      const observedAfterRecreate = await waitForCondition(() =>
        received.some((e) =>
          e.changes.some(
            (c) =>
              c.path === "_notist/external/notist-timeline/dist/timeline.js" &&
              c.kind === "changed",
          ),
        ),
      );
      expect(observedAfterRecreate).toBe(true);

      // 3. Sandbox guarantee: handleWorkspaceAssetRequest MUST still reject external paths
      const escapeRes = await handleWorkspaceAssetRequest(
        core,
        "../notist-timeline/dist/timeline.js",
        "GET",
        null,
      );
      expect([403, 404]).toContain(escapeRes.status);

      const syntheticRes = await handleWorkspaceAssetRequest(
        core,
        "_notist/external/notist-timeline/dist/timeline.js",
        "GET",
        null,
      );
      expect([403, 404]).toContain(syntheticRes.status);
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

describe("Audio MIME types and HTTP 206 Range asset streaming", () => {
  test("maps common audio extensions to standard audio MIME types", () => {
    const expected: Record<string, string> = {
      ".wav": "audio/wav",
      ".mp3": "audio/mpeg",
      ".flac": "audio/flac",
      ".ogg": "audio/ogg",
      ".oga": "audio/ogg",
      ".opus": "audio/opus",
      ".m4a": "audio/mp4",
      ".aac": "audio/aac",
      ".weba": "audio/webm",
    };

    for (const [ext, mime] of Object.entries(expected)) {
      expect(MEDIA_MIME_TYPES[ext]).toBe(mime);
      expect(getMimeType(`/vault/audio/sample${ext}`)).toBe(mime);
      expect(getMimeType(`/vault/audio/SAMPLE${ext.toUpperCase()}`)).toBe(mime);
    }
  });

  test("serves audio assets with exact Content-Type and 206 Partial Content byte ranges", async () => {
    const rawRoot = await makeTempDir("celestite-audio-range-");
    const root = await realpath(rawRoot);
    await mkdir(join(root, "audio"), { recursive: true });

    const wavBytes = new Uint8Array([
      0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x41, 0x56, 0x45,
      0x66, 0x6d, 0x74, 0x20, 0x10, 0x00, 0x00, 0x00,
    ]);
    const mp3Bytes = new Uint8Array([
      0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xff, 0xfb,
    ]);
    await writeFile(join(root, "audio", "clip.wav"), wavBytes);
    await writeFile(join(root, "audio", "track.mp3"), mp3Bytes);

    const core = new WorkspaceCore({ enableGit: false });
    try {
      const snap = await core.openWorkspace(root);
      expect(snap).not.toBeNull();

      // HEAD request returns 200 with Content-Type and Accept-Ranges
      const headRes = await handleWorkspaceAssetRequest(
        core,
        "audio/clip.wav",
        "HEAD",
        null,
      );
      expect(headRes.status).toBe(200);
      expect(headRes.headers.get("Content-Type")).toBe("audio/wav");
      expect(headRes.headers.get("Accept-Ranges")).toBe("bytes");
      expect(headRes.headers.get("Content-Length")).toBe(
        String(wavBytes.length),
      );

      // Explicit byte range returns 206 with exact slice
      const rangeRes = await handleWorkspaceAssetRequest(
        core,
        "audio/clip.wav",
        "GET",
        "bytes=0-7",
      );
      expect(rangeRes.status).toBe(206);
      expect(rangeRes.headers.get("Content-Type")).toBe("audio/wav");
      expect(rangeRes.headers.get("Content-Range")).toBe(
        `bytes 0-7/${wavBytes.length}`,
      );
      expect(rangeRes.headers.get("Content-Length")).toBe("8");
      expect(new Uint8Array(await rangeRes.arrayBuffer())).toEqual(
        wavBytes.slice(0, 8),
      );

      // Open-ended byte range on .mp3 returns 206 with audio/mpeg
      const mp3RangeRes = await handleWorkspaceAssetRequest(
        core,
        "audio/track.mp3",
        "GET",
        "bytes=4-",
      );
      expect(mp3RangeRes.status).toBe(206);
      expect(mp3RangeRes.headers.get("Content-Type")).toBe("audio/mpeg");
      expect(mp3RangeRes.headers.get("Content-Range")).toBe(
        `bytes 4-${mp3Bytes.length - 1}/${mp3Bytes.length}`,
      );
      expect(new Uint8Array(await mp3RangeRes.arrayBuffer())).toEqual(
        mp3Bytes.slice(4),
      );

      // Suffix range bytes=-4
      const suffixRes = await handleWorkspaceAssetRequest(
        core,
        "audio/clip.wav",
        "GET",
        "bytes=-4",
      );
      expect(suffixRes.status).toBe(206);
      expect(suffixRes.headers.get("Content-Type")).toBe("audio/wav");
      expect(suffixRes.headers.get("Content-Range")).toBe(
        `bytes ${wavBytes.length - 4}-${wavBytes.length - 1}/${wavBytes.length}`,
      );
      expect(new Uint8Array(await suffixRes.arrayBuffer())).toEqual(
        wavBytes.slice(-4),
      );

      // Out-of-bounds range returns 416
      const invalidRangeRes = await handleWorkspaceAssetRequest(
        core,
        "audio/clip.wav",
        "GET",
        "bytes=999-1024",
      );
      expect(invalidRangeRes.status).toBe(416);
      expect(invalidRangeRes.headers.get("Content-Range")).toBe(
        `bytes */${wavBytes.length}`,
      );
    } finally {
      core.dispose();
    }
  });
});
