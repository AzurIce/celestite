import type { EditorSelection } from "@codemirror/state";
import { EditorView, ViewPlugin, type ViewUpdate } from "@codemirror/view";
import { pastedImageExtension } from "../../../../shared/pastedImage";
import type { EditorContext } from "../../workbench/types";

export function imageMarkup(docPath: string, imagePath: string): string {
  const base = docPath.split("/").slice(0, -1);
  const target = imagePath.split("/");
  let common = 0;
  while (common < base.length && base[common] === target[common]) common++;
  const path = target
    .slice(common)
    .map((segment) =>
      encodeURIComponent(segment).replaceAll("(", "%28").replaceAll(")", "%29"),
    )
    .join("/");
  return `![](${"../".repeat(base.length - common)}${path})`;
}

export function createImagePasteExtension(
  workspace: EditorContext["workspace"],
  docPath: () => string,
  notice: (message: string) => void,
) {
  return ViewPlugin.fromClass(
    class {
      // Track the original paste locations while file reads and IPC are in flight.
      pending = new Set<{ selection: EditorSelection }>();

      update(update: ViewUpdate) {
        if (!update.docChanged) return;
        for (const paste of this.pending) {
          paste.selection = paste.selection.map(update.changes, 1);
        }
      }

      destroy() {
        this.pending.clear();
      }

      async insert(
        view: EditorView,
        files: File[],
        root: string,
        path: string,
      ) {
        const paste = { selection: view.state.selection };
        this.pending.add(paste);
        const folder =
          workspace.settings().pastedImagesDir ||
          path.split("/").slice(0, -1).join("/");
        const links: string[] = [];
        try {
          for (const file of files) {
            try {
              const bytes = new Uint8Array(await file.arrayBuffer());
              if (!this.pending.has(paste)) return;
              const saved = await window.celestite.savePastedImage(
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
