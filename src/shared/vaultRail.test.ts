import { describe, expect, test } from "bun:test";
import {
  createFolderForVault,
  createFolderFromVaultDrop,
  findVaultLocation,
  getVaultDisplayName,
  getVaultMiniGlyph,
  getVaultMonogram,
  inferSmartFolderName,
  isVaultActiveInFolder,
  moveVaultToFolder,
  normalizeVaultRailItems,
  removeVaultFromFolder,
  reorderTopLevelItem,
  sanitizeVaultAppearance,
  toggleFolderCollapsed,
  ungroupFolder,
  updateFolderMeta,
  type VaultRailItem,
} from "./vaultRail";

const VAULT_A = { path: "/home/azurice/Files/_ffxiv/icexiv-db" };
const VAULT_B = { path: "/home/azurice/Files/_ffxiv/icexiv-renderer" };
const VAULT_C = { path: "/home/azurice/Files/_gamedev/engine" };
const VAULT_D = { path: "/home/azurice/Files/_gamedev/assets" };
const VAULT_E = { path: "/home/azurice/Files/celestite" };

describe("vaultRail normalization & migration", () => {
  test("migrates legacy flat recentWorkspaces with missing railItems", () => {
    const normalized = normalizeVaultRailItems(undefined, [
      VAULT_A,
      VAULT_B,
      VAULT_C,
    ]);
    expect(normalized).toEqual([
      { kind: "vault", path: VAULT_A.path },
      { kind: "vault", path: VAULT_B.path },
      { kind: "vault", path: VAULT_C.path },
    ]);
  });

  test("deduplicates paths, prunes removed vaults, removes empty folders, and appends new vaults", () => {
    const raw: unknown = [
      { kind: "vault", path: "/deleted/vault" },
      {
        kind: "folder",
        id: "f-empty",
        name: "Empty",
        vaultPaths: ["/also-deleted"],
      },
      {
        kind: "folder",
        id: "f1",
        name: "FFXIV",
        color: "blue",
        collapsed: true,
        vaultPaths: [VAULT_A.path, VAULT_A.path, "/missing", VAULT_B.path],
      },
      { kind: "vault", path: VAULT_A.path }, // duplicate of folder member
      {
        kind: "folder",
        id: "f1", // duplicate id
        name: "  ",
        color: "neon-purple", // invalid color stripped
        vaultPaths: [VAULT_C.path],
      },
    ];

    const normalized = normalizeVaultRailItems(raw, [
      VAULT_A,
      VAULT_B,
      VAULT_C,
      VAULT_E,
    ]);

    expect(normalized).toEqual([
      {
        kind: "folder",
        id: "f1",
        name: "FFXIV",
        color: "blue",
        collapsed: true,
        vaultPaths: [VAULT_A.path, VAULT_B.path],
      },
      {
        kind: "folder",
        id: "f1-2",
        name: "Group",
        collapsed: false,
        vaultPaths: [VAULT_C.path],
      },
      { kind: "vault", path: VAULT_E.path },
    ]);
  });
});

