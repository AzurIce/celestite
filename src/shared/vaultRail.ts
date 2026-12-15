export const VAULT_COLOR_IDS = [
  "neutral",
  "slate",
  "blue",
  "indigo",
  "teal",
  "sage",
  "amber",
  "terracotta",
  "rose",
  "plum",
] as const;

export type VaultColorId = (typeof VAULT_COLOR_IDS)[number];

export const VAULT_PRESET_ICONS = [
  "book",
  "code",
  "crystal",
  "layers",
  "terminal",
  "compass",
  "gamepad",
  "globe",
  "database",
  "cpu",
  "feather",
  "folder",
] as const;

export type VaultPresetIcon = (typeof VAULT_PRESET_ICONS)[number];

export type VaultIconSpec =
  | { kind: "auto" }
  | { kind: "monogram" }
  | { kind: "preset"; name: VaultPresetIcon }
  | { kind: "image"; path: string };

export interface VaultAppearance {
  alias?: string;
  shortLabel?: string;
  color?: VaultColorId;
  icon?: VaultIconSpec;
}

export interface VaultRailVaultItem {
  kind: "vault";
  path: string;
}

export interface VaultRailFolderItem {
  kind: "folder";
  id: string;
  name: string;
  color?: VaultColorId;
  collapsed?: boolean;
  vaultPaths: string[];
}

export type VaultRailItem = VaultRailVaultItem | VaultRailFolderItem;

export type VaultRailDragSource =
  { kind: "vault"; path: string } | { kind: "folder"; id: string };

export type VaultRailDropTarget =
  | { kind: "top-edge"; index: number; placement: "before" | "after" }
  | { kind: "vault-stack"; targetVaultPath: string }
  | { kind: "folder-into"; folderId: string }
  | {
      kind: "folder-slot";
      folderId: string;
      vaultIndex: number;
      placement: "before" | "after";
    };

export interface VaultRailMemberRect {
  vaultPath: string;
  vaultIndex: number;
  top: number;
  bottom: number;
}

export interface VaultRailItemRect {
  index: number;
  kind: "vault" | "folder";
  key: string;
  top: number;
  bottom: number;
  collapsed?: boolean;
  headerRect?: { top: number; bottom: number };
  memberRects?: readonly VaultRailMemberRect[];
}

export const VAULT_RAIL_REORDER_EDGE_RATIO = 0.32;

export type VaultLocation =
  | { kind: "top"; index: number }
  | {
      kind: "folder";
      folderId: string;
      folderIndex: number;
      vaultIndex: number;
    };

const COLOR_SET = new Set<string>(VAULT_COLOR_IDS);
const PRESET_ICON_SET = new Set<string>(VAULT_PRESET_ICONS);

const MAX_ALIAS_LEN = 64;
const MAX_FOLDER_NAME_LEN = 48;
const MAX_SHORT_LABEL_GLYPHS = 3;

const GENERIC_PARENT_DIRS = new Set([
  "home",
  "users",
  "user",
  "files",
  "documents",
  "desktop",
  "downloads",
  "tmp",
  "temp",
  "var",
  "opt",
  "mnt",
  "media",
  "volumes",
  "root",
  "c:",
  "d:",
  "e:",
]);

const KNOWN_FOLDER_TOKENS: Record<string, string> = {
  ffxiv: "FFXIV",
  gamedev: "GameDev",
  webdev: "WebDev",
  devops: "DevOps",
  ios: "iOS",
  macos: "macOS",
  nixos: "NixOS",
  ai: "AI",
  ml: "ML",
  ui: "UI",
  ux: "UX",
  db: "DB",
  api: "API",
  cli: "CLI",
  sdk: "SDK",
  lsp: "LSP",
  rpg: "RPG",
  mmo: "MMO",
  gpu: "GPU",
  cpu: "CPU",
  os: "OS",
  vr: "VR",
  xr: "XR",
  "2d": "2D",
  "3d": "3D",
};

export function isVaultColorId(value: unknown): value is VaultColorId {
  return typeof value === "string" && COLOR_SET.has(value);
}

