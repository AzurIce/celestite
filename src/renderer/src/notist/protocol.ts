import type { LspServerStatus } from "@shared/lsp";
import { getTransport } from "../transport";
import type { NotistLspLivePreviewCaps, RequiredComponent } from "./types";

/**
 * Default desktop scheme explicitly listed in Notist's `assetBaseUrl` allowlist.
 * Runtime callers should use `getWorkspaceAssetBaseUrl()` / `getTransport().assets.notistAssetBaseUrl()`.
 */
export const WORKSPACE_ASSET_BASE_URL = "celestite-file://workspace/";

export function getWorkspaceAssetBaseUrl(): string {
  return getTransport().assets.notistAssetBaseUrl();
}
export const NOTIST_PKG_MOUNT_PREFIX = "_notist/pkgs/";
export const NOTIST_REVISION_MOUNT_PREFIX = "_notist/rev/";
export const NOTIST_EXTERNAL_WATCH_PREFIX = "_notist/external/";

const NOTIST_COMPONENT_ASSET_EXT_RE = /\.(?:js|mjs|cjs|css|wasm|json)$/i;
const NOTIST_CODE_ASSET_EXT_RE = /\.(?:js|mjs|cjs|css|wasm)$/i;
const NOTIST_DEPENDENCY_EXT_RE = /\.(?:not|js|mjs|cjs|css|wasm|json)$/i;

export function normalizeNotistRelPath(
  relPath: string | null | undefined,
): string {
  if (!relPath) return "";
  return relPath
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\/+|\/+$/g, "");
}

export function isNotistManifestPath(
  relPath: string | null | undefined,
): boolean {
  const clean = normalizeNotistRelPath(relPath);
  if (!clean) return false;
  const base = clean.slice(clean.lastIndexOf("/") + 1).toLowerCase();
  return base === "notist.toml";
}

/**
 * Returns true if saving `relPath` should notify `NotistClient` to refresh
 * live-preview widgets (Notist source modules, `Notist.toml`, or component assets).
 */
export function isNotistDependencyPath(
  relPath: string | null | undefined,
): boolean {
  const clean = normalizeNotistRelPath(relPath);
  if (!clean) return false;
  return isNotistManifestPath(clean) || NOTIST_DEPENDENCY_EXT_RE.test(clean);
}

/**
 * Returns true if `relPath` is a component asset file (`.js`/`.mjs`/`.cjs`/`.css`/`.wasm`/`.json`).
 */
export function isNotistComponentAssetPath(
  relPath: string | null | undefined,
): boolean {
  const clean = normalizeNotistRelPath(relPath);
  if (!clean) return false;
  return NOTIST_COMPONENT_ASSET_EXT_RE.test(clean);
}

/**
 * Returns true if `relPath` is an executable/style/binary component asset
 * whose unmatched change should fall back to dirtying loaded components.
 */
export function isNotistBroadComponentAssetPath(
  relPath: string | null | undefined,
): boolean {
  const clean = normalizeNotistRelPath(relPath);
  if (!clean) return false;
  return NOTIST_CODE_ASSET_EXT_RE.test(clean);
}

export function buildNotistRevisionRelPath(
  candidateRelPath: string,
  rev: number,
): string {
  const clean = candidateRelPath.replace(/^\/+/, "");
  if (rev > 0) {
    return `${NOTIST_REVISION_MOUNT_PREFIX}${rev}/${clean}`;
  }
  return clean;
}

export function isPackageMountPath(
  relPath: string | null | undefined,
): boolean {
  if (!relPath) return false;
  return relPath.replace(/^\/+/, "").startsWith(NOTIST_PKG_MOUNT_PREFIX);
}

export function isExternalNotistWatchPath(
  relPath: string | null | undefined,
): boolean {
  if (!relPath) return false;
  return relPath
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\/+/, "")
    .startsWith(NOTIST_EXTERNAL_WATCH_PREFIX);
}

