import { resolveVersionedAssetUrl } from "../store/assetHotReload";
import { getTransport } from "../transport";

export function buildWorkspaceFileUrl(relPath: string): string {
  return getTransport().assets.workspaceFileUrl(relPath);
}

function normalizeRelativePath(raw: string): string | null {
  const parts: string[] = [];
  for (const seg of raw.replace(/\\/g, "/").split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (parts.length === 0) return null;
      parts.pop();
    } else {
      parts.push(seg);
    }
  }
  return parts.join("/");
}

/**
 * Resolves a Markdown image/media URL relative to `docPath` into a safe URL
 * renderable by the renderer (`celestite-file://workspace/...` for workspace
 * assets, or `https://` / `http://` / `data:image/` for external/inline images).
 */
export function resolveMarkdownAssetUrl(
  docPath: string,
  rawUrl: string,
): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;

  // Strip surrounding angle brackets (`<path with spaces.png>`)
  const unwrapped =
    trimmed.startsWith("<") && trimmed.endsWith(">")
      ? trimmed.slice(1, -1).trim()
      : trimmed;
  if (!unwrapped) return null;

  const lower = unwrapped.toLowerCase();
  if (
    lower.startsWith("https://") ||
    lower.startsWith("http://") ||
    lower.startsWith("data:image/") ||
    getTransport().assets.isWorkspaceAssetUrl(unwrapped)
  ) {
    return unwrapped;
  }

  // Reject other schemes (`javascript:`, `file:`, `vbscript:`, etc.)
  if (/^[a-z][a-z0-9+.-]*:/i.test(unwrapped)) {
    return null;
  }

  // Strip query/hash when resolving local workspace files
  const cleanTarget = unwrapped.split(/[?#]/, 1)[0] ?? "";
  if (!cleanTarget) return null;

  let decodedTarget = cleanTarget;
  try {
    decodedTarget = decodeURIComponent(cleanTarget);
  } catch {
    // Keep raw target if percent-encoding is malformed
  }

  let resolvedRel: string | null;
  if (decodedTarget.startsWith("/")) {
    resolvedRel = normalizeRelativePath(decodedTarget.slice(1));
  } else {
    const normDoc = normalizeRelativePath(docPath) ?? "";
    const slashIdx = normDoc.lastIndexOf("/");
    const baseDir = slashIdx >= 0 ? normDoc.slice(0, slashIdx) : "";
    resolvedRel = normalizeRelativePath(
      baseDir ? `${baseDir}/${decodedTarget}` : decodedTarget,
    );
  }

  if (!resolvedRel) return null;
  return resolveVersionedAssetUrl(resolvedRel);
}

export function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "0:00";
  const total = Math.floor(seconds);
  const hrs = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return hrs > 0 ? `${hrs}:${pad(mins)}:${pad(secs)}` : `${mins}:${pad(secs)}`;
}