export function isVaultPresetIcon(value: unknown): value is VaultPresetIcon {
  return typeof value === "string" && PRESET_ICON_SET.has(value);
}

export function sanitizeAlias(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim().slice(0, MAX_ALIAS_LEN);
  return trimmed.length > 0 ? trimmed : undefined;
}

export function sanitizeFolderName(raw: unknown): string {
  if (typeof raw !== "string") return "Group";
  const trimmed = raw.trim().slice(0, MAX_FOLDER_NAME_LEN);
  return trimmed.length > 0 ? trimmed : "Group";
}

export function sanitizeShortLabel(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  return Array.from(trimmed).slice(0, MAX_SHORT_LABEL_GLYPHS).join("");
}

export function sanitizeVaultIcon(raw: unknown): VaultIconSpec | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const obj = raw as Record<string, unknown>;
  switch (obj.kind) {
    case "auto":
      return { kind: "auto" };
    case "monogram":
      return { kind: "monogram" };
    case "preset":
      return isVaultPresetIcon(obj.name)
        ? { kind: "preset", name: obj.name }
        : undefined;
    case "image":
      return typeof obj.path === "string" && obj.path.trim().length > 0
        ? { kind: "image", path: obj.path.trim() }
        : undefined;
    default:
      return undefined;
  }
}

export function sanitizeVaultAppearance(raw: unknown): VaultAppearance {
  if (!raw || typeof raw !== "object") return {};
  const obj = raw as Record<string, unknown>;
  const result: VaultAppearance = {};
  const alias = sanitizeAlias(obj.alias);
  if (alias) result.alias = alias;
  const shortLabel = sanitizeShortLabel(obj.shortLabel);
  if (shortLabel) result.shortLabel = shortLabel;
  if (isVaultColorId(obj.color)) result.color = obj.color;
  const icon = sanitizeVaultIcon(obj.icon);
  if (icon) result.icon = icon;
  return result;
}

export function getVaultDisplayName(vault: {
  name: string;
  alias?: string;
}): string {
  const alias = vault.alias?.trim();
  return alias || vault.name;
}

export function getVaultMonogram(
  labelOrName: string,
  shortLabel?: string,
): string {
  const custom = sanitizeShortLabel(shortLabel);
  if (custom) return custom;

  const cleaned = labelOrName.trim();
  if (!cleaned) return "V";

  const stripped = cleaned.replace(/^[_.\-/\\]+/, "") || cleaned;
  const firstChar = Array.from(stripped)[0] ?? "V";
  // CJK or non-Latin characters look cleanest as a single glyph
  if (/[^\x00-\x7f]/.test(firstChar)) {
    return firstChar;
  }

  const words = stripped.split(/[\s._/-]+/).filter(Boolean);
  if (words.length >= 2) {
    return `${words[0][0]}${words[1][0]}`.toUpperCase();
  }

  // Split camelCase / PascalCase boundaries (e.g. GameDev -> GD, IceXiv -> IX)
  const camelParts = stripped.match(/[A-Z]?[a-z0-9]+|[A-Z]+(?![a-z])/g);
  if (camelParts && camelParts.length >= 2) {
    return `${camelParts[0][0]}${camelParts[1][0]}`.toUpperCase();
  }

  return stripped.slice(0, 2).toUpperCase();
}

export function getVaultMiniGlyph(vault: {
  name: string;
  alias?: string;
  shortLabel?: string;
}): string {
  const custom = sanitizeShortLabel(vault.shortLabel);
  if (custom) {
    const ch = Array.from(custom)[0] ?? "V";
    return /[a-z]/.test(ch) ? ch.toUpperCase() : ch;
  }
  const display = getVaultDisplayName(vault).trim();
  const stripped = display.replace(/^[_.\-/\\]+/, "") || display;
  const ch = Array.from(stripped)[0] ?? "V";
  return /[a-z]/.test(ch) ? ch.toUpperCase() : ch;
}

function splitPathSegments(filePath: string): string[] {
  return filePath
    .trim()
    .replace(/\\/g, "/")
    .replace(/\/+$/, "")
    .split("/")
    .filter(Boolean);
}

