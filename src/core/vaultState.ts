import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, sep } from "node:path";
import type { RecentWorkspace, VaultRailItem } from "../shared/ipc";
import {
  normalizeVaultRailItems,
  sanitizeVaultAppearance,
} from "../shared/vaultRail";
import { probeVaultAutoIcon, readVaultIconFileAsDataUrl } from "./vaultIcons";

export const DEFAULT_MAX_RECENT = 30;
const TEMP_PREFIX = ".celestite-tmp-";

export type PersistedRecentWorkspace = Omit<
  RecentWorkspace,
  "autoIconDataUrl" | "customIconDataUrl"
>;

export interface PersistedWorkspaceState {
  lastOpened: string | null;
  recent: PersistedRecentWorkspace[];
  railItems: VaultRailItem[];
}

export function formatDisplayPath(absPath: string): string {
  const home = homedir();
  if (absPath === home) return "~";
  if (absPath.startsWith(home + sep)) {
    return `~/${absPath
      .slice(home.length + 1)
      .split(sep)
      .join("/")}`;
  }
  return absPath;
}

export function stripEphemeralWorkspaceFields(
  ws: RecentWorkspace | PersistedRecentWorkspace,
): PersistedRecentWorkspace {
  const appearance = sanitizeVaultAppearance(ws);
  return {
    path: ws.path,
    name: ws.name || basename(ws.path) || ws.path,
    displayPath: formatDisplayPath(ws.path),
    lastOpenedAt: typeof ws.lastOpenedAt === "number" ? ws.lastOpenedAt : 0,
    ...appearance,
  };
}

export function parsePersistedWorkspaceState(
  raw: unknown,
  maxRecent = DEFAULT_MAX_RECENT,
): PersistedWorkspaceState {
  if (!raw || typeof raw !== "object") {
    return { lastOpened: null, recent: [], railItems: [] };
  }
  const parsed = raw as Record<string, unknown>;
  const seenPaths = new Set<string>();
  const recent: PersistedRecentWorkspace[] = [];

  if (Array.isArray(parsed.recent)) {
    for (const item of parsed.recent) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      if (typeof rec.path !== "string" || !rec.path.trim()) continue;
      if (seenPaths.has(rec.path)) continue;
      seenPaths.add(rec.path);

      const appearance = sanitizeVaultAppearance(rec);
      recent.push({
        path: rec.path,
        name:
          typeof rec.name === "string" && rec.name.trim()
            ? rec.name
            : basename(rec.path) || rec.path,
        displayPath: formatDisplayPath(rec.path),
        lastOpenedAt:
          typeof rec.lastOpenedAt === "number" ? rec.lastOpenedAt : 0,
        ...appearance,
      });

      if (recent.length >= maxRecent) break;
    }
  }

  const railItems = normalizeVaultRailItems(parsed.railItems, recent);

  return {
    lastOpened:
      typeof parsed.lastOpened === "string" ? parsed.lastOpened : null,
    recent,
    railItems,
  };
}

export async function loadPersistedWorkspaceStateFromFile(
  filePath: string,
  maxRecent = DEFAULT_MAX_RECENT,
): Promise<PersistedWorkspaceState> {
  try {
    const raw = await readFile(filePath, "utf8");
    return parsePersistedWorkspaceState(JSON.parse(raw), maxRecent);
  } catch {
    return { lastOpened: null, recent: [], railItems: [] };
  }
}

export async function savePersistedWorkspaceStateToFile(
  filePath: string,
  state: PersistedWorkspaceState,
): Promise<void> {
  const cleanRecent = state.recent.map(stripEphemeralWorkspaceFields);
  const cleanRailItems = normalizeVaultRailItems(state.railItems, cleanRecent);
  const cleanState: PersistedWorkspaceState = {
    lastOpened: state.lastOpened,
    recent: cleanRecent,
    railItems: cleanRailItems,
  };

  const dir = dirname(filePath);
  const tmp = join(dir, `${TEMP_PREFIX}${randomUUID()}`);
  await mkdir(dir, { recursive: true });
  try {
    await writeFile(tmp, `${JSON.stringify(cleanState, null, 2)}\n`, "utf8");
    await rename(tmp, filePath);
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw err;
  }
}

export async function hydrateRecentWorkspaces(
  recent: readonly PersistedRecentWorkspace[],
): Promise<RecentWorkspace[]> {
  return Promise.all(
    recent.map(async (item): Promise<RecentWorkspace> => {
      const [autoIconDataUrl, customIconResult] = await Promise.all([
        probeVaultAutoIcon(item.path),
        item.icon?.kind === "image"
          ? readVaultIconFileAsDataUrl(item.icon.path)
          : Promise.resolve(null),
      ]);

      const hydrated: RecentWorkspace = { ...item };
      if (autoIconDataUrl) {
        hydrated.autoIconDataUrl = autoIconDataUrl;
      }
      if (customIconResult && customIconResult.ok) {
        hydrated.customIconDataUrl = customIconResult.dataUrl;
      }
      return hydrated;
    }),
  );
}
