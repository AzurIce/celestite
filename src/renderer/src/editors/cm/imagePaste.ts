import { EditorSelection, type Extension } from "@codemirror/state";
import { EditorView, ViewPlugin, type ViewUpdate } from "@codemirror/view";
import { getFileExtension } from "../../../../shared/languages";
import { pastedImageExtension } from "../../../../shared/pastedImage";
import { getTransport } from "../../transport";
import {
  formatExternalImportNotice,
  hasExternalFiles,
  importSnapshottedExternalFiles,
  snapshotDroppedFiles,
  type SnapshottedDroppedFile,
} from "../../workbench/externalDrop";
import type { EditorContext } from "../../workbench/types";
import { IMAGE_EXTENSIONS } from "../extensions";

const IMAGE_EXTENSION_SET = new Set<string>(IMAGE_EXTENSIONS);

export function relativeMarkdownHref(
  docPath: string,
  targetPath: string,
): string {
  const base = docPath.split("/").slice(0, -1);
  const target = targetPath.split("/");
  let common = 0;
  while (common < base.length && base[common] === target[common]) common++;
  const path = target
    .slice(common)
    .map((segment) =>
      encodeURIComponent(segment).replaceAll("(", "%28").replaceAll(")", "%29"),
    )
    .join("/");
  return `${"../".repeat(base.length - common)}${path}`;
}

export function imageMarkup(docPath: string, imagePath: string): string {
  return `![](${relativeMarkdownHref(docPath, imagePath)})`;
}

export function isImageAssetPath(filePath: string): boolean {
  return IMAGE_EXTENSION_SET.has(getFileExtension(filePath));
}

export function escapeMarkdownLinkLabel(label: string): string {
  return label.replace(/([\\[\]])/g, "\\$1");
}

export function droppedFileMarkup(docPath: string, targetPath: string): string {
  if (isImageAssetPath(targetPath)) {
    return imageMarkup(docPath, targetPath);
  }
  const baseName = targetPath.split("/").pop() || targetPath;
  return `[${escapeMarkdownLinkLabel(baseName)}](${relativeMarkdownHref(docPath, targetPath)})`;
}

export function formatDroppedFilesMarkup(
  docPath: string,
  targetPaths: readonly string[],
): string {
  return targetPaths
    .map((targetPath) => droppedFileMarkup(docPath, targetPath))
    .join("\n");
}

export function resolveAttachmentTargetFolder(
  pastedImagesDir: string,
  docPath: string,
): string {
  return pastedImagesDir || docPath.split("/").slice(0, -1).join("/");
}