function formatFolderToken(token: string): string {
  if (!token) return "";
  // Preserve explicit uppercase or mixed-case styling (e.g. GameDev, FFXIV, iOS)
  if (/[A-Z]/.test(token)) {
    return token;
  }
  const known = KNOWN_FOLDER_TOKENS[token.toLowerCase()];
  if (known) return known;
  // Short ASCII abbreviations without vowels (e.g. ts, js, cpp, db)
  if (/^[a-z]{2,3}$/.test(token) && !/[aeiouy]/.test(token)) {
    return token.toUpperCase();
  }
  const chars = Array.from(token);
  if (chars.length === 0) return "";
  return `${chars[0].toUpperCase()}${chars.slice(1).join("")}`;
}

export function formatSmartFolderName(rawDirName: string): string {
  const stripped = rawDirName.trim().replace(/^[_.\-]+/, "");
  if (!stripped) return "Group";
  const tokens = stripped.split(/[\s._-]+/).filter(Boolean);
  if (tokens.length === 0) return "Group";
  if (tokens.length === 1) {
    return formatFolderToken(tokens[0]).slice(0, MAX_FOLDER_NAME_LEN);
  }
  return tokens
    .map(formatFolderToken)
    .filter(Boolean)
    .join(" ")
    .slice(0, MAX_FOLDER_NAME_LEN);
}

/**
 * Infers a clean default folder name when dropping vault A onto vault B.
 * If both vaults share a meaningful parent directory name (e.g. `_ffxiv` -> `FFXIV`,
 * `_gamedev` -> `GameDev`), returns that formatted name; otherwise `"Group"`.
 */
export function inferSmartFolderName(pathA: string, pathB: string): string {
  const segsA = splitPathSegments(pathA);
  const segsB = splitPathSegments(pathB);
  if (segsA.length < 2 || segsB.length < 2) return "Group";

  const parentA = segsA[segsA.length - 2] ?? "";
  const parentB = segsB[segsB.length - 2] ?? "";
  if (!parentA || parentA.toLowerCase() !== parentB.toLowerCase()) {
    return "Group";
  }

  // Skip user home directories like `/home/<user>/<vault>` or `/Users/<user>/<vault>`
  if (segsA.length === 3) {
    const grandparent = segsA[0].toLowerCase();
    if (grandparent === "home" || grandparent === "users") {
      return "Group";
    }
  }
  // Windows `C:\Users\<user>\<vault>`
  if (segsA.length === 4 && /^[a-z]:$/i.test(segsA[0])) {
    const grandparent = segsA[1].toLowerCase();
    if (grandparent === "users") {
      return "Group";
    }
  }

  const normalizedKey = parentA.replace(/^[_.\-]+/, "").toLowerCase();
  if (!normalizedKey || GENERIC_PARENT_DIRS.has(normalizedKey)) {
    return "Group";
  }

  return formatSmartFolderName(parentA);
}

/**
 * Normalizes persisted or mutated rail layout items against the authoritative
 * `recentWorkspaces` list:
 * - Every path in `recentWorkspaces` appears exactly once.
 * - Unknown / removed paths are pruned.
 * - Empty folders are automatically removed.
 * - Newly added vaults are appended at top level.
 * - Folder IDs are guaranteed non-empty and unique.
 */
