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
  resolveVaultRailDropTarget,
  sanitizeVaultAppearance,
  toggleFolderCollapsed,
  ungroupFolder,
  updateFolderMeta,
  type VaultRailItem,
  type VaultRailItemRect,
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

describe("resolveVaultRailDropTarget geometry", () => {
  // Three 28px top-level vault tiles with 6px inter-tile gaps:
  // A: [100, 128], gap (128, 134), B: [134, 162], gap (162, 168), C: [168, 196]
  const threeVaultRects: VaultRailItemRect[] = [
    { index: 0, kind: "vault", key: VAULT_A.path, top: 100, bottom: 128 },
    { index: 1, kind: "vault", key: VAULT_B.path, top: 134, bottom: 162 },
    { index: 2, kind: "vault", key: VAULT_C.path, top: 168, bottom: 196 },
  ];

  test("resolves above first item, below last item, and inter-tile gaps with zero dead zones", () => {
    // Dragging C (index 2) above A -> before 0
    expect(
      resolveVaultRailDropTarget(
        80,
        { kind: "vault", path: VAULT_C.path },
        threeVaultRects,
      ),
    ).toEqual({ kind: "top-edge", index: 0, placement: "before" });

    // Dragging A (index 0) below C (e.g. over '+' button / empty rail) -> after 2
    expect(
      resolveVaultRailDropTarget(
        240,
        { kind: "vault", path: VAULT_A.path },
        threeVaultRects,
      ),
    ).toEqual({ kind: "top-edge", index: 2, placement: "after" });

    // Gap between A [100..128] and B [134..162] when dragging C:
    // Top half of gap (129..131) -> after 0; bottom half (132..133) -> before 1
    expect(
      resolveVaultRailDropTarget(
        130,
        { kind: "vault", path: VAULT_C.path },
        threeVaultRects,
      ),
    ).toEqual({ kind: "top-edge", index: 0, placement: "after" });
    expect(
      resolveVaultRailDropTarget(
        132.5,
        { kind: "vault", path: VAULT_C.path },
        threeVaultRects,
      ),
    ).toEqual({ kind: "top-edge", index: 1, placement: "before" });

    // Empty list returns null
    expect(
      resolveVaultRailDropTarget(
        100,
        { kind: "vault", path: VAULT_A.path },
        [],
      ),
    ).toBeNull();
  });

  test("splits top-level vault & collapsed folder into generous 32% reorder edges and 36% center group zone", () => {
    const rectsWithCollapsedFolder: VaultRailItemRect[] = [
      { index: 0, kind: "vault", key: VAULT_A.path, top: 100, bottom: 128 },
      {
        index: 1,
        kind: "folder",
        key: "f-collapsed",
        top: 134,
        bottom: 162,
        collapsed: true,
      },
      { index: 2, kind: "vault", key: VAULT_C.path, top: 168, bottom: 196 },
    ];

    // Dragging A (index 0) over C [168..196] (height 28 -> 32% = 8.96px -> < 176.96 before, > 187.04 after)
    expect(
      resolveVaultRailDropTarget(
        176,
        { kind: "vault", path: VAULT_A.path },
        rectsWithCollapsedFolder,
      ),
    ).toEqual({ kind: "top-edge", index: 2, placement: "before" });

    expect(
      resolveVaultRailDropTarget(
        182,
        { kind: "vault", path: VAULT_A.path },
        rectsWithCollapsedFolder,
      ),
    ).toEqual({ kind: "vault-stack", targetVaultPath: VAULT_C.path });

    expect(
      resolveVaultRailDropTarget(
        188,
        { kind: "vault", path: VAULT_A.path },
        rectsWithCollapsedFolder,
      ),
    ).toEqual({ kind: "top-edge", index: 2, placement: "after" });

    // Dragging C (index 2) over collapsed folder [134..162]
    // Top 32% (< 142.96) -> before 1
    expect(
      resolveVaultRailDropTarget(
        142,
        { kind: "vault", path: VAULT_C.path },
        rectsWithCollapsedFolder,
      ),
    ).toEqual({ kind: "top-edge", index: 1, placement: "before" });

    // Center 36% (143..153) -> folder-into
    expect(
      resolveVaultRailDropTarget(
        148,
        { kind: "vault", path: VAULT_C.path },
        rectsWithCollapsedFolder,
      ),
    ).toEqual({ kind: "folder-into", folderId: "f-collapsed" });

    // Bottom 32% (> 153.04) -> after 1 is adjacent to C (index 2), so no-op -> null!
    expect(
      resolveVaultRailDropTarget(
        155,
        { kind: "vault", path: VAULT_C.path },
        rectsWithCollapsedFolder,
      ),
    ).toBeNull();
  });

  test("folder drag uses pure 50%/50% top-level reorder and never nests into vaults or folders", () => {
    const rects: VaultRailItemRect[] = [
      {
        index: 0,
        kind: "folder",
        key: "f1",
        top: 100,
        bottom: 128,
        collapsed: true,
      },
      { index: 1, kind: "vault", key: VAULT_C.path, top: 134, bottom: 162 },
      {
        index: 2,
        kind: "folder",
        key: "f2",
        top: 168,
        bottom: 260,
        collapsed: false,
        headerRect: { top: 171, bottom: 191 },
        memberRects: [
          { vaultPath: VAULT_D.path, vaultIndex: 0, top: 195, bottom: 223 },
          { vaultPath: VAULT_E.path, vaultIndex: 1, top: 228, bottom: 256 },
        ],
      },
    ];

    // Dragging f1 over dead-center of vault C (148) -> after 1 (NOT vault-stack; top half 147 is adjacent no-op)
    expect(
      resolveVaultRailDropTarget(147, { kind: "folder", id: "f1" }, rects),
    ).toBeNull();
    expect(
      resolveVaultRailDropTarget(148.5, { kind: "folder", id: "f1" }, rects),
    ).toEqual({ kind: "top-edge", index: 1, placement: "after" });

    // Dragging f1 over expanded folder f2 [168..260], midpoint 214:
    // Top half (e.g. 200, right over member D) -> top-edge before 2 (NEVER folder-slot or folder-into)
    expect(
      resolveVaultRailDropTarget(200, { kind: "folder", id: "f1" }, rects),
    ).toEqual({ kind: "top-edge", index: 2, placement: "before" });
    // Bottom half (220) -> top-edge after 2
    expect(
      resolveVaultRailDropTarget(220, { kind: "folder", id: "f1" }, rects),
    ).toEqual({ kind: "top-edge", index: 2, placement: "after" });
  });

  test("handles dragging vaults inside, into, and effortlessly out of expanded folders", () => {
    // Expanded folder f1 at index 1 containing [A, B, C]:
    // Capsule: [134..259], header: [137..157], members:
    //   A (0): [161..189], gap (189..194), B (1): [194..222], gap (222..227), C (2): [227..255], bottom pad (255..259]
    const rects: VaultRailItemRect[] = [
      { index: 0, kind: "vault", key: VAULT_D.path, top: 100, bottom: 128 },
      {
        index: 1,
        kind: "folder",
        key: "f1",
        top: 134,
        bottom: 259,
        collapsed: false,
        headerRect: { top: 137, bottom: 157 },
        memberRects: [
          { vaultPath: VAULT_A.path, vaultIndex: 0, top: 161, bottom: 189 },
          { vaultPath: VAULT_B.path, vaultIndex: 1, top: 194, bottom: 222 },
          { vaultPath: VAULT_C.path, vaultIndex: 2, top: 227, bottom: 255 },
        ],
      },
      { index: 2, kind: "vault", key: VAULT_E.path, top: 265, bottom: 293 },
    ];

    // 1. Reorder member C (vaultIndex 2) inside f1:
    //    Top half of A [161..189] -> folder-slot(f1, 0, before)
    expect(
      resolveVaultRailDropTarget(
        170,
        { kind: "vault", path: VAULT_C.path },
        rects,
      ),
    ).toEqual({
      kind: "folder-slot",
      folderId: "f1",
      vaultIndex: 0,
      placement: "before",
    });
    //    Gap between A and B (189..194) -> folder-slot (no dead zone!)
    expect(
      resolveVaultRailDropTarget(
        191,
        { kind: "vault", path: VAULT_C.path },
        rects,
      ),
    ).toEqual({
      kind: "folder-slot",
      folderId: "f1",
      vaultIndex: 0,
      placement: "after",
    });
    expect(
      resolveVaultRailDropTarget(
        193,
        { kind: "vault", path: VAULT_C.path },
        rects,
      ),
    ).toEqual({
      kind: "folder-slot",
      folderId: "f1",
      vaultIndex: 1,
      placement: "before",
    });
    //    Bottom half of B (215) is adjacent to C (index 2) -> no-op null!
    expect(
      resolveVaultRailDropTarget(
        215,
        { kind: "vault", path: VAULT_C.path },
        rects,
      ),
    ).toBeNull();

    // 2. Drag member A OUT of f1 onto header [137..157] -> top-edge before folder 1!
    expect(
      resolveVaultRailDropTarget(
        148,
        { kind: "vault", path: VAULT_A.path },
        rects,
      ),
    ).toEqual({ kind: "top-edge", index: 1, placement: "before" });

    // 3. Drag member C OUT of f1 into bottom capsule padding (257) or gap below (262) -> top-edge after folder 1!
    expect(
      resolveVaultRailDropTarget(
        257,
        { kind: "vault", path: VAULT_C.path },
        rects,
      ),
    ).toEqual({ kind: "top-edge", index: 1, placement: "after" });
    expect(
      resolveVaultRailDropTarget(
        261,
        { kind: "vault", path: VAULT_C.path },
        rects,
      ),
    ).toEqual({ kind: "top-edge", index: 1, placement: "after" });

    // 4. Drag external vault E (index 2) into expanded folder f1:
    //    Over header (145) -> top-edge before 1
    expect(
      resolveVaultRailDropTarget(
        145,
        { kind: "vault", path: VAULT_E.path },
        rects,
      ),
    ).toEqual({ kind: "top-edge", index: 1, placement: "before" });
    //    Over gap between header and A (159) -> folder-slot(f1, 0, before)
    expect(
      resolveVaultRailDropTarget(
        159,
        { kind: "vault", path: VAULT_E.path },
        rects,
      ),
    ).toEqual({
      kind: "folder-slot",
      folderId: "f1",
      vaultIndex: 0,
      placement: "before",
    });
    //    Over bottom half of B (215) -> folder-slot(f1, 1, after)
    expect(
      resolveVaultRailDropTarget(
        215,
        { kind: "vault", path: VAULT_E.path },
        rects,
      ),
    ).toEqual({
      kind: "folder-slot",
      folderId: "f1",
      vaultIndex: 1,
      placement: "after",
    });
    //    Over bottom capsule padding (257) -> top-edge(1, after) is adjacent to E (index 2) -> no-op null!
    expect(
      resolveVaultRailDropTarget(
        257,
        { kind: "vault", path: VAULT_E.path },
        rects,
      ),
    ).toBeNull();
  });

  test("skips all self and self-adjacent no-op positions while allowing valid adjacent grouping and solo-folder drag-out", () => {
    // Dragging middle vault B (index 1) in [A, B, C]:
    // Above A -> valid
    expect(
      resolveVaultRailDropTarget(
        90,
        { kind: "vault", path: VAULT_B.path },
        threeVaultRects,
      ),
    ).toEqual({ kind: "top-edge", index: 0, placement: "before" });
    // Center of A -> valid vault-stack!
    expect(
      resolveVaultRailDropTarget(
        114,
        { kind: "vault", path: VAULT_B.path },
        threeVaultRects,
      ),
    ).toEqual({ kind: "vault-stack", targetVaultPath: VAULT_A.path });
    // Bottom edge of A -> no-op
    expect(
      resolveVaultRailDropTarget(
        125,
        { kind: "vault", path: VAULT_B.path },
        threeVaultRects,
      ),
    ).toBeNull();
    // Gap between A and B -> no-op
    expect(
      resolveVaultRailDropTarget(
        131,
        { kind: "vault", path: VAULT_B.path },
        threeVaultRects,
      ),
    ).toBeNull();
    // Anywhere on B itself -> no-op
    expect(
      resolveVaultRailDropTarget(
        148,
        { kind: "vault", path: VAULT_B.path },
        threeVaultRects,
      ),
    ).toBeNull();
    // Gap between B and C -> no-op
    expect(
      resolveVaultRailDropTarget(
        165,
        { kind: "vault", path: VAULT_B.path },
        threeVaultRects,
      ),
    ).toBeNull();
    // Top edge of C -> no-op
    expect(
      resolveVaultRailDropTarget(
        171,
        { kind: "vault", path: VAULT_B.path },
        threeVaultRects,
      ),
    ).toBeNull();
    // Center of C -> valid vault-stack!
    expect(
      resolveVaultRailDropTarget(
        182,
        { kind: "vault", path: VAULT_B.path },
        threeVaultRects,
      ),
    ).toEqual({ kind: "vault-stack", targetVaultPath: VAULT_C.path });
    // Bottom edge of C -> valid reorder after C!
    expect(
      resolveVaultRailDropTarget(
        192,
        { kind: "vault", path: VAULT_B.path },
        threeVaultRects,
      ),
    ).toEqual({ kind: "top-edge", index: 2, placement: "after" });

    // Single-vault expanded folder: dragging its lone vault out to top-edge before/after is NOT a no-op
    const soloFolderRects: VaultRailItemRect[] = [
      {
        index: 0,
        kind: "folder",
        key: "f-solo",
        top: 100,
        bottom: 159,
        collapsed: false,
        headerRect: { top: 103, bottom: 123 },
        memberRects: [
          { vaultPath: VAULT_A.path, vaultIndex: 0, top: 127, bottom: 155 },
        ],
      },
    ];
    expect(
      resolveVaultRailDropTarget(
        110,
        { kind: "vault", path: VAULT_A.path },
        soloFolderRects,
      ),
    ).toEqual({ kind: "top-edge", index: 0, placement: "before" });
    expect(
      resolveVaultRailDropTarget(
        140,
        { kind: "vault", path: VAULT_A.path },
        soloFolderRects,
      ),
    ).toBeNull();
    expect(
      resolveVaultRailDropTarget(
        180,
        { kind: "vault", path: VAULT_A.path },
        soloFolderRects,
      ),
    ).toEqual({ kind: "top-edge", index: 0, placement: "after" });
  });
});