describe("vaultRail appearance & naming helpers", () => {
  test("sanitizes appearance fields and enforces shortLabel 3-glyph cap", () => {
    expect(
      sanitizeVaultAppearance({
        alias: "  IceXiv DB  ",
        shortLabel: "数据库测试",
        color: "teal",
        icon: { kind: "preset", name: "database" },
      }),
    ).toEqual({
      alias: "IceXiv DB",
      shortLabel: "数据库",
      color: "teal",
      icon: { kind: "preset", name: "database" },
    });

    expect(
      sanitizeVaultAppearance({
        alias: "   ",
        shortLabel: "",
        color: "invalid",
        icon: { kind: "preset", name: "not-real" },
      }),
    ).toEqual({});
  });

  test("computes crisp monograms and mini glyphs for Latin, CJK, and custom short labels", () => {
    expect(getVaultMonogram("icexiv-db")).toBe("ID");
    expect(getVaultMonogram("GameDev")).toBe("GD");
    expect(getVaultMonogram("celestite")).toBe("CE");
    expect(getVaultMonogram("_notes")).toBe("NO");
    expect(getVaultMonogram("知识库")).toBe("知");
    expect(getVaultMonogram("icexiv-db", "DB")).toBe("DB");
    expect(getVaultMonogram("icexiv-db", "库")).toBe("库");
    expect(getVaultMonogram("icexiv-db", "RndX")).toBe("Rnd");

    expect(getVaultDisplayName({ name: "icexiv-db", alias: "DB" })).toBe("DB");
    expect(getVaultDisplayName({ name: "icexiv-db" })).toBe("icexiv-db");
    expect(getVaultMiniGlyph({ name: "icexiv-db", shortLabel: "库" })).toBe(
      "库",
    );
    expect(getVaultMiniGlyph({ name: "_celestite" })).toBe("C");
  });

  test("infers smart default folder names from shared meaningful parent directories", () => {
    expect(inferSmartFolderName(VAULT_A.path, VAULT_B.path)).toBe("FFXIV");
    expect(inferSmartFolderName(VAULT_C.path, VAULT_D.path)).toBe("GameDev");
    expect(
      inferSmartFolderName("/work/acme-docs/api", "/work/acme-docs/web"),
    ).toBe("Acme Docs");
    expect(
      inferSmartFolderName("/home/azurice/Files/a", "/home/azurice/Files/b"),
    ).toBe("Group");
    expect(
      inferSmartFolderName("/home/azurice/vault-a", "/home/azurice/vault-b"),
    ).toBe("Group");
    expect(inferSmartFolderName(VAULT_A.path, VAULT_C.path)).toBe("Group");
  });
});