export function normalizeVaultRailItems(
  rawItems: unknown,
  recentWorkspaces: readonly { path: string }[],
): VaultRailItem[] {
  const validPaths = new Set<string>();
  const orderedRecentPaths: string[] = [];
  for (const ws of recentWorkspaces) {
    if (typeof ws?.path === "string" && ws.path && !validPaths.has(ws.path)) {
      validPaths.add(ws.path);
      orderedRecentPaths.push(ws.path);
    }
  }

  const seenPaths = new Set<string>();
  const seenFolderIds = new Set<string>();
  const result: VaultRailItem[] = [];
  let fallbackFolderSeq = 1;

  if (Array.isArray(rawItems)) {
    for (const raw of rawItems) {
      if (!raw || typeof raw !== "object") continue;
      const item = raw as Record<string, unknown>;

      if (item.kind === "vault") {
        const path = typeof item.path === "string" ? item.path : "";
        if (!path || !validPaths.has(path) || seenPaths.has(path)) continue;
        seenPaths.add(path);
        result.push({ kind: "vault", path });
        continue;
      }

      if (item.kind === "folder") {
        if (!Array.isArray(item.vaultPaths)) continue;
        const vaultPaths: string[] = [];
        for (const p of item.vaultPaths) {
          if (typeof p !== "string" || !validPaths.has(p) || seenPaths.has(p)) {
            continue;
          }
          seenPaths.add(p);
          vaultPaths.push(p);
        }
        if (vaultPaths.length === 0) continue;

        const rawId = typeof item.id === "string" ? item.id.trim() : "";
        const baseId = rawId || `folder-${fallbackFolderSeq++}`;
        let id = baseId;
        let suffix = 2;
        while (seenFolderIds.has(id)) {
          id = `${baseId}-${suffix++}`;
        }
        seenFolderIds.add(id);

        const folder: VaultRailFolderItem = {
          kind: "folder",
          id,
          name: sanitizeFolderName(item.name),
          collapsed: Boolean(item.collapsed),
          vaultPaths,
        };
        if (isVaultColorId(item.color)) {
          folder.color = item.color;
        }
        result.push(folder);
      }
    }
  }

  for (const path of orderedRecentPaths) {
    if (!seenPaths.has(path)) {
      seenPaths.add(path);
      result.push({ kind: "vault", path });
    }
  }

  return result;
}

export function isVaultActiveInFolder(
  folder: Pick<VaultRailFolderItem, "vaultPaths">,
  activePath: string | null,
): boolean {
  if (!activePath) return false;
  return folder.vaultPaths.includes(activePath);
}

export function findVaultLocation(
  items: readonly VaultRailItem[],
  vaultPath: string,
): VaultLocation | null {
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (item.kind === "vault" && item.path === vaultPath) {
      return { kind: "top", index: i };
    }
    if (item.kind === "folder") {
      const vaultIndex = item.vaultPaths.indexOf(vaultPath);
      if (vaultIndex >= 0) {
        return {
          kind: "folder",
          folderId: item.id,
          folderIndex: i,
          vaultIndex,
        };
      }
    }
  }
  return null;
}

export function listRailFolders(
  items: readonly VaultRailItem[],
): VaultRailFolderItem[] {
  return items.filter(
    (item): item is VaultRailFolderItem => item.kind === "folder",
  );
}

function removeVaultFromItems(
  items: readonly VaultRailItem[],
  vaultPath: string,
): { items: VaultRailItem[]; removed: boolean } {
  let removed = false;
  const next: VaultRailItem[] = [];
  for (const item of items) {
    if (item.kind === "vault") {
      if (item.path === vaultPath) {
        removed = true;
        continue;
      }
      next.push(item);
    } else {
      if (item.vaultPaths.includes(vaultPath)) {
        removed = true;
        const remaining = item.vaultPaths.filter((p) => p !== vaultPath);
        if (remaining.length > 0) {
          next.push({ ...item, vaultPaths: remaining });
        }
      } else {
        next.push(item);
      }
    }
  }
  return { items: next, removed };
}

function getTopLevelKey(item: VaultRailItem): string {
  return item.kind === "vault" ? `v:${item.path}` : `f:${item.id}`;
}

export function toggleFolderCollapsed(
  items: readonly VaultRailItem[],
  folderId: string,
  collapsed?: boolean,
): VaultRailItem[] {
  return items.map((item) => {
    if (item.kind !== "folder" || item.id !== folderId) return item;
    return {
      ...item,
      collapsed: collapsed !== undefined ? collapsed : !item.collapsed,
    };
  });
}

export function updateFolderMeta(
  items: readonly VaultRailItem[],
  folderId: string,
  patch: { name?: string; color?: VaultColorId | null },
): VaultRailItem[] {
  return items.map((item) => {
    if (item.kind !== "folder" || item.id !== folderId) return item;
    const next: VaultRailFolderItem = { ...item };
    if (patch.name !== undefined) {
      next.name = sanitizeFolderName(patch.name);
    }
    if (patch.color === null) {
      delete next.color;
    } else if (patch.color !== undefined && isVaultColorId(patch.color)) {
      next.color = patch.color;
    }
    return next;
  });
}

