import { existsSync, realpathSync } from "node:fs";
import { dirname, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { ForbiddenPathError, isBlockedSensitivePath } from "./pathSecurity";

export const VIRTUAL_VAULT_URI_PREFIX = "vault:///";
export const LEGACY_VIRTUAL_VAULT_FILE_PREFIX = "file:///vault";
export const VIRTUAL_VAULT_PATH_PREFIX = "/vault";

const PASSTHROUGH_SCHEMES = ["notist-builtin:///", "notist-git:///"] as const;

/**
 * Text/prose fields in LSP payloads whose values may legitimately contain
 * arbitrary user-authored strings (including literal `file://` or `../` text)
 * and therefore must NOT be interpreted as document URIs on inbound rewriting.
 */
const INBOUND_LITERAL_TEXT_KEYS = new Set([
  "text",
  "newText",
  "query",
  "newName",
  "insertText",
  "filterText",
  "sortText",
  "label",
  "detail",
  "documentation",
]);

export interface LspUriRewriteOptions {
  /** Block `.git/` and `.env*` sensitive paths on inbound URIs (default: false) */
  blockSensitivePaths?: boolean;
}

function normalizeRootRealPath(rootRealPath: string): string {
  const resolved = resolve(rootRealPath).replace(/\\/g, "/");
  return resolved === "/" ? "/" : resolved.replace(/\/+$/, "");
}

function isPassthroughUri(value: string): boolean {
  for (const prefix of PASSTHROUGH_SCHEMES) {
    if (value.startsWith(prefix)) return true;
  }
  return false;
}

/**
 * Encodes a vault-relative POSIX path into a canonical `vault:///<encoded>` URI.
 * Empty string maps to `vault:///`.
 */
export function relPathToVaultUri(relPath: string): string {
  const clean = relPath.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (!clean) return VIRTUAL_VAULT_URI_PREFIX;
  const encoded = clean
    .split("/")
    .map((seg) => encodeURIComponent(seg))
    .join("/");
  return `${VIRTUAL_VAULT_URI_PREFIX}${encoded}`;
}

function parseAndValidateVaultRelPath(
  rawRel: string,
  normRoot: string,
  options?: LspUriRewriteOptions,
): string {
  if (rawRel.includes("\0") || rawRel.includes("\\")) {
    throw new ForbiddenPathError("Invalid characters in vault URI");
  }

  // Strip trailing slashes (e.g. directory URI `vault:///notes/` or root `vault:///`)
  const trimmed = rawRel.replace(/\/+$/, "");
  if (!trimmed) {
    return normRoot;
  }

  const rawSegments = trimmed.split("/");
  const decodedSegments: string[] = [];

  for (const rawSeg of rawSegments) {
    if (!rawSeg) {
      throw new ForbiddenPathError("Empty path segment in vault URI");
    }
    let decoded: string;
    try {
      decoded = decodeURIComponent(rawSeg);
    } catch {
      throw new ForbiddenPathError("Malformed percent-encoding in vault URI");
    }
    if (
      !decoded ||
      decoded === "." ||
      decoded === ".." ||
      decoded.includes("/") ||
      decoded.includes("\\") ||
      decoded.includes("\0")
    ) {
      throw new ForbiddenPathError(
        `Unsafe path traversal segment in vault URI: ${rawSeg}`,
      );
    }
    decodedSegments.push(decoded);
  }

  const cleanRel = decodedSegments.join("/");
  if (options?.blockSensitivePaths && isBlockedSensitivePath(cleanRel)) {
    throw new ForbiddenPathError(`Access to ${cleanRel} is forbidden`);
  }

  const nativeRoot = resolve(normRoot);
  const candidate = resolve(nativeRoot, ...decodedSegments);
  if (
    candidate !== nativeRoot &&
    !candidate.startsWith(`${nativeRoot}${sep}`)
  ) {
    throw new ForbiddenPathError("Vault URI escapes workspace root");
  }

  // If the workspace root exists on disk, verify symlinks along the resolved path
  // cannot escape the real workspace root.
  if (existsSync(nativeRoot)) {
    let realRoot: string;
    try {
      realRoot = realpathSync(nativeRoot);
    } catch {
      realRoot = nativeRoot;
    }
    let checkPath = candidate;
    while (checkPath !== nativeRoot) {
      if (existsSync(checkPath)) {
        const real = realpathSync(checkPath);
        if (real !== realRoot && !real.startsWith(`${realRoot}${sep}`)) {
          throw new ForbiddenPathError("Symlink URI escapes workspace root");
        }
        break;
      }
      const parent = dirname(checkPath);
      if (parent === checkPath) break;
      checkPath = parent;
    }
  }

  return candidate;
}

/**
 * Rewrites a single client-supplied URI string to a validated host `file://` URI.
 * - `vault:///rel/path` (and legacy `file:///vault/rel/path`) -> `file://<rootRealPath>/rel/path`
 * - `notist-builtin:///` and `notist-git:///` -> passed through unchanged
 * - Any path traversal, non-empty `vault://authority`, or direct host `file://` URI throws `ForbiddenPathError`.
 */
export function rewriteClientUriToHostUri(
  value: string,
  rootRealPath: string,
  options?: LspUriRewriteOptions,
): string {
  if (!value) return value;
  if (isPassthroughUri(value)) return value;

  const normRoot = normalizeRootRealPath(rootRealPath);

  if (value.startsWith("vault://")) {
    if (!value.startsWith(VIRTUAL_VAULT_URI_PREFIX)) {
      throw new ForbiddenPathError(
        "Invalid vault URI: authority must be empty (use vault:///)",
      );
    }
    const rawRel = value.slice(VIRTUAL_VAULT_URI_PREFIX.length);
    const hostPath = parseAndValidateVaultRelPath(rawRel, normRoot, options);
    return pathToFileURL(hostPath).href;
  }

  if (
    value === LEGACY_VIRTUAL_VAULT_FILE_PREFIX ||
    value.startsWith(`${LEGACY_VIRTUAL_VAULT_FILE_PREFIX}/`)
  ) {
    const rawRel =
      value === LEGACY_VIRTUAL_VAULT_FILE_PREFIX
        ? ""
        : value.slice(`${LEGACY_VIRTUAL_VAULT_FILE_PREFIX}/`.length);
    const hostPath = parseAndValidateVaultRelPath(rawRel, normRoot, options);
    return pathToFileURL(hostPath).href;
  }

  if (/^file:/i.test(value)) {
    throw new ForbiddenPathError(
      "Direct host file:// URIs are not permitted from remote clients",
    );
  }

  return value;
}

/**
 * Recursively rewrites client LSP JSON-RPC payloads (inbound) from virtual
 * `vault:///` URIs to validated host `file://<rootRealPath>/...` URIs.
 * Rewrites both object values and object keys (e.g. `WorkspaceEdit.changes`).
 */
export function rewriteClientToHostLspPayload<T>(
  payload: T,
  rootRealPath: string,
  options?: LspUriRewriteOptions,
): T {
  const walk = (value: unknown, parentKey?: string): unknown => {
    if (typeof value === "string") {
      if (parentKey && INBOUND_LITERAL_TEXT_KEYS.has(parentKey)) {
        return value;
      }
      return rewriteClientUriToHostUri(value, rootRealPath, options);
    }
    if (Array.isArray(value)) {
      return value.map((item) => walk(item));
    }
    if (value && typeof value === "object") {
      const out: Record<string, unknown> = {};
      for (const [rawKey, rawVal] of Object.entries(
        value as Record<string, unknown>,
      )) {
        const nextKey =
          rawKey.startsWith("vault://") || /^file:/i.test(rawKey)
            ? rewriteClientUriToHostUri(rawKey, rootRealPath, options)
            : rawKey;
        out[nextKey] = walk(rawVal, rawKey);
      }
      return out;
    }
    return value;
  };

  return walk(payload) as T;
}

/**
 * Attempts to convert a single `file://` URI pointing inside `normRoot`
 * into a canonical `vault:///...` URI. Returns `null` if the URI is not a
 * local `file://` URI within `normRoot`.
 */
export function tryHostFileUriToVaultUri(
  uri: string,
  rootRealPath: string,
): string | null {
  if (!/^file:\/\//i.test(uri)) return null;
  const normRoot = normalizeRootRealPath(rootRealPath);

  let decodedPathname: string;
  try {
    const parsed = new URL(uri);
    if (parsed.protocol !== "file:") return null;
    if (parsed.hostname && parsed.hostname.toLowerCase() !== "localhost") {
      return null;
    }
    decodedPathname = parsed.pathname
      .split("/")
      .map((seg) => {
        try {
          return decodeURIComponent(seg);
        } catch {
          return seg;
        }
      })
      .join("/");
  } catch {
    return null;
  }

  // Normalize Windows drive letter form `/C:/...` -> `C:/...`
  if (/^\/[a-zA-Z]:\//.test(decodedPathname)) {
    decodedPathname = decodedPathname.slice(1);
  }

  const normPath =
    decodedPathname === "/"
      ? "/"
      : decodedPathname.replace(/\\/g, "/").replace(/\/+$/, "");

  const isWin = /^[a-zA-Z]:(?:\/|$)/.test(normRoot);
  const cmpPath = isWin ? normPath.toLowerCase() : normPath;
  const cmpRoot = isWin ? normRoot.toLowerCase() : normRoot;

  if (cmpPath === cmpRoot) {
    return VIRTUAL_VAULT_URI_PREFIX;
  }
  const rootPrefix = cmpRoot === "/" ? "/" : `${cmpRoot}/`;
  if (!cmpPath.startsWith(rootPrefix)) {
    return null;
  }
  const rel = normPath.slice(rootPrefix.length);
  return relPathToVaultUri(rel);
}

const EMBEDDED_FILE_URI_RE = /file:\/\/[^\s"'<>)\]}]+/gi;

function rewriteHostStringToClient(
  str: string,
  normRoot: string,
  rootFileUrl: string,
  rawRootFileUrl: string,
): string {
  if (!str) return str;
  if (isPassthroughUri(str) && !str.includes(normRoot)) {
    return str;
  }

  // Fast path: whole string is a file:// URI (including unencoded spaces or CJK)
  if (/^file:\/\//i.test(str) && !/[\r\n\t"'<>()[\]]/.test(str)) {
    const converted = tryHostFileUriToVaultUri(str, normRoot);
    if (converted !== null) {
      return converted;
    }
  }

  // Exact match or prefix match on raw filesystem path
  if (str === normRoot || str === `${normRoot}/`) {
    return VIRTUAL_VAULT_PATH_PREFIX;
  }
  if (str.startsWith(`${normRoot}/`)) {
    const rel = str.slice(normRoot.length + 1);
    return `${VIRTUAL_VAULT_PATH_PREFIX}/${rel}`;
  }

  let result = str;

  // Rewrite any embedded file:// URIs inside prose, markdown links, or diagnostic messages
  if (/file:\/\//i.test(result)) {
    result = result.replace(EMBEDDED_FILE_URI_RE, (match) => {
      const converted = tryHostFileUriToVaultUri(match, normRoot);
      return converted ?? match;
    });
  }

  // Final safety sweep: guarantee host rootRealPath (encoded or raw) never leaks
  if (result.includes(rootFileUrl)) {
    result = result
      .split(`${rootFileUrl}/`)
      .join(VIRTUAL_VAULT_URI_PREFIX)
      .split(rootFileUrl)
      .join(VIRTUAL_VAULT_URI_PREFIX);
  }
  if (rawRootFileUrl !== rootFileUrl && result.includes(rawRootFileUrl)) {
    result = result
      .split(`${rawRootFileUrl}/`)
      .join(VIRTUAL_VAULT_URI_PREFIX)
      .split(rawRootFileUrl)
      .join(VIRTUAL_VAULT_URI_PREFIX);
  }
  if (normRoot !== "/" && result.includes(normRoot)) {
    result = result
      .split(`${normRoot}/`)
      .join(`${VIRTUAL_VAULT_PATH_PREFIX}/`)
      .split(normRoot)
      .join(VIRTUAL_VAULT_PATH_PREFIX);
  }

  return result;
}

/**
 * Recursively rewrites host LSP JSON-RPC results and notifications (outbound)
 * so all `file://<rootRealPath>/...` URIs (in both object values and keys, such
 * as `WorkspaceEdit.changes`, `documentChanges`, `publishDiagnostics`,
 * `Location`, `LocationLink`, `notist/evaluateDocument`, `notist/inspectDocument`,
 * `notist/editorDecor`, etc.) become canonical `vault:///...` URIs and no host absolute root path
 * ever leaks to remote clients.
 */
export function rewriteHostToClientLspPayload<T>(
  payload: T,
  rootRealPath: string,
): T {
  const normRoot = normalizeRootRealPath(rootRealPath);
  const rootFileUrl = pathToFileURL(resolve(normRoot)).href.replace(/\/+$/, "");
  const rawRootFileUrl = normRoot.startsWith("/")
    ? `file://${normRoot}`
    : `file:///${normRoot}`;

  const walk = (value: unknown): unknown => {
    if (typeof value === "string") {
      return rewriteHostStringToClient(
        value,
        normRoot,
        rootFileUrl,
        rawRootFileUrl,
      );
    }
    if (Array.isArray(value)) {
      return value.map((item) => walk(item));
    }
    if (value && typeof value === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        const nextKey = rewriteHostStringToClient(
          k,
          normRoot,
          rootFileUrl,
          rawRootFileUrl,
        );
        out[nextKey] = walk(v);
      }
      return out;
    }
    return value;
  };

  return walk(payload) as T;
}
