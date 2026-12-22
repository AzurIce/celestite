import { describe, expect, test } from "bun:test";
import {
  classifyTreeDrag,
  formatExternalImportNotice,
  hasExternalFiles,
  importSnapshottedExternalFiles,
  resolveTreeDropTargetFolder,
  snapshotDroppedFiles,
  type ExternalImportApi,
} from "./externalDrop";

describe("externalDrop helpers", () => {
  test("detects external file drags without matching internal text or custom MIME drags", () => {
    expect(hasExternalFiles(null)).toBe(false);
    expect(hasExternalFiles({ types: ["text/plain"] })).toBe(false);
    expect(
      hasExternalFiles({
        types: ["application/x-celestite-tab", "text/plain"],
      }),
    ).toBe(false);
    expect(hasExternalFiles({ types: ["Files"] })).toBe(true);
    expect(
      hasExternalFiles({
        types: [],
        files: [new File(["hi"], "a.txt", { type: "text/plain" })],
      }),
    ).toBe(true);
  });

  test("separates internal tree drags from external file drags", () => {
    const fileTransfer = { types: ["Files"] };
    const textTransfer = { types: ["text/plain"] };

    expect(classifyTreeDrag(1, textTransfer)).toBe("internal");
    expect(classifyTreeDrag(2, fileTransfer)).toBe("internal");
    expect(classifyTreeDrag(0, fileTransfer)).toBe("external");
    expect(classifyTreeDrag(0, textTransfer)).toBe("none");
    expect(classifyTreeDrag(0, null)).toBe("none");
  });

  test("resolves FileTree drop target folder for folder rows, file rows, and empty root/scope area", () => {
    expect(
      resolveTreeDropTargetFolder({ kind: "folder", path: "notes/img" }, ""),
    ).toBe("notes/img");
    expect(
      resolveTreeDropTargetFolder({ kind: "file", folder: "notes" }, ""),
    ).toBe("notes");
    expect(resolveTreeDropTargetFolder({ kind: "file", folder: "" }, "")).toBe(
      "",
    );
    expect(resolveTreeDropTargetFolder({ kind: "root" }, "")).toBe("");
    expect(resolveTreeDropTargetFolder({ kind: "root" }, "projects/app")).toBe(
      "projects/app",
    );
  });

  test("routes local disk paths to importExternalPaths and memory files to importExternalFiles", async () => {
    const diskFile = new File(["disk"], "photo.png", { type: "image/png" });
    const memoryFile = new File(["hello world"], "clip.txt", {
      type: "text/plain",
    });
    const oversizedFile = new File([new Uint8Array(32)], "huge.bin", {
      type: "application/octet-stream",
    });

    const snapshotted = snapshotDroppedFiles(
      { files: [diskFile, memoryFile, oversizedFile] },
      (file) => {
        if (file === diskFile) return "/tmp/photo.png";
        if (file === memoryFile) return "";
        throw new Error("not backed by disk");
      },
    );

    const pathCalls: Array<{
      root: string;
      folder: string;
      paths: string[];
      allowDirectories?: boolean;
    }> = [];
    const memoryCalls: Array<{
      root: string;
      folder: string;
      files: Array<{ name: string; bytes: number[] }>;
    }> = [];

    const api: ExternalImportApi = {
      importExternalPaths: async (root, folder, paths, options) => {
        pathCalls.push({
          root,
          folder,
          paths,
          allowDirectories: options?.allowDirectories,
        });
        return {
          imported: [
            {
              kind: "file",
              path: `${folder}/photo.png`,
              sourceName: "photo.png",
            },
          ],
          skipped: [],
        };
      },
      importExternalFiles: async (root, folder, files) => {
        memoryCalls.push({
          root,
          folder,
          files: files.map((f) => ({
            name: f.name,
            bytes: Array.from(f.bytes),
          })),
        });
        return {
          imported: [
            {
              kind: "file",
              path: `${folder}/clip.txt`,
              sourceName: "clip.txt",
            },
          ],
          skipped: [],
        };
      },
    };

    const result = await importSnapshottedExternalFiles(
      "/vault",
      "assets",
      snapshotted,
      api,
      { allowDirectories: false, maxFileBytes: 16, maxTotalBytes: 64 },
    );

    expect(pathCalls).toEqual([
      {
        root: "/vault",
        folder: "assets",
        paths: ["/tmp/photo.png"],
        allowDirectories: false,
      },
    ]);
    expect(memoryCalls).toEqual([
      {
        root: "/vault",
        folder: "assets",
        files: [
          {
            name: "clip.txt",
            bytes: Array.from(new TextEncoder().encode("hello world")),
          },
        ],
      },
    ]);
    expect(result.imported).toEqual([
      { kind: "file", path: "assets/photo.png", sourceName: "photo.png" },
      { kind: "file", path: "assets/clip.txt", sourceName: "clip.txt" },
    ]);
    expect(result.skipped).toHaveLength(1);
    expect(result.skipped[0]?.source).toBe("huge.bin");

    expect(formatExternalImportNotice(result)).toContain(
      "Imported 2 items, skipped 1",
    );
    expect(
      formatExternalImportNotice({ imported: [], skipped: [] }),
    ).toBeNull();
  });
});