export function ungroupFolder(
  items: readonly VaultRailItem[],
  folderId: string,
): VaultRailItem[] {
  const next: VaultRailItem[] = [];
  for (const item of items) {
    if (item.kind === "folder" && item.id === folderId) {
      for (const path of item.vaultPaths) {
        next.push({ kind: "vault", path });
      }
    } else {
      next.push(item);
    }
  }
  return next;
}

export function reorderTopLevelItem(
  items: readonly VaultRailItem[],
  source: VaultRailDragSource,
  targetIndex: number,
  placement: "before" | "after",
): VaultRailItem[] {
  if (items.length === 0) return [];

  // Handle explicit append to end (e.g. trailing drop zone)
  const appendToEnd = targetIndex >= items.length;
  const clampedTargetIdx = Math.max(0, Math.min(targetIndex, items.length - 1));
  const targetItem = appendToEnd ? null : items[clampedTargetIdx];

  if (source.kind === "folder") {
    const sourceItem = items.find(
      (i): i is VaultRailFolderItem =>
        i.kind === "folder" && i.id === source.id,
    );
    if (!sourceItem) return [...items];
    if (targetItem?.kind === "folder" && targetItem.id === source.id) {
      return [...items];
    }

    const without = items.filter(
      (i) => !(i.kind === "folder" && i.id === source.id),
    );
    if (!targetItem) {
      return [...without, sourceItem];
    }
    const targetKey = getTopLevelKey(targetItem);
    const idx = without.findIndex((i) => getTopLevelKey(i) === targetKey);
    if (idx < 0) return [...without, sourceItem];
    const insertAt = placement === "before" ? idx : idx + 1;
    const next = [...without];
    next.splice(insertAt, 0, sourceItem);
    return next;
  }

  // source.kind === "vault"
  if (targetItem?.kind === "vault" && targetItem.path === source.path) {
    return [...items];
  }

  const { items: without, removed } = removeVaultFromItems(items, source.path);
  if (!removed) return [...items];

  const vaultItem: VaultRailVaultItem = { kind: "vault", path: source.path };
  if (!targetItem) {
    return [...without, vaultItem];
  }

  const targetKey = getTopLevelKey(targetItem);
  const idx = without.findIndex((i) => getTopLevelKey(i) === targetKey);
  if (idx < 0) {
    // Target was a single-vault folder that emptied when removing source
    const fallbackIdx = Math.max(0, Math.min(clampedTargetIdx, without.length));
    const next = [...without];
    next.splice(fallbackIdx, 0, vaultItem);
    return next;
  }

  const insertAt = placement === "before" ? idx : idx + 1;
  const next = [...without];
  next.splice(insertAt, 0, vaultItem);
  return next;
}

export function createFolderFromVaultDrop(
  items: readonly VaultRailItem[],
  draggedVaultPath: string,
  targetVaultPath: string,
  folderId: string,
  customName?: string,
): VaultRailItem[] {
  if (
    !draggedVaultPath ||
    !targetVaultPath ||
    draggedVaultPath === targetVaultPath
  ) {
    return [...items];
  }

  const targetLoc = findVaultLocation(items, targetVaultPath);
  if (!targetLoc) return [...items];

  // If the target vault is already inside a folder, move the dragged vault into that folder
  if (targetLoc.kind === "folder") {
    return moveVaultToFolder(
      items,
      draggedVaultPath,
      targetLoc.folderId,
      targetLoc.vaultIndex + 1,
    );
  }

  const { items: withoutDragged, removed } = removeVaultFromItems(
    items,
    draggedVaultPath,
  );
  if (!removed) return [...items];

  const folderName = sanitizeFolderName(
    customName ?? inferSmartFolderName(targetVaultPath, draggedVaultPath),
  );

  return withoutDragged.map((item) => {
    if (item.kind === "vault" && item.path === targetVaultPath) {
      return {
        kind: "folder",
        id: folderId,
        name: folderName,
        collapsed: false,
        vaultPaths: [targetVaultPath, draggedVaultPath],
      };
    }
    return item;
  });
}

