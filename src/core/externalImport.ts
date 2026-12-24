import { constants as fsConstants } from "node:fs";
import {
  copyFile,
  lstat,
  mkdir,
  readdir,
  realpath,
  stat,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";
import {
  MAX_EXTERNAL_MEMORY_FILE_BYTES,
  MAX_EXTERNAL_MEMORY_TOTAL_BYTES,
  type ExternalMemoryFileInput,
  type ImportedExternalEntry,
  type ImportExternalOptions,
  type ImportExternalResult,
  type SkippedExternalEntry,
} from "../shared/ipc";
import { TEMP_PREFIX } from "./fileWatch";

const MAX_DEDUPE_ATTEMPTS = 10_000;
const MAX_RECURSION_DEPTH = 64;

export interface ExternalImportExecutionResult extends ImportExternalResult {
  createdAbsPaths: string[];
  targetRelDir: string;
}

/**
 * Allows only reloads/navigations to the application's own renderer entry URL
 * so dropping external files or links outside drop zones can never replace the app.
 */
export function isAllowedAppNavigation(
  targetUrl: string,
  allowedUrl: string,
): boolean {
  try {
    const target = new URL(targetUrl);
    const allowed = new URL(allowedUrl);
    if (allowed.protocol === "file:") {
      return (
        target.protocol === "file:" && target.pathname === allowed.pathname
      );
    }
    if (allowed.protocol === "http:" || allowed.protocol === "https:") {
      return (
        target.origin === allowed.origin &&
        (target.pathname === allowed.pathname || target.pathname === "/")
      );
    }
    return false;
  } catch {
    return false;
  }
}

export function isSameOrAncestorPath(
  ancestorReal: string,
  candidateReal: string,
): boolean {
  if (candidateReal === ancestorReal) return true;
  const prefix = ancestorReal.endsWith(sep) ? ancestorReal : ancestorReal + sep;
  return candidateReal.startsWith(prefix);
}

function parseRelFolderSegments(relFolder: string): string[] {
  const normalized = relFolder.trim();
  if (!normalized) return [];
  if (normalized.includes("\0") || normalized.includes("\\")) {
    throw new Error(`Invalid target folder path: ${relFolder}`);
  }
  const segments = normalized.split("/");
  for (const seg of segments) {
    if (!seg || seg === "." || seg === "..") {
      throw new Error(`Unsafe target folder path segment in: ${relFolder}`);
    }
  }
  return segments;
}

async function pathExistsLstat(absPath: string): Promise<boolean> {
  try {
    await lstat(absPath);
    return true;
  } catch {
    return false;
  }
}

export async function resolveImportTargetDir(
  rootRealPath: string,
  targetFolder: string,
): Promise<{ absDir: string; realDir: string; relDir: string }> {
  const canonicalRoot = await realpath(rootRealPath);
  const segments = parseRelFolderSegments(targetFolder);
  if (segments.length === 0) {
    return { absDir: canonicalRoot, realDir: canonicalRoot, relDir: "" };
  }

  const candidate = resolve(canonicalRoot, ...segments);
  if (!isSameOrAncestorPath(canonicalRoot, candidate)) {
    throw new Error("Target directory escapes workspace root");
  }

  let checkPath = candidate;
  while (checkPath !== canonicalRoot) {
    if (await pathExistsLstat(checkPath)) {
      const real = await realpath(checkPath);
      if (!isSameOrAncestorPath(canonicalRoot, real)) {
        throw new Error("Target directory symlink escapes workspace root");
      }
      break;
    }
    const parent = dirname(checkPath);
    if (parent === checkPath) break;
    checkPath = parent;
  }

  if (await pathExistsLstat(candidate)) {
    const info = await stat(candidate);
    if (!info.isDirectory()) {
      throw new Error(`Target path is not a directory: ${targetFolder}`);
    }
  } else {
    await mkdir(candidate, { recursive: true });
  }

  const realDir = await realpath(candidate);
  if (!isSameOrAncestorPath(canonicalRoot, realDir)) {
    throw new Error("Target directory escapes workspace root");
  }

  return {
    absDir: candidate,
    realDir,
    relDir: segments.join("/"),
  };
}

export function splitNameForDedupe(
  name: string,
  isDirectory: boolean,
): { stem: string; ext: string } {
  if (isDirectory) {
    return { stem: name, ext: "" };
  }
  const dot = name.lastIndexOf(".");
  if (dot > 0 && dot < name.length - 1) {
    return { stem: name.slice(0, dot), ext: name.slice(dot) };
  }
  return { stem: name, ext: "" };
}

export function formatDeduplicatedName(
  desiredName: string,
  counter: number,
  isDirectory: boolean,
): string {
  if (counter === 0) return desiredName;
  const { stem, ext } = splitNameForDedupe(desiredName, isDirectory);
  return `${stem} (${counter})${ext}`;
}

export function sanitizeImportFileName(
  rawName: string,
  fallback = "untitled",
): string | null {
  if (typeof rawName !== "string") return null;
  if (
    rawName.includes("\0") ||
    rawName.includes("/") ||
    rawName.includes("\\") ||
    /[\x00-\x1f\x7f]/.test(rawName)
  ) {
    return null;
  }
  const trimmed = rawName.trim();
  if (trimmed === "." || trimmed === "..") {
    return null;
  }
  return trimmed || fallback;
}

function isEexistError(err: unknown): boolean {
  return (
    err !== null &&
    typeof err === "object" &&
    "code" in err &&
    (err as { code?: unknown }).code === "EEXIST"
  );
}

async function copyFileWithDedupe(
  srcAbs: string,
  targetDirAbs: string,
  desiredName: string,
): Promise<{ name: string; absPath: string }> {
  for (let i = 0; i < MAX_DEDUPE_ATTEMPTS; i++) {
    const candidateName = formatDeduplicatedName(desiredName, i, false);
    const destAbs = join(targetDirAbs, candidateName);
    try {
      await copyFile(srcAbs, destAbs, fsConstants.COPYFILE_EXCL);
      return { name: candidateName, absPath: destAbs };
    } catch (err) {
      if (isEexistError(err)) continue;
      throw err;
    }
  }
  throw new Error(`Could not allocate unique name for ${desiredName}`);
}

async function writeBytesWithDedupe(
  bytes: Uint8Array,
  targetDirAbs: string,
  desiredName: string,
): Promise<{ name: string; absPath: string }> {
  for (let i = 0; i < MAX_DEDUPE_ATTEMPTS; i++) {
    const candidateName = formatDeduplicatedName(desiredName, i, false);
    const destAbs = join(targetDirAbs, candidateName);
    try {
      await writeFile(destAbs, bytes, { flag: "wx" });
      return { name: candidateName, absPath: destAbs };
    } catch (err) {
      if (isEexistError(err)) continue;
      throw err;
    }
  }
  throw new Error(`Could not allocate unique name for ${desiredName}`);
}

async function createDirWithDedupe(
  targetDirAbs: string,
  desiredName: string,
): Promise<{ name: string; absPath: string }> {
  for (let i = 0; i < MAX_DEDUPE_ATTEMPTS; i++) {
    const candidateName = formatDeduplicatedName(desiredName, i, true);
    const destAbs = join(targetDirAbs, candidateName);
    try {
      await mkdir(destAbs);
      return { name: candidateName, absPath: destAbs };
    } catch (err) {
      if (isEexistError(err)) continue;
      throw err;
    }
  }
  throw new Error(`Could not allocate unique folder name for ${desiredName}`);
}

async function copyDirectoryContentsRecursive(
  srcDirReal: string,
  destDirAbs: string,
  targetDirReal: string,
  state: {
    skipped: SkippedExternalEntry[];
    createdAbsPaths: string[];
  },
  depth: number,
): Promise<void> {
  if (depth > MAX_RECURSION_DEPTH) {
    state.skipped.push({
      source: srcDirReal,
      reason: "Skipped directory exceeding maximum nesting depth",
    });
    return;
  }

  let dirents;
  try {
    dirents = await readdir(srcDirReal, { withFileTypes: true });
  } catch (err) {
    state.skipped.push({
      source: srcDirReal,
      reason:
        err instanceof Error ? err.message : "Failed to read source directory",
    });
    return;
  }

  dirents.sort((a, b) => a.name.localeCompare(b.name));

  for (const dirent of dirents) {
    const name = dirent.name;
    if (name.startsWith(TEMP_PREFIX)) continue;

    const entrySrcAbs = join(srcDirReal, name);
    const safeName = sanitizeImportFileName(name, "");
    if (!safeName) {
      state.skipped.push({
        source: entrySrcAbs,
        reason: "Skipped entry with unsafe filename",
      });
      continue;
    }

    if (dirent.isSymbolicLink()) {
      state.skipped.push({
        source: entrySrcAbs,
        reason: "Skipped symbolic link",
      });
      continue;
    }

    if (dirent.isDirectory()) {
      let childSrcReal: string;
      try {
        childSrcReal = await realpath(entrySrcAbs);
      } catch {
        state.skipped.push({
          source: entrySrcAbs,
          reason: "Failed to resolve source subdirectory",
        });
        continue;
      }

      if (isSameOrAncestorPath(childSrcReal, targetDirReal)) {
        state.skipped.push({
          source: entrySrcAbs,
          reason:
            "Cannot copy a folder into itself or one of its subdirectories",
        });
        continue;
      }

      const childDestAbs = join(destDirAbs, safeName);
      try {
        await mkdir(childDestAbs);
        state.createdAbsPaths.push(childDestAbs);
      } catch (err) {
        state.skipped.push({
          source: entrySrcAbs,
          reason:
            err instanceof Error
              ? err.message
              : "Failed to create destination subdirectory",
        });
        continue;
      }

      await copyDirectoryContentsRecursive(
        childSrcReal,
        childDestAbs,
        targetDirReal,
        state,
        depth + 1,
      );
      continue;
    }

    if (dirent.isFile()) {
      const childDestAbs = join(destDirAbs, safeName);
      try {
        await copyFile(entrySrcAbs, childDestAbs, fsConstants.COPYFILE_EXCL);
        state.createdAbsPaths.push(childDestAbs);
      } catch (err) {
        state.skipped.push({
          source: entrySrcAbs,
          reason:
            err instanceof Error ? err.message : "Failed to copy source file",
        });
      }
      continue;
    }

    state.skipped.push({
      source: entrySrcAbs,
      reason: "Skipped unsupported file type",
    });
  }
}

export async function importExternalPathsIntoRoot(
  rootRealPath: string,
  targetFolder: string,
  sourcePaths: readonly string[],
  options?: ImportExternalOptions,
): Promise<ExternalImportExecutionResult> {
  const allowDirectories = options?.allowDirectories ?? true;
  const { absDir, realDir, relDir } = await resolveImportTargetDir(
    rootRealPath,
    targetFolder,
  );

  const imported: ImportedExternalEntry[] = [];
  const skipped: SkippedExternalEntry[] = [];
  const createdAbsPaths: string[] = [];

  for (const rawSource of sourcePaths) {
    if (typeof rawSource !== "string" || !rawSource.trim()) {
      continue;
    }
    const srcAbs = resolve(rawSource);

    let srcInfo;
    try {
      srcInfo = await lstat(srcAbs);
    } catch {
      skipped.push({
        source: rawSource,
        reason: "Source path does not exist or cannot be accessed",
      });
      continue;
    }

    if (srcInfo.isSymbolicLink()) {
      skipped.push({
        source: rawSource,
        reason: "Skipped symbolic link",
      });
      continue;
    }

    const base = basename(srcAbs);
    const safeName = sanitizeImportFileName(base, "");
    if (!safeName) {
      skipped.push({
        source: rawSource,
        reason: "Source has an unsafe filename",
      });
      continue;
    }

    if (srcInfo.isDirectory()) {
      if (!allowDirectories) {
        skipped.push({
          source: rawSource,
          reason: "Folders cannot be dropped here",
        });
        continue;
      }

      let srcReal: string;
      try {
        srcReal = await realpath(srcAbs);
      } catch {
        skipped.push({
          source: rawSource,
          reason: "Failed to resolve source directory",
        });
        continue;
      }

      if (isSameOrAncestorPath(srcReal, realDir)) {
        skipped.push({
          source: rawSource,
          reason:
            "Cannot copy a folder into itself or one of its subdirectories",
        });
        continue;
      }

      try {
        const created = await createDirWithDedupe(absDir, safeName);
        createdAbsPaths.push(created.absPath);
        await copyDirectoryContentsRecursive(
          srcReal,
          created.absPath,
          realDir,
          { skipped, createdAbsPaths },
          1,
        );
        const relPath = relDir ? `${relDir}/${created.name}` : created.name;
        imported.push({
          kind: "folder",
          path: relPath,
          sourceName: safeName,
        });
      } catch (err) {
        skipped.push({
          source: rawSource,
          reason:
            err instanceof Error ? err.message : "Failed to import directory",
        });
      }
      continue;
    }

    if (srcInfo.isFile()) {
      try {
        const created = await copyFileWithDedupe(srcAbs, absDir, safeName);
        createdAbsPaths.push(created.absPath);
        const relPath = relDir ? `${relDir}/${created.name}` : created.name;
        imported.push({
          kind: "file",
          path: relPath,
          sourceName: safeName,
        });
      } catch (err) {
        skipped.push({
          source: rawSource,
          reason: err instanceof Error ? err.message : "Failed to import file",
        });
      }
      continue;
    }

    skipped.push({
      source: rawSource,
      reason: "Skipped unsupported file type",
    });
  }

  return {
    imported,
    skipped,
    createdAbsPaths,
    targetRelDir: relDir,
  };
}

export async function importExternalMemoryFilesIntoRoot(
  rootRealPath: string,
  targetFolder: string,
  files: readonly ExternalMemoryFileInput[],
  limits?: {
    maxFileBytes?: number;
    maxTotalBytes?: number;
  },
): Promise<ExternalImportExecutionResult> {
  const maxFileBytes = limits?.maxFileBytes ?? MAX_EXTERNAL_MEMORY_FILE_BYTES;
  const maxTotalBytes =
    limits?.maxTotalBytes ?? MAX_EXTERNAL_MEMORY_TOTAL_BYTES;

  const { absDir, relDir } = await resolveImportTargetDir(
    rootRealPath,
    targetFolder,
  );

  const imported: ImportedExternalEntry[] = [];
  const skipped: SkippedExternalEntry[] = [];
  const createdAbsPaths: string[] = [];
  let totalBytes = 0;

  for (const item of files) {
    const label =
      typeof item?.name === "string" && item.name ? item.name : "untitled";
    const safeName = sanitizeImportFileName(item?.name ?? "", "untitled");
    if (!safeName) {
      skipped.push({
        source: label,
        reason: "Unsafe filename",
      });
      continue;
    }

    const bytes = item?.bytes;
    if (!(bytes instanceof Uint8Array)) {
      skipped.push({
        source: label,
        reason: "Invalid file payload",
      });
      continue;
    }

    if (bytes.byteLength > maxFileBytes) {
      skipped.push({
        source: label,
        reason: `File exceeds ${Math.round(maxFileBytes / (1024 * 1024))} MB memory import limit`,
      });
      continue;
    }

    if (totalBytes + bytes.byteLength > maxTotalBytes) {
      skipped.push({
        source: label,
        reason: `Batch exceeds ${Math.round(maxTotalBytes / (1024 * 1024))} MB memory import limit`,
      });
      continue;
    }

    try {
      const created = await writeBytesWithDedupe(bytes, absDir, safeName);
      totalBytes += bytes.byteLength;
      createdAbsPaths.push(created.absPath);
      const relPath = relDir ? `${relDir}/${created.name}` : created.name;
      imported.push({
        kind: "file",
        path: relPath,
        sourceName: safeName,
      });
    } catch (err) {
      skipped.push({
        source: label,
        reason: err instanceof Error ? err.message : "Failed to write file",
      });
    }
  }

  return {
    imported,
    skipped,
    createdAbsPaths,
    targetRelDir: relDir,
  };
}