export function createImagePasteExtension(
  workspace: EditorContext["workspace"],
  docPath: () => string,
  notice: (message: string) => void,
): Extension {
  return ViewPlugin.fromClass(
    class {
      // Track pending paste/drop locations while file reads and IPC are in flight.
      pending = new Set<{ selection: EditorSelection }>();
      private readonly dom: HTMLElement;
      private readonly onDragOver: (event: DragEvent) => void;
      private readonly onDragLeave: (event: DragEvent) => void;
      private readonly onDrop: (event: DragEvent) => void;
      private readonly onWindowBlur: () => void;

      constructor(view: EditorView) {
        this.dom = view.dom;

        const clearDropHighlight = () => {
          this.dom.classList.remove("cm-external-drop-active");
        };

        this.onDragOver = (event: DragEvent) => {
          if (!hasExternalFiles(event.dataTransfer)) return;
          if (view.state.readOnly || !view.state.facet(EditorView.editable)) {
            return;
          }
          if (!workspace.rootPath() || !docPath()) return;
          event.preventDefault();
          event.stopPropagation();
          if (event.dataTransfer) {
            event.dataTransfer.dropEffect = "copy";
          }
          this.dom.classList.add("cm-external-drop-active");
        };

        this.onDragLeave = (event: DragEvent) => {
          if (!this.dom.classList.contains("cm-external-drop-active")) return;
          const related = event.relatedTarget as Node | null;
          if (related && this.dom.contains(related)) return;
          const rect = this.dom.getBoundingClientRect();
          const insideBounds =
            (event.clientX !== 0 || event.clientY !== 0) &&
            event.clientX > rect.left &&
            event.clientX < rect.right &&
            event.clientY > rect.top &&
            event.clientY < rect.bottom;
          if (insideBounds) return;
          clearDropHighlight();
        };

        this.onDrop = (event: DragEvent) => {
          clearDropHighlight();
          if (!hasExternalFiles(event.dataTransfer)) return;
          if (view.state.readOnly || !view.state.facet(EditorView.editable)) {
            return;
          }
          const root = workspace.rootPath();
          const path = docPath();
          if (!root || !path) return;

          event.preventDefault();
          event.stopPropagation();

          const transport = getTransport();
          const snapshotted = snapshotDroppedFiles(
            event.dataTransfer,
            (file) =>
              transport.capabilities.nativeFilePaths
                ? transport.getPathForFile(file)
                : "",
          );
          if (!snapshotted.length) return;

          const dropPos = view.posAtCoords({
            x: event.clientX,
            y: event.clientY,
          });
          const targetSelection =
            dropPos !== null
              ? EditorSelection.single(dropPos)
              : view.state.selection;

          void this.insertDropped(
            view,
            snapshotted,
            root,
            path,
            targetSelection,
            dropPos !== null,
          );
        };

        this.onWindowBlur = clearDropHighlight;

        this.dom.addEventListener("dragover", this.onDragOver, true);
        this.dom.addEventListener("dragleave", this.onDragLeave, true);
        this.dom.addEventListener("drop", this.onDrop, true);
        window.addEventListener("blur", this.onWindowBlur);
      }

      update(update: ViewUpdate) {
        if (!update.docChanged) return;
        for (const op of this.pending) {
          op.selection = op.selection.map(update.changes, 1);
        }
      }

      destroy() {
        this.pending.clear();
        this.dom.classList.remove("cm-external-drop-active");
        this.dom.removeEventListener("dragover", this.onDragOver, true);
        this.dom.removeEventListener("dragleave", this.onDragLeave, true);
        this.dom.removeEventListener("drop", this.onDrop, true);
        window.removeEventListener("blur", this.onWindowBlur);
      }

      async insert(
        view: EditorView,
        files: File[],
        root: string,
        path: string,
      ) {
        const paste = { selection: view.state.selection };
        this.pending.add(paste);
        const folder = resolveAttachmentTargetFolder(
          workspace.settings().pastedImagesDir,
          path,
        );
        const links: string[] = [];
        try {
          for (const file of files) {
            try {
              const bytes = new Uint8Array(await file.arrayBuffer());
              if (!this.pending.has(paste)) return;
              const saved = await getTransport().savePastedImage(
                root,
                folder,
                file.type,
                bytes,
              );
              links.push(imageMarkup(path, saved));
            } catch (error) {
              console.error("Image paste failed", error);
              notice(
                "Could not save pasted image. Check the folder in Settings → Files.",
              );
            }
          }
          if (
            !links.length ||
            !this.pending.has(paste) ||
            root !== workspace.rootPath() ||
            path !== docPath() ||
            view.state.readOnly
          )
            return;
          const insert = links.join("\n");
          const sameSelection = paste.selection.eq(view.state.selection);
          const changes = sameSelection
            ? view.state.replaceSelection(insert)
            : {
                changes: paste.selection.ranges.map(({ from, to }) => ({
                  from,
                  to,
                  insert,
                })),
              };
          view.dispatch({
            ...changes,
            userEvent: "input.paste",
            scrollIntoView: sameSelection,
          });
        } finally {
          this.pending.delete(paste);
        }
      }

      async insertDropped(
        view: EditorView,
        snapshotted: SnapshottedDroppedFile[],
        root: string,
        path: string,
        initialSelection: EditorSelection,
        usedDropCoords: boolean,
      ) {
        const pendingDrop = { selection: initialSelection };
        this.pending.add(pendingDrop);
        const folder = resolveAttachmentTargetFolder(
          workspace.settings().pastedImagesDir,
          path,
        );
        try {
          const result = await importSnapshottedExternalFiles(
            root,
            folder,
            snapshotted,
            getTransport(),
            { allowDirectories: false },
          );
          if (
            !this.pending.has(pendingDrop) ||
            root !== workspace.rootPath() ||
            path !== docPath() ||
            view.state.readOnly
          ) {
            return;
          }

          const skipMessage = formatExternalImportNotice(result);
          if (skipMessage) {
            notice(skipMessage);
          }

          const importedPaths = result.imported
            .filter((entry) => entry.kind === "file")
            .map((entry) => entry.path);
          if (!importedPaths.length) return;

          const insert = formatDroppedFilesMarkup(path, importedPaths);
          if (usedDropCoords) {
            const { from, to } = pendingDrop.selection.main;
            view.dispatch({
              changes: { from, to, insert },
              selection: { anchor: from + insert.length },
              userEvent: "input.drop",
              scrollIntoView: true,
            });
            view.focus();
          } else {
            const sameSelection = pendingDrop.selection.eq(
              view.state.selection,
            );
            const changes = sameSelection
              ? view.state.replaceSelection(insert)
              : {
                  changes: pendingDrop.selection.ranges.map(({ from, to }) => ({
                    from,
                    to,
                    insert,
                  })),
                };
            view.dispatch({
              ...changes,
              userEvent: "input.drop",
              scrollIntoView: sameSelection,
            });
          }
        } catch (error) {
          console.error("File drop failed", error);
          notice(
            "Could not import dropped file. Check the folder in Settings → Files.",
          );
        } finally {
          this.pending.delete(pendingDrop);
        }
      }
    },
    {
      eventHandlers: {
        paste(event, view) {
          if (
            !event.clipboardData ||
            view.state.readOnly ||
            !view.state.facet(EditorView.editable)
          )
            return false;
          const files = Array.from(event.clipboardData.files).filter((file) =>
            pastedImageExtension(file.type),
          );
          const root = workspace.rootPath();
          const path = docPath();
          if (!files.length || !root || !path) return false;
          event.preventDefault();
          void this.insert(view, files, root, path);
          return true;
        },
      },
    },
  );
}
