import { readFile, realpath, stat } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";

export const MAX_VAULT_ICON_BYTES = 256 * 1024;

export const VAULT_ICON_MIME_TYPES: Record<string, string> = {
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
};

/**
 * Ordered list of relative candidate locations probed inside a vault root
 * for auto-discovered favicons/logos.
 */
export const AUTO_VAULT_ICON_CANDIDATES: readonly string[] = [
  ".celestite/icon.svg",
  ".celestite/icon.png",
  ".celestite/icon.webp",
  ".celestite/icon.ico",
  "favicon.svg",
  "favicon.png",
  "favicon.ico",
  "static/favicon.svg",
  "static/favicon.png",
  "static/favicon.ico",
  "public/favicon.svg",
  "public/favicon.png",
  "public/favicon.ico",
  "docs/static/favicon.svg",
  "docs/static/favicon.png",
  "docs/static/favicon.ico",
  "site/static/favicon.svg",
  "site/static/favicon.png",
  "site/static/favicon.ico",
  "book/static/favicon.svg",
  "book/static/favicon.png",
  "book/static/favicon.ico",
  "assets/icon.svg",
  "assets/icon.png",
  "assets/logo.svg",
  "assets/logo.png",
  "icon.svg",
  "icon.png",
  "logo.svg",
  "logo.png",
];

interface CachedIconFile {
  mtimeMs: number;
  size: number;
  dataUrl: string;
}

const iconDataUrlCache = new Map<string, CachedIconFile>();

export function getVaultIconMimeType(filePath: string): string | null {
  const ext = extname(filePath).toLowerCase();
  return VAULT_ICON_MIME_TYPES[ext] ?? null;
}

function isLikelySvg(bytes: Buffer): boolean {
  const head = bytes.subarray(0, 1024).toString("utf8");
  return /<svg[\s>]/i.test(head);
}

/**
 * Reads a validated local icon image file as a base64 data URL.
 * Rejects unsupported extensions, non-files, empty files, and files > 256 KiB.
 */
export async function readVaultIconFileAsDataUrl(
  absPath: string,
): Promise<{ ok: true; dataUrl: string } | { ok: false; reason: string }> {
  const mimeType = getVaultIconMimeType(absPath);
  if (!mimeType) {
    return {
      ok: false,
      reason: "Unsupported image format. Choose SVG, PNG, JPG, WebP, or ICO.",
    };
  }

  let info;
  try {
    info = await stat(absPath);
  } catch {
    return { ok: false, reason: "Image file could not be read." };
  }

  if (!info.isFile()) {
    return { ok: false, reason: "Selected path is not a file." };
  }
  if (info.size <= 0) {
    return { ok: false, reason: "Selected image file is empty." };
  }
  if (info.size > MAX_VAULT_ICON_BYTES) {
    return {
      ok: false,
      reason: "Image must be 256 KiB or smaller.",
    };
  }

  const cached = iconDataUrlCache.get(absPath);
  if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size) {
    return { ok: true, dataUrl: cached.dataUrl };
  }

  let bytes: Buffer;
  try {
    bytes = await readFile(absPath);
  } catch {
    return { ok: false, reason: "Image file could not be read." };
  }

  if (bytes.byteLength === 0 || bytes.byteLength > MAX_VAULT_ICON_BYTES) {
    return { ok: false, reason: "Image must be 256 KiB or smaller." };
  }
  if (mimeType === "image/svg+xml" && !isLikelySvg(bytes)) {
    return { ok: false, reason: "Selected SVG file is not valid SVG markup." };
  }

  const dataUrl = `data:${mimeType};base64,${bytes.toString("base64")}`;
  iconDataUrlCache.set(absPath, {
    mtimeMs: info.mtimeMs,
    size: info.size,
    dataUrl,
  });
  return { ok: true, dataUrl };
}

/**
 * Safely probes common repo favicon/logo locations strictly inside `vaultRootPath`.
 * Rejects symlinks or paths that escape the vault root, and enforces the 256 KiB cap.
 */
export async function probeVaultAutoIcon(
  vaultRootPath: string,
): Promise<string | undefined> {
  let rootReal: string;
  try {
    rootReal = await realpath(vaultRootPath);
  } catch {
    return undefined;
  }

  for (const relCandidate of AUTO_VAULT_ICON_CANDIDATES) {
    const candidateAbs = resolve(rootReal, relCandidate);
    if (!candidateAbs.startsWith(rootReal + sep)) {
      continue;
    }

    let candidateReal: string;
    try {
      candidateReal = await realpath(candidateAbs);
    } catch {
      continue;
    }

    // Reject symlinks escaping outside the vault root
    if (
      candidateReal !== rootReal &&
      !candidateReal.startsWith(rootReal + sep)
    ) {
      continue;
    }

    const result = await readVaultIconFileAsDataUrl(candidateReal);
    if (result.ok) {
      return result.dataUrl;
    }
  }

  return undefined;
}
