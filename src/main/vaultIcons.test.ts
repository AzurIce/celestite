import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MAX_VAULT_ICON_BYTES,
  probeVaultAutoIcon,
  readVaultIconFileAsDataUrl,
} from "./vaultIcons";
import {
  hydrateRecentWorkspaces,
  loadPersistedWorkspaceStateFromFile,
  savePersistedWorkspaceStateToFile,
} from "./vaultState";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

const TINY_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="6"/></svg>`;
// Minimal valid 1x1 transparent PNG
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  "base64",
);

describe("vault icon probing & validation", () => {
  test("discovers valid SVG and PNG icons with priority order", async () => {
    const vault = await makeTempDir("celestite-vault-icon-");
    await mkdir(join(vault, "public"), { recursive: true });
    await writeFile(join(vault, "public/favicon.png"), TINY_PNG);

    const pngUrl = await probeVaultAutoIcon(vault);
    expect(pngUrl).toStartWith("data:image/png;base64,");

    // `.celestite/icon.svg` takes higher priority over `public/favicon.png`
    await mkdir(join(vault, ".celestite"), { recursive: true });
    await writeFile(join(vault, ".celestite/icon.svg"), TINY_SVG, "utf8");

    const svgUrl = await probeVaultAutoIcon(vault);
    expect(svgUrl).toStartWith("data:image/svg+xml;base64,");
    expect(Buffer.from(svgUrl!.split(",")[1]!, "base64").toString("utf8")).toBe(
      TINY_SVG,
    );
  });

  test("rejects icons exceeding 256 KiB size cap and falls through to valid fallback", async () => {
    const vault = await makeTempDir("celestite-vault-oversize-");
    const oversize = Buffer.alloc(MAX_VAULT_ICON_BYTES + 1, 0x41);
    await writeFile(join(vault, "favicon.png"), oversize);

    const oversizeRead = await readVaultIconFileAsDataUrl(
      join(vault, "favicon.png"),
    );
    expect(oversizeRead.ok).toBe(false);

    // Falls through to smaller `logo.png` when `favicon.png` exceeds cap
    await writeFile(join(vault, "logo.png"), TINY_PNG);
    const probed = await probeVaultAutoIcon(vault);
    expect(probed).toStartWith("data:image/png;base64,");
  });

  test("rejects symlinks that escape the vault root", async () => {
    const outside = await makeTempDir("celestite-outside-");
    const vault = await makeTempDir("celestite-vault-symlink-");
    const secretIcon = join(outside, "escape.svg");
    await writeFile(secretIcon, TINY_SVG, "utf8");

    await symlink(secretIcon, join(vault, "favicon.svg"));
    const probed = await probeVaultAutoIcon(vault);
    expect(probed).toBeUndefined();
  });

  test("rejects unsupported extensions and malformed SVG markup", async () => {
    const dir = await makeTempDir("celestite-icon-invalid-");
    const txtFile = join(dir, "icon.txt");
    await writeFile(txtFile, "hello", "utf8");
    expect((await readVaultIconFileAsDataUrl(txtFile)).ok).toBe(false);

    const badSvg = join(dir, "broken.svg");
    await writeFile(badSvg, "<html><body>not svg</body></html>", "utf8");
    expect((await readVaultIconFileAsDataUrl(badSvg)).ok).toBe(false);
  });
});

describe("global vault state persistence & migration", () => {
  test("migrates legacy flat recent-workspaces.json cleanly without data loss", async () => {
    const stateDir = await makeTempDir("celestite-state-");
    const stateFile = join(stateDir, "recent-workspaces.json");
    const legacy = {
      lastOpened: "/vaults/alpha",
      recent: [
        {
          path: "/vaults/alpha",
          name: "alpha",
          displayPath: "/vaults/alpha",
          lastOpenedAt: 1000,
        },
        {
          path: "/vaults/beta",
          name: "beta",
          displayPath: "/vaults/beta",
          lastOpenedAt: 2000,
        },
      ],
    };
    await writeFile(stateFile, JSON.stringify(legacy), "utf8");

    const loaded = await loadPersistedWorkspaceStateFromFile(stateFile);
    expect(loaded.lastOpened).toBe("/vaults/alpha");
    expect(loaded.recent.map((r) => r.path)).toEqual([
      "/vaults/alpha",
      "/vaults/beta",
    ]);
    expect(loaded.railItems).toEqual([
      { kind: "vault", path: "/vaults/alpha" },
      { kind: "vault", path: "/vaults/beta" },
    ]);
  });

  test("persists appearance & folders without writing ephemeral icon blobs, then hydrates icons", async () => {
    const root = await makeTempDir("celestite-persist-");
    const vaultA = join(root, "_ffxiv", "icexiv-db");
    const customImg = join(root, "custom-badge.png");
    const stateFile = join(root, "recent-workspaces.json");

    await mkdir(join(vaultA, "docs", "static"), { recursive: true });
    await writeFile(join(vaultA, "docs", "static", "favicon.svg"), TINY_SVG);
    await writeFile(customImg, TINY_PNG);

    await savePersistedWorkspaceStateToFile(stateFile, {
      lastOpened: vaultA,
      recent: [
        {
          path: vaultA,
          name: "icexiv-db",
          displayPath: vaultA,
          lastOpenedAt: 42,
          alias: "IceXiv DB",
          shortLabel: "DB",
          color: "blue",
          icon: { kind: "image", path: customImg },
          // Ephemeral fields must never be persisted into JSON
          autoIconDataUrl: "data:image/svg+xml;base64,SHOULD_NOT_SAVE",
          customIconDataUrl: "data:image/png;base64,SHOULD_NOT_SAVE",
        } as unknown as Parameters<
          typeof savePersistedWorkspaceStateToFile
        >[1]["recent"][number],
      ],
      railItems: [
        {
          kind: "folder",
          id: "f-ffxiv",
          name: "FFXIV",
          color: "indigo",
          collapsed: true,
          vaultPaths: [vaultA],
        },
      ],
    });

    const loaded = await loadPersistedWorkspaceStateFromFile(stateFile);
    expect(loaded.recent).toHaveLength(1);
    expect(loaded.recent[0]?.alias).toBe("IceXiv DB");
    expect(loaded.recent[0]?.shortLabel).toBe("DB");
    expect(loaded.recent[0]?.color).toBe("blue");
    expect(loaded.recent[0]?.icon).toEqual({ kind: "image", path: customImg });
    expect("autoIconDataUrl" in loaded.recent[0]!).toBe(false);
    expect("customIconDataUrl" in loaded.recent[0]!).toBe(false);
    expect(loaded.railItems).toEqual([
      {
        kind: "folder",
        id: "f-ffxiv",
        name: "FFXIV",
        color: "indigo",
        collapsed: true,
        vaultPaths: [vaultA],
      },
    ]);

    const hydrated = await hydrateRecentWorkspaces(loaded.recent);
    expect(hydrated[0]?.autoIconDataUrl).toStartWith(
      "data:image/svg+xml;base64,",
    );
    expect(hydrated[0]?.customIconDataUrl).toStartWith(
      "data:image/png;base64,",
    );
  });
});