export function moveVaultToFolder(
  items: readonly VaultRailItem[],
  vaultPath: string,
  targetFolderId: string,
  insertIndex?: number,
): VaultRailItem[] {
  const targetFolder = items.find(
    (i): i is VaultRailFolderItem =>
      i.kind === "folder" && i.id === targetFolderId,
  );
  if (!targetFolder) return [...items];

  const existingIdx = targetFolder.vaultPaths.indexOf(vaultPath);
  if (existingIdx >= 0) {
    if (insertIndex === undefined) return [...items];
    const remaining = targetFolder.vaultPaths.filter((p) => p !== vaultPath);
    const adjusted = existingIdx < insertIndex ? insertIndex - 1 : insertIndex;
    const clamped = Math.max(0, Math.min(adjusted, remaining.length));
    remaining.splice(clamped, 0, vaultPath);
    return items.map((item) =>
      item.kind === "folder" && item.id === targetFolderId
        ? { ...item, vaultPaths: remaining }
        : item,
    );
  }

  const { items: without, removed } = removeVaultFromItems(items, vaultPath);
  if (!removed) return [...items];

  return without.map((item) => {
    if (item.kind !== "folder" || item.id !== targetFolderId) return item;
    const nextPaths = [...item.vaultPaths];
    const clamped =
      insertIndex !== undefined
        ? Math.max(0, Math.min(insertIndex, nextPaths.length))
        : nextPaths.length;
    nextPaths.splice(clamped, 0, vaultPath);
    return { ...item, vaultPaths: nextPaths };
  });
}

export function removeVaultFromFolder(
  items: readonly VaultRailItem[],
  vaultPath: string,
): VaultRailItem[] {
  const loc = findVaultLocation(items, vaultPath);
  if (!loc || loc.kind !== "folder") return [...items];

  const next: VaultRailItem[] = [];
  for (const item of items) {
    if (item.kind === "folder" && item.id === loc.folderId) {
      const remaining = item.vaultPaths.filter((p) => p !== vaultPath);
      if (remaining.length > 0) {
        next.push({ ...item, vaultPaths: remaining });
      }
      next.push({ kind: "vault", path: vaultPath });
    } else {
      next.push(item);
    }
  }
  return next;
}

export function createFolderForVault(
  items: readonly VaultRailItem[],
  vaultPath: string,
  folderId: string,
  name: string,
  color?: VaultColorId,
): VaultRailItem[] {
  const loc = findVaultLocation(items, vaultPath);
  if (!loc) return [...items];

  const newFolder: VaultRailFolderItem = {
    kind: "folder",
    id: folderId,
    name: sanitizeFolderName(name),
    collapsed: false,
    vaultPaths: [vaultPath],
  };
  if (color && isVaultColorId(color)) {
    newFolder.color = color;
  }

  if (loc.kind === "top") {
    return items.map((item, idx) => (idx === loc.index ? newFolder : item));
  }

  const next: VaultRailItem[] = [];
  for (const item of items) {
    if (item.kind === "folder" && item.id === loc.folderId) {
      const remaining = item.vaultPaths.filter((p) => p !== vaultPath);
      if (remaining.length > 0) {
        next.push({ ...item, vaultPaths: remaining });
      }
      next.push(newFolder);
    } else {
      next.push(item);
    }
  }
  return next;
}

type DraggedRectLocation =
  | { kind: "top"; index: number }
  | {
      kind: "folder";
      folderId: string;
      folderIndex: number;
      vaultIndex: number;
    };