describe("vaultRail drag-and-drop & folder operations", () => {
  test("reorders top-level vaults and folders cleanly", () => {
    const initial: VaultRailItem[] = [
      { kind: "vault", path: VAULT_A.path },
      { kind: "vault", path: VAULT_B.path },
      { kind: "vault", path: VAULT_C.path },
    ];

    const movedDown = reorderTopLevelItem(
      initial,
      { kind: "vault", path: VAULT_A.path },
      2,
      "after",
    );
    expect(movedDown.map((i) => (i.kind === "vault" ? i.path : i.id))).toEqual([
      VAULT_B.path,
      VAULT_C.path,
      VAULT_A.path,
    ]);

    const withFolder: VaultRailItem[] = [
      {
        kind: "folder",
        id: "f1",
        name: "FFXIV",
        collapsed: true,
        vaultPaths: [VAULT_A.path, VAULT_B.path],
      },
      { kind: "vault", path: VAULT_C.path },
      { kind: "vault", path: VAULT_E.path },
    ];

    const folderMoved = reorderTopLevelItem(
      withFolder,
      { kind: "folder", id: "f1" },
      1,
      "after",
    );
    expect(
      folderMoved.map((i) => (i.kind === "folder" ? i.id : i.path)),
    ).toEqual([VAULT_C.path, "f1", VAULT_E.path]);
  });

  test("creates a folder by dropping vault A onto vault B with smart parent-dir naming", () => {
    const initial: VaultRailItem[] = [
      { kind: "vault", path: VAULT_A.path },
      { kind: "vault", path: VAULT_B.path },
      { kind: "vault", path: VAULT_E.path },
    ];

    const grouped = createFolderFromVaultDrop(
      initial,
      VAULT_B.path,
      VAULT_A.path,
      "folder-1",
    );

    expect(grouped).toEqual([
      {
        kind: "folder",
        id: "folder-1",
        name: "FFXIV",
        collapsed: false,
        vaultPaths: [VAULT_A.path, VAULT_B.path],
      },
      { kind: "vault", path: VAULT_E.path },
    ]);
  });

  test("moves vaults into folders, reorders within folder, and drags out to top level", () => {
    const initial: VaultRailItem[] = [
      {
        kind: "folder",
        id: "f1",
        name: "FFXIV",
        collapsed: false,
        vaultPaths: [VAULT_A.path, VAULT_B.path],
      },
      { kind: "vault", path: VAULT_E.path },
    ];

    // Drag VAULT_E into folder f1
    const afterInto = moveVaultToFolder(initial, VAULT_E.path, "f1");
    expect(afterInto).toEqual([
      {
        kind: "folder",
        id: "f1",
        name: "FFXIV",
        collapsed: false,
        vaultPaths: [VAULT_A.path, VAULT_B.path, VAULT_E.path],
      },
    ]);

    // Reorder VAULT_E to index 0 inside folder f1
    const afterReorderInside = moveVaultToFolder(
      afterInto,
      VAULT_E.path,
      "f1",
      0,
    );
    expect(
      afterReorderInside[0]?.kind === "folder"
        ? afterReorderInside[0].vaultPaths
        : [],
    ).toEqual([VAULT_E.path, VAULT_A.path, VAULT_B.path]);

    // Drag VAULT_E out to top level after folder
    const afterDragOut = reorderTopLevelItem(
      afterReorderInside,
      { kind: "vault", path: VAULT_E.path },
      afterReorderInside.length,
      "after",
    );
    expect(afterDragOut).toEqual([
      {
        kind: "folder",
        id: "f1",
        name: "FFXIV",
        collapsed: false,
        vaultPaths: [VAULT_A.path, VAULT_B.path],
      },
      { kind: "vault", path: VAULT_E.path },
    ]);
  });

  test("auto-removes folder when its last vault is dragged out or removed from folder", () => {
    const singleVaultFolder: VaultRailItem[] = [
      {
        kind: "folder",
        id: "f-only",
        name: "Solo",
        collapsed: false,
        vaultPaths: [VAULT_A.path],
      },
      { kind: "vault", path: VAULT_E.path },
    ];

    const removed = removeVaultFromFolder(singleVaultFolder, VAULT_A.path);
    expect(removed).toEqual([
      { kind: "vault", path: VAULT_A.path },
      { kind: "vault", path: VAULT_E.path },
    ]);
  });

  test("ungroups folder in place, preserving all member vaults at top level", () => {
    const items: VaultRailItem[] = [
      { kind: "vault", path: VAULT_E.path },
      {
        kind: "folder",
        id: "f1",
        name: "FFXIV",
        color: "indigo",
        collapsed: true,
        vaultPaths: [VAULT_A.path, VAULT_B.path],
      },
      { kind: "vault", path: VAULT_C.path },
    ];

    const ungrouped = ungroupFolder(items, "f1");
    expect(ungrouped).toEqual([
      { kind: "vault", path: VAULT_E.path },
      { kind: "vault", path: VAULT_A.path },
      { kind: "vault", path: VAULT_B.path },
      { kind: "vault", path: VAULT_C.path },
    ]);
  });

  test("supports folder collapse toggle, metadata edit, createFolderForVault, and active-in-collapsed detection", () => {
    const initial: VaultRailItem[] = [
      { kind: "vault", path: VAULT_A.path },
      { kind: "vault", path: VAULT_B.path },
    ];

    const created = createFolderForVault(
      initial,
      VAULT_A.path,
      "f-new",
      "Docs",
      "sage",
    );
    expect(findVaultLocation(created, VAULT_A.path)).toEqual({
      kind: "folder",
      folderId: "f-new",
      folderIndex: 0,
      vaultIndex: 0,
    });

    const edited = updateFolderMeta(created, "f-new", {
      name: "Knowledge",
      color: "plum",
    });
    const collapsed = toggleFolderCollapsed(edited, "f-new", true);
    const folder = collapsed[0];
    expect(folder?.kind).toBe("folder");
    if (folder?.kind === "folder") {
      expect(folder.name).toBe("Knowledge");
      expect(folder.color).toBe("plum");
      expect(folder.collapsed).toBe(true);
      expect(isVaultActiveInFolder(folder, VAULT_A.path)).toBe(true);
      expect(isVaultActiveInFolder(folder, VAULT_B.path)).toBe(false);
      expect(isVaultActiveInFolder(folder, null)).toBe(false);
    }
  });
});
