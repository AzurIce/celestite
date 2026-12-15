export const NOTIST_PACKAGE_ASSET_PREFIX = "_notist/pkgs/";

export interface NotistPackageAssetResponse {
  assetPath: string;
  mimeType: string;
  encoding: string;
  content: string;
}

/**
 * Returns true if a decoded workspace-relative path targets the virtual
 * Notist package asset mount (`_notist/pkgs/...`).
 */
export function isNotistPackageAssetPath(relPath: string): boolean {
  const clean = relPath.replace(/^\/+/, "");
  return clean.startsWith(NOTIST_PACKAGE_ASSET_PREFIX);
}

/**
 * Validates and normalizes a URL pathname targeting `_notist/pkgs/<slug>/<file...>`.
 * Rejects traversal segments (`..`, `.`), backslashes, NUL bytes, query/hash
 * fragments, and incomplete mount paths before forwarding to `notist/readPackageAsset`.
 * Returns a clean percent-encoded relative path without a leading slash.
 */
export function normalizeNotistPackageAssetPath(
  rawPathname: string,
): string | null {
  const trimmed = rawPathname.trim().replace(/^\/+/, "");
  if (
    !trimmed ||
    trimmed.includes("?") ||
    trimmed.includes("#") ||
    trimmed.includes("\0") ||
    trimmed.includes("\\")
  ) {
    return null;
  }

  const rawSegments = trimmed.split("/");
  const decodedSegments: string[] = [];
  for (const rawSeg of rawSegments) {
    if (!rawSeg) return null;
    let decoded: string;
    try {
      decoded = decodeURIComponent(rawSeg);
    } catch {
      return null;
    }
    if (
      !decoded ||
      decoded === "." ||
      decoded === ".." ||
      decoded.includes("/") ||
      decoded.includes("\\") ||
      decoded.includes("\0")
    ) {
      return null;
    }
    decodedSegments.push(decoded);
  }

  if (
    decodedSegments.length < 4 ||
    decodedSegments[0] !== "_notist" ||
    decodedSegments[1] !== "pkgs"
  ) {
    return null;
  }

  return decodedSegments.map((seg) => encodeURIComponent(seg)).join("/");
}

/**
 * Decodes a `notist/readPackageAsset` JSON-RPC response into raw bytes + MIME type.
 */
export function decodeNotistPackageAsset(
  raw: unknown,
  fallbackMimeType = "application/octet-stream",
): { bytes: Buffer; mimeType: string } | null {
  if (!raw || typeof raw !== "object") return null;
  const rec = raw as Partial<NotistPackageAssetResponse>;
  if (typeof rec.content !== "string") return null;
  if (rec.encoding !== undefined && rec.encoding !== "base64") return null;

  const bytes = Buffer.from(rec.content, "base64");
  const serverMime =
    typeof rec.mimeType === "string" ? rec.mimeType.trim() : "";
  const mimeType =
    serverMime && serverMime !== "application/octet-stream"
      ? serverMime
      : fallbackMimeType || serverMime || "application/octet-stream";

  return { bytes, mimeType };
}

/**
 * Builds an HTTP Response for an in-memory buffer with HEAD and Range support
 * matching the `celestite-file://workspace/...` media protocol contract.
 */
export function buildBufferResponse(
  bytes: Buffer,
  contentType: string,
  method: string,
  rangeHeader: string | null,
  corsHeaders: Record<string, string>,
): Response {
  const totalSize = bytes.byteLength;

  if (method === "HEAD") {
    return new Response(null, {
      status: 200,
      headers: {
        "Content-Type": contentType,
        "Content-Length": String(totalSize),
        "Accept-Ranges": "bytes",
        "Cache-Control": "no-store",
        ...corsHeaders,
      },
    });
  }

  if (rangeHeader) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
    if (!match || totalSize === 0) {
      return new Response("Range Not Satisfiable", {
        status: 416,
        headers: {
          "Content-Range": `bytes */${totalSize}`,
          ...corsHeaders,
        },
      });
    }

    const start = match[1] ? Number.parseInt(match[1], 10) : 0;
    const end = match[2]
      ? Math.min(Number.parseInt(match[2], 10), totalSize - 1)
      : totalSize - 1;

    if (
      Number.isNaN(start) ||
      Number.isNaN(end) ||
      start < 0 ||
      start > end ||
      start >= totalSize
    ) {
      return new Response("Range Not Satisfiable", {
        status: 416,
        headers: {
          "Content-Range": `bytes */${totalSize}`,
          ...corsHeaders,
        },
      });
    }

    const slice = bytes.subarray(start, end + 1);
    return new Response(new Uint8Array(slice), {
      status: 206,
      headers: {
        "Content-Type": contentType,
        "Content-Length": String(slice.byteLength),
        "Content-Range": `bytes ${start}-${end}/${totalSize}`,
        "Accept-Ranges": "bytes",
        "Cache-Control": "no-store",
        ...corsHeaders,
      },
    });
  }

  return new Response(new Uint8Array(bytes), {
    status: 200,
    headers: {
      "Content-Type": contentType,
      "Content-Length": String(totalSize),
      "Accept-Ranges": "bytes",
      "Cache-Control": "no-store",
      ...corsHeaders,
    },
  });
}