function findDraggedRectLocation(
  draggedItem: VaultRailDragSource,
  itemRects: readonly VaultRailItemRect[],
): DraggedRectLocation | null {
  if (draggedItem.kind === "folder") {
    const match = itemRects.find(
      (r) => r.kind === "folder" && r.key === draggedItem.id,
    );
    return match ? { kind: "top", index: match.index } : null;
  }

  for (const rect of itemRects) {
    if (rect.kind === "vault" && rect.key === draggedItem.path) {
      return { kind: "top", index: rect.index };
    }
    if (rect.kind === "folder" && rect.memberRects) {
      const member = rect.memberRects.find(
        (m) => m.vaultPath === draggedItem.path,
      );
      if (member) {
        return {
          kind: "folder",
          folderId: rect.key,
          folderIndex: rect.index,
          vaultIndex: member.vaultIndex,
        };
      }
    }
  }

  return null;
}

function isNoOpVaultRailDropTarget(
  target: VaultRailDropTarget,
  draggedItem: VaultRailDragSource,
  draggedLoc: DraggedRectLocation | null,
): boolean {
  switch (target.kind) {
    case "top-edge": {
      if (draggedLoc?.kind !== "top") return false;
      if (target.index === draggedLoc.index) return true;
      if (
        target.placement === "after" &&
        target.index === draggedLoc.index - 1
      ) {
        return true;
      }
      if (
        target.placement === "before" &&
        target.index === draggedLoc.index + 1
      ) {
        return true;
      }
      return false;
    }
    case "vault-stack": {
      return (
        draggedItem.kind !== "vault" ||
        target.targetVaultPath === draggedItem.path
      );
    }
    case "folder-into": {
      if (draggedItem.kind !== "vault") return true;
      return (
        draggedLoc?.kind === "folder" && draggedLoc.folderId === target.folderId
      );
    }
    case "folder-slot": {
      if (draggedItem.kind !== "vault") return true;
      if (
        draggedLoc?.kind !== "folder" ||
        draggedLoc.folderId !== target.folderId
      ) {
        return false;
      }
      if (target.vaultIndex === draggedLoc.vaultIndex) return true;
      if (
        target.placement === "after" &&
        target.vaultIndex === draggedLoc.vaultIndex - 1
      ) {
        return true;
      }
      if (
        target.placement === "before" &&
        target.vaultIndex === draggedLoc.vaultIndex + 1
      ) {
        return true;
      }
      return false;
    }
  }
}

/**
 * Pure continuous geometry resolver for Vault Rail pointer drag-and-drop.
 *
 * Guarantees zero dead zones:
 * - Above the first item -> `top-edge` before index 0
 * - Below the last item -> `top-edge` after last index
 * - Inter-tile gaps -> nearest `top-edge` (`before` / `after`)
 * - Folder drags -> 50%/50% pure top-level reorder (folders never nest)
 * - Vault drags over top-level vaults / collapsed folders -> generous outer 32%
 *   reorder zones (`before` / `after`) and intentional inner 36% group/add zone
 * - Vault drags over expanded folders -> header & bottom boundary target top-level
 *   `before`/`after` for effortless drag-out; member tiles & inter-member gaps
 *   use a 50%/50% split for smooth intra-folder reordering
 * - No-op self/adjacent targets return `null` so no misleading indicator renders
 */
