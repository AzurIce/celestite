import type { ContextMenuItem } from "../components/ContextMenu";
import { getTransport } from "../transport";

const PLATFORM_HINT =
  typeof navigator !== "undefined"
    ? navigator.platform || navigator.userAgent
    : "";

const IS_MAC_PLATFORM = /Mac|iPhone|iPad|iPod/i.test(PLATFORM_HINT);
const IS_WINDOWS_PLATFORM = /Win/i.test(PLATFORM_HINT);

export const REVEAL_IN_FILE_MANAGER_LABEL = IS_MAC_PLATFORM
  ? "Reveal in Finder"
  : IS_WINDOWS_PLATFORM
    ? "Reveal in File Explorer"
    : "Reveal in File Manager";

export const OPEN_WITH_DEFAULT_APP_LABEL = "Open with Default App";

/**
 * Joins a workspace root path and a POSIX relative path using the root's
 * native separator (`\` on Windows roots, `/` on POSIX roots).
 */
export function joinAbsolutePath(rootPath: string, relPath: string): string {
  const isWinRoot = /^[a-zA-Z]:[\\/]/.test(rootPath) || rootPath.includes("\\");
  const cleanRel = relPath.replace(/^\/+|\/+$/g, "");
  if (!cleanRel) return rootPath;

  if (isWinRoot) {
    const base = rootPath.replace(/[\\/]+$/, "");
    return `${base}\\${cleanRel.replace(/\//g, "\\")}`;
  }
  const base = rootPath === "/" ? "" : rootPath.replace(/\/+$/, "");
  return `${base}/${cleanRel}`;
}

export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fallback below
    }
  }
  if (typeof document === "undefined") return false;
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.style.position = "fixed";
  ta.style.opacity = "0";
  document.body.appendChild(ta);
  ta.select();
  let ok = false;
  try {
    ok = document.execCommand("copy");
  } catch {
    ok = false;
  } finally {
    document.body.removeChild(ta);
  }
  return ok;
}

export function openEntryWithDefaultApp(relPath: string): void {
  const transport = getTransport();
  if (!transport.capabilities.shellIntegration) return;
  void transport.openExternal?.(relPath)?.catch((err) => {
    console.error("[celestite] Failed to open with default app:", err);
  });
}

export function revealEntryInFileManager(relPath: string): void {
  const transport = getTransport();
  if (!transport.capabilities.shellIntegration) return;
  void transport.revealInFileManager?.(relPath)?.catch((err) => {
    console.error("[celestite] Failed to reveal in file manager:", err);
  });
}

export interface FilePathMenuOptions {
  rootPath: string | null;
  relPath: string;
  kind: "file" | "folder";
  separatorBefore?: boolean;
}

/**
 * Builds Zed-style OS shell + path copy context menu items for a single file
 * or folder entry (shared across File Explorer and Editor TabBar).
 */
export function createFilePathMenuItems(
  options: FilePathMenuOptions,
): ContextMenuItem[] {
  const { rootPath, relPath, kind, separatorBefore = true } = options;
  const { shellIntegration } = getTransport().capabilities;
  const items: ContextMenuItem[] = [];

  if (shellIntegration) {
    items.push({
      id: "reveal-in-file-manager",
      label: REVEAL_IN_FILE_MANAGER_LABEL,
      separatorBefore,
      onSelect: () => revealEntryInFileManager(relPath),
    });

    if (kind === "file") {
      items.push({
        id: "open-with-default-app",
        label: OPEN_WITH_DEFAULT_APP_LABEL,
        onSelect: () => openEntryWithDefaultApp(relPath),
      });
    }
  }

  if (rootPath) {
    const absPath = joinAbsolutePath(rootPath, relPath);
    items.push({
      id: "copy-path",
      label: "Copy Path",
      separatorBefore: shellIntegration ? true : separatorBefore,
      onSelect: () => void copyTextToClipboard(absPath),
    });
  }

  if (relPath) {
    items.push({
      id: "copy-relative-path",
      label: "Copy Relative Path",
      separatorBefore: !rootPath && (shellIntegration ? true : separatorBefore),
      onSelect: () => void copyTextToClipboard(relPath),
    });
  }

  return items;
}
