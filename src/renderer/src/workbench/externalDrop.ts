import {
  MAX_EXTERNAL_MEMORY_FILE_BYTES,
  MAX_EXTERNAL_MEMORY_TOTAL_BYTES,
  type CelestiteApi,
  type ExternalMemoryFileInput,
  type ImportExternalOptions,
  type ImportExternalResult,
  type SkippedExternalEntry,
} from "../../../shared/ipc";

export interface DataTransferLike {
  types?: ArrayLike<string> | Iterable<string> | null;
  files?: ArrayLike<File> | null;
}

export type TreeDropTarget =
  | { kind: "folder"; path: string }
  | { kind: "file"; folder: string }
  | { kind: "root" };

export type TreeDragMode = "internal" | "external" | "none";

export interface SnapshottedDroppedFile {
  file: File;
  localPath: string;
}

export interface ExternalImportApi {
  importExternalPaths: CelestiteApi["importExternalPaths"];
  importExternalFiles: CelestiteApi["importExternalFiles"];
}

export function hasExternalFiles(
  dataTransfer: DataTransferLike | null | undefined,
): boolean {
  if (!dataTransfer) return false;
  if (dataTransfer.files && dataTransfer.files.length > 0) {
    return true;
  }
  if (!dataTransfer.types) return false;
  return Array.from(dataTransfer.types).includes("Files");
}

export function classifyTreeDrag(
  internalDragCount: number,
  dataTransfer: DataTransferLike | null | undefined,
): TreeDragMode {
  if (internalDragCount > 0) return "internal";
  if (hasExternalFiles(dataTransfer)) return "external";
  return "none";
}

export function resolveTreeDropTargetFolder(
  target: TreeDropTarget,
  activeScopePath: string,
): string {
  switch (target.kind) {
    case "folder":
      return target.path;
    case "file":
      return target.folder;
    case "root":
      return activeScopePath;
  }
}

/**
 * Synchronously captures File references and Electron local disk paths inside
 * the `drop` event turn before Chromium clears `DataTransfer`.
 */
export function snapshotDroppedFiles(
  dataTransfer: DataTransferLike | null | undefined,
  getPathForFile: (file: File) => string,
): SnapshottedDroppedFile[] {
  if (!dataTransfer?.files || dataTransfer.files.length === 0) return [];
  const files = Array.from(dataTransfer.files);
  return files.map((file) => {
    let localPath = "";
    try {
      localPath = getPathForFile(file).trim();
    } catch {
      localPath = "";
    }
    return { file, localPath };
  });
}

export async function importSnapshottedExternalFiles(
  rootPath: string,
  targetFolder: string,
  items: readonly SnapshottedDroppedFile[],
  api: ExternalImportApi,
  options?: ImportExternalOptions & {
    maxFileBytes?: number;
    maxTotalBytes?: number;
  },
): Promise<ImportExternalResult> {
  const maxFileBytes = options?.maxFileBytes ?? MAX_EXTERNAL_MEMORY_FILE_BYTES;
  const maxTotalBytes =
    options?.maxTotalBytes ?? MAX_EXTERNAL_MEMORY_TOTAL_BYTES;

  const localPaths: string[] = [];
  const seenLocalPaths = new Set<string>();
  const memoryFiles: ExternalMemoryFileInput[] = [];
  const skipped: SkippedExternalEntry[] = [];
  let totalMemoryBytes = 0;

  for (const { file, localPath } of items) {
    if (localPath) {
      if (!seenLocalPaths.has(localPath)) {
        seenLocalPaths.add(localPath);
        localPaths.push(localPath);
      }
      continue;
    }

    const label = file.name || "untitled";
    if (file.size > maxFileBytes) {
      skipped.push({
        source: label,
        reason: `File exceeds ${Math.round(maxFileBytes / (1024 * 1024))} MB memory import limit`,
      });
      continue;
    }
    if (totalMemoryBytes + file.size > maxTotalBytes) {
      skipped.push({
        source: label,
        reason: `Batch exceeds ${Math.round(maxTotalBytes / (1024 * 1024))} MB memory import limit`,
      });
      continue;
    }

    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      if (bytes.byteLength > maxFileBytes) {
        skipped.push({
          source: label,
          reason: `File exceeds ${Math.round(maxFileBytes / (1024 * 1024))} MB memory import limit`,
        });
        continue;
      }
      if (totalMemoryBytes + bytes.byteLength > maxTotalBytes) {
        skipped.push({
          source: label,
          reason: `Batch exceeds ${Math.round(maxTotalBytes / (1024 * 1024))} MB memory import limit`,
        });
        continue;
      }
      totalMemoryBytes += bytes.byteLength;
      memoryFiles.push({ name: label, bytes });
    } catch {
      skipped.push({
        source: label,
        reason: "Could not read dropped file contents",
      });
    }
  }

  const imported: ImportExternalResult["imported"] = [];

  if (localPaths.length > 0) {
    const res = await api.importExternalPaths(
      rootPath,
      targetFolder,
      localPaths,
      options?.allowDirectories === undefined
        ? undefined
        : { allowDirectories: options.allowDirectories },
    );
    imported.push(...res.imported);
    skipped.push(...res.skipped);
  }

  if (memoryFiles.length > 0) {
    const res = await api.importExternalFiles(
      rootPath,
      targetFolder,
      memoryFiles,
    );
    imported.push(...res.imported);
    skipped.push(...res.skipped);
  }

  return { imported, skipped };
}

export function formatExternalImportNotice(
  result: ImportExternalResult,
): string | null {
  if (result.skipped.length === 0) return null;
  const firstReason = result.skipped[0]?.reason ?? "Import skipped";
  if (result.imported.length === 0) {
    return result.skipped.length === 1
      ? firstReason
      : `Skipped ${result.skipped.length} items (${firstReason})`;
  }
  return `Imported ${result.imported.length} item${result.imported.length === 1 ? "" : "s"}, skipped ${result.skipped.length} (${firstReason})`;
}
