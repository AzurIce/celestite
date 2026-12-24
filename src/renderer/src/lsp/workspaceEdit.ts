import type { LspWorkspaceEdit } from "@shared/lsp";
import { getDocPath, type WorkspaceState } from "../store/workspace";
import { getTransport } from "../transport";
import { fileUriToRelPath } from "./client";
import { applyLspTextEdits, extractEditsByUri } from "./textEdits";

export { applyLspTextEdits, extractEditsByUri };

export interface ApplyWorkspaceEditResult {
  filesChanged: number;
  editsApplied: number;
  skippedOutsideVault: number;
}

/**
 * Applies an LSP `WorkspaceEdit` safely within the active Vault (Zed-style):
 * - Open/loaded documents are updated in-memory via `workspace.updateContent`
 *   so every open CodeMirror pane syncs immediately while preserving dirty state.
 * - Unopened files are read from disk, patched, and written directly back to disk.
 * - URIs outside `rootPath` are rejected strictly for Vault isolation.
 */
export async function applyWorkspaceEdit(
  edit: LspWorkspaceEdit,
  rootPath: string | null,
  workspace: WorkspaceState,
): Promise<ApplyWorkspaceEditResult> {
  const result: ApplyWorkspaceEditResult = {
    filesChanged: 0,
    editsApplied: 0,
    skippedOutsideVault: 0,
  };
  if (!rootPath) return result;

  const byUri = extractEditsByUri(edit);
  if (byUri.size === 0) return result;

  let wroteToDisk = false;

  for (const [uri, edits] of byUri.entries()) {
    const relPath = fileUriToRelPath(rootPath, uri);
    if (!relPath) {
      result.skippedOutsideVault += 1;
      continue;
    }

    const loadedDoc = workspace.documents.find(
      (d) => d.loaded && getDocPath(d) === relPath,
    );

    if (loadedDoc) {
      const nextContent = applyLspTextEdits(loadedDoc.content, edits);
      if (nextContent !== loadedDoc.content) {
        workspace.updateContent(loadedDoc.id, nextContent);
        result.filesChanged += 1;
        result.editsApplied += edits.length;
      }
      continue;
    }

    try {
      const transport = getTransport();
      const diskText = await transport.readFile(relPath);
      const nextContent = applyLspTextEdits(diskText, edits);
      if (nextContent !== diskText) {
        await transport.writeFile(relPath, nextContent);
        wroteToDisk = true;
        result.filesChanged += 1;
        result.editsApplied += edits.length;
      }
    } catch (err) {
      console.error(
        "Failed to apply WorkspaceEdit to disk file:",
        relPath,
        err,
      );
    }
  }

  if (wroteToDisk) {
    void workspace.refreshGitStatus();
  }

  return result;
}
