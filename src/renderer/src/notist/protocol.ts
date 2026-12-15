import type { LspServerStatus } from "@shared/lsp";
import type { NotistLspLivePreviewCaps, RequiredComponent } from "./types";

/**
 * Safe scheme explicitly listed in Notist's `assetBaseUrl` allowlist.
 * Requests under `_notist/pkgs/<slug>/...` are served via `notist/readPackageAsset`.
 */
export const WORKSPACE_ASSET_BASE_URL = "celestite-file://workspace/";
export const NOTIST_PKG_MOUNT_PREFIX = "_notist/pkgs/";

export function isPackageMountPath(
  relPath: string | null | undefined,
): boolean {
  if (!relPath) return false;
  return relPath.replace(/^\/+/, "").startsWith(NOTIST_PKG_MOUNT_PREFIX);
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
  const renderDocument = Boolean(rec.renderDocument);
  const readPackageAsset = Boolean(rec.readPackageAsset);
  const readVirtualDocument = Boolean(rec.readVirtualDocument);
  if (
    !editorDecor &&
    !evalWidgets &&
    !renderDocument &&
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
    renderDocument,
    readPackageAsset,
    readVirtualDocument,
  };
}

export function buildNotistComponentCandidates(
  comp: RequiredComponent,
  componentsDir: string,
): string[] {
  const candidates: string[] = [];
  const seen = new Set<string>();
  const push = (relPath: string | null | undefined) => {
    if (!relPath) return;
    const clean = relPath.replace(/^\/+/, "");
    if (!clean || seen.has(clean)) return;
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