export function extractNotistLivePreviewCaps(
  status?: LspServerStatus,
): NotistLspLivePreviewCaps | null {
  if (!status || status.state !== "ready") return null;
  const raw = status.capabilities?.experimental?.notist;
  if (!raw || typeof raw !== "object") return null;
  const rec = raw as Record<string, unknown>;
  const editorDecor = Boolean(rec.editorDecor);
  const evalWidgets = Boolean(rec.evalWidgets);
  const evalWidgetsIr = Boolean(rec.evalWidgetsIr);
  const evaluateDocument = Boolean(rec.evaluateDocument);
  const renderDocument = Boolean(rec.renderDocument);
  const inspectDocument = Boolean(rec.inspectDocument);
  const readPackageAsset = Boolean(rec.readPackageAsset);
  const readVirtualDocument = Boolean(rec.readVirtualDocument);
  if (
    !editorDecor &&
    !evalWidgets &&
    !evalWidgetsIr &&
    !evaluateDocument &&
    !renderDocument &&
    !inspectDocument &&
    !readPackageAsset &&
    !readVirtualDocument
  ) {
    return null;
  }
  return {
    protocolVersion:
      typeof rec.protocolVersion === "number" ? rec.protocolVersion : 1,
    editorDecor,
    evalWidgets,
    evalWidgetsIr,
    evaluateDocument,
    renderDocument,
    inspectDocument,
    readPackageAsset,
    readVirtualDocument,
  };
}

const INVALID_COMPONENT_CANDIDATE_PREFIX_RE =
  /^(?:path\+|git\+|registry\+|pkg:|[a-z][a-z0-9+.-]*:)/i;

export function isSafeNotistAssetRelPath(raw: string): boolean {
  const clean = raw.trim().replace(/^\/+/, "");
  if (!clean) return false;
  if (INVALID_COMPONENT_CANDIDATE_PREFIX_RE.test(clean)) return false;
  if (
    clean.includes("\\") ||
    clean.includes("\0") ||
    clean.includes("?") ||
    clean.includes("#")
  ) {
    return false;
  }
  const segments = clean.split("/");
  return !segments.some((seg) => !seg || seg === "." || seg === "..");
}

function isSafeComponentCandidateRelPath(clean: string): boolean {
  return isSafeNotistAssetRelPath(clean);
}

export function buildNotistComponentCandidates(
  comp: RequiredComponent,
  componentsDir: string,
): string[] {
  const candidates: string[] = [];
  const seen = new Set<string>();
  const push = (relPath: string | null | undefined) => {
    if (!relPath) return;
    const clean = relPath.trim().replace(/^\/+/, "");
    if (!isSafeComponentCandidateRelPath(clean) || seen.has(clean)) return;
    seen.add(clean);
    candidates.push(clean);
  };

  // Package component mounts (`_notist/pkgs/<slug>/...`) are already verified
  // and authorized by `notist lsp`'s `PublishPlan`; load them directly first
  // so they resolve via `celestite-file://workspace/_notist/pkgs/...` -> `notist/readPackageAsset`.
  if (isPackageMountPath(comp.entryPath)) {
    push(comp.entryPath);
  }

  if (componentsDir) {
    const dir = componentsDir;
    const normModule = comp.modulePath
      .replace(/\\/g, "/")
      .replace(/\.not$/i, "")
      .replace(/\/lib$/i, "");
    const moduleName = normModule.split("/").filter(Boolean).pop() ?? "";

    if (moduleName) {
      push(`${dir}/${moduleName}/${comp.name}.js`);
      push(`${dir}/${moduleName}/${comp.name}/index.js`);
      push(`${dir}/${moduleName}/${comp.name}.mjs`);
    }
    push(`${dir}/${comp.tag}.js`);
    push(`${dir}/${comp.tag}.mjs`);
    push(`${dir}/${comp.name}.js`);
    push(`${dir}/${comp.name}.mjs`);
    push(`${dir}/${comp.name}/index.js`);
    for (const rel of comp.scriptCandidates) {
      if (!isPackageMountPath(rel)) {
        push(`${dir}/${rel}`);
      }
    }
    push(`${dir}/index.js`);
    push(`${dir}/index.mjs`);
  }

  // Prefer the entryPath already verified by `notist lsp`
  push(comp.entryPath);

  for (const rel of comp.scriptCandidates) {
    push(rel);
  }

  return candidates;
}