export function resolveVaultRailDropTarget(
  pointerY: number,
  draggedItem: VaultRailDragSource,
  itemRects: readonly VaultRailItemRect[],
): VaultRailDropTarget | null {
  if (itemRects.length === 0) return null;

  const draggedLoc = findDraggedRectLocation(draggedItem, itemRects);
  const finalize = (
    candidate: VaultRailDropTarget | null,
  ): VaultRailDropTarget | null => {
    if (!candidate) return null;
    return isNoOpVaultRailDropTarget(candidate, draggedItem, draggedLoc)
      ? null
      : candidate;
  };

  const first = itemRects[0];
  if (pointerY < first.top) {
    return finalize({
      kind: "top-edge",
      index: first.index,
      placement: "before",
    });
  }

  const last = itemRects[itemRects.length - 1];
  if (pointerY > last.bottom) {
    return finalize({
      kind: "top-edge",
      index: last.index,
      placement: "after",
    });
  }

  for (let i = 0; i < itemRects.length; i++) {
    const rect = itemRects[i];

    // Gap between previous item and this item -> nearest top-level insertion edge
    if (i > 0) {
      const prev = itemRects[i - 1];
      if (pointerY > prev.bottom && pointerY < rect.top) {
        const midGap = (prev.bottom + rect.top) / 2;
        return finalize(
          pointerY <= midGap
            ? { kind: "top-edge", index: prev.index, placement: "after" }
            : { kind: "top-edge", index: rect.index, placement: "before" },
        );
      }
    }

    if (pointerY < rect.top || pointerY > rect.bottom) {
      continue;
    }

    const height = rect.bottom - rect.top;
    const ratio = height > 0 ? (pointerY - rect.top) / height : 0.5;

    // Folders only ever reorder at top level (50% / 50%)
    if (draggedItem.kind === "folder") {
      return finalize({
        kind: "top-edge",
        index: rect.index,
        placement: ratio < 0.5 ? "before" : "after",
      });
    }

    // Vault dragged over top-level vault
    if (rect.kind === "vault") {
      if (ratio < VAULT_RAIL_REORDER_EDGE_RATIO) {
        return finalize({
          kind: "top-edge",
          index: rect.index,
          placement: "before",
        });
      }
      if (ratio > 1 - VAULT_RAIL_REORDER_EDGE_RATIO) {
        return finalize({
          kind: "top-edge",
          index: rect.index,
          placement: "after",
        });
      }
      return finalize({
        kind: "vault-stack",
        targetVaultPath: rect.key,
      });
    }

    // Vault dragged over collapsed folder (or empty expanded folder fallback)
    const members = rect.memberRects ?? [];
    if (rect.collapsed || members.length === 0) {
      if (ratio < VAULT_RAIL_REORDER_EDGE_RATIO) {
        return finalize({
          kind: "top-edge",
          index: rect.index,
          placement: "before",
        });
      }
      if (ratio > 1 - VAULT_RAIL_REORDER_EDGE_RATIO) {
        return finalize({
          kind: "top-edge",
          index: rect.index,
          placement: "after",
        });
      }
      return finalize({
        kind: "folder-into",
        folderId: rect.key,
      });
    }

    // Vault dragged over expanded folder:
    // Header & top capsule boundary -> top-level before folder
    if (rect.headerRect && pointerY <= rect.headerRect.bottom) {
      return finalize({
        kind: "top-edge",
        index: rect.index,
        placement: "before",
      });
    }

    // Below last member (capsule bottom padding/border) -> top-level after folder
    const lastMember = members[members.length - 1];
    if (pointerY > lastMember.bottom) {
      return finalize({
        kind: "top-edge",
        index: rect.index,
        placement: "after",
      });
    }

    // Above first member (gap between header and first member, or top without headerRect)
    const firstMember = members[0];
    if (pointerY < firstMember.top) {
      if (!rect.headerRect) {
        return finalize({
          kind: "top-edge",
          index: rect.index,
          placement: "before",
        });
      }
      return finalize({
        kind: "folder-slot",
        folderId: rect.key,
        vaultIndex: firstMember.vaultIndex,
        placement: "before",
      });
    }

    // Over member tiles & inter-member gaps -> pure 50% / 50% intra-folder reorder
    for (let m = 0; m < members.length; m++) {
      const member = members[m];
      if (m > 0) {
        const prevMember = members[m - 1];
        if (pointerY > prevMember.bottom && pointerY < member.top) {
          const midGap = (prevMember.bottom + member.top) / 2;
          return finalize(
            pointerY <= midGap
              ? {
                  kind: "folder-slot",
                  folderId: rect.key,
                  vaultIndex: prevMember.vaultIndex,
                  placement: "after",
                }
              : {
                  kind: "folder-slot",
                  folderId: rect.key,
                  vaultIndex: member.vaultIndex,
                  placement: "before",
                },
          );
        }
      }

      if (pointerY >= member.top && pointerY <= member.bottom) {
        const mHeight = member.bottom - member.top;
        const mRatio = mHeight > 0 ? (pointerY - member.top) / mHeight : 0.5;
        return finalize({
          kind: "folder-slot",
          folderId: rect.key,
          vaultIndex: member.vaultIndex,
          placement: mRatio < 0.5 ? "before" : "after",
        });
      }
    }
  }

  return null;
}
