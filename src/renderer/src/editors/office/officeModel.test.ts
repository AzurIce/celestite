import { describe, expect, test } from "bun:test";
import { isDocPathAffectedByEvent } from "../../store/externalSync";
import type { NoteDocument } from "../../types";
import { createEditorResolver } from "../../workbench/resolver";
import type { EditorProviderDefinition } from "../../workbench/types";
import {
  BINARY_MEDIA_EXTENSIONS,
  isBinaryMediaFile,
  OFFICE_EXTENSIONS,
} from "../extensions";
import {
  clampOfficeZoom,
  clampZeroBasedIndex,
  createOfficeLoadController,
  formatOfficeError,
  formatOfficeZoomPercent,
  getOfficeFormatFromName,
  getOfficeFormatLabel,
  getOfficeFormatNoun,
  getOfficeWasmUrl,
  getOfficeZoomSelectValue,
  MAX_OFFICE_ZOOM,
  MIN_OFFICE_ZOOM,
  parseOneBasedIndexInput,
  shouldReloadForStatChange,
  stepOfficeZoom,
  stepSearchMatchIndex,
  type DisposableHandle,
} from "./officeModel";

function makeDoc(name: string, folder = ""): NoteDocument {
  return {
    id: folder ? `${folder}/${name}` : name,
    name,
    folder,
    content: "",
    savedContent: "",
    loaded: false,
    updatedAt: 0,
  };
}

describe("Office extension matching & provider contract", () => {
  const testProviders: EditorProviderDefinition[] = [
    {
      id: "office",
      label: "Office",
      role: "default",
      loadsText: false,
      extensions: OFFICE_EXTENSIONS,
      render: () => null,
    },
    {
      id: "plain-text",
      label: "Plain text",
      role: "fallback",
      canOpen: (doc) => !isBinaryMediaFile(doc.name),
      render: () => null,
    },
  ];
  const resolver = createEditorResolver(testProviders);

  test("resolves .docx, .pptx, and .xlsx case-insensitively with loadsText: false and excludes plain-text fallback", () => {
    for (const fileName of [
      "report.docx",
      "REPORT.DOCX",
      "Lecture.Pptx",
      "budget.xlsx",
      "Data.XLSX",
    ]) {
      const doc = makeDoc(fileName, "docs");
      const defaultProvider = resolver.resolveDefault(doc);
      expect(defaultProvider?.id).toBe("office");
      expect(defaultProvider?.loadsText).toBe(false);

      const available = resolver.getAvailableEditors(doc);
      expect(available.map((p) => p.id)).toEqual(["office"]);
    }
  });

  test("does not claim legacy binary Office extensions or plain text files", () => {
    for (const fileName of ["notes.md", "legacy.doc", "old.ppt", "old.xls"]) {
      const doc = makeDoc(fileName);
      expect(resolver.resolveDefault(doc)?.id).toBe("plain-text");
      expect(getOfficeFormatFromName(fileName)).toBeNull();
    }
  });

  test("marks Office extensions as binary media so plain-text fallback is excluded", () => {
    expect(BINARY_MEDIA_EXTENSIONS.has("docx")).toBe(true);
    expect(BINARY_MEDIA_EXTENSIONS.has("pptx")).toBe(true);
    expect(BINARY_MEDIA_EXTENSIONS.has("xlsx")).toBe(true);
    expect(isBinaryMediaFile("Paper.DOCX")).toBe(true);
    expect(isBinaryMediaFile("Deck.PPTX")).toBe(true);
    expect(isBinaryMediaFile("Sheet.XLSX")).toBe(true);
    expect(isBinaryMediaFile("README.md")).toBe(false);
  });

  test("derives format metadata and celestite-file WASM URLs", () => {
    expect(getOfficeFormatFromName("Thesis.DOCX")).toBe("docx");
    expect(getOfficeFormatFromName("slides.Pptx")).toBe("pptx");
    expect(getOfficeFormatFromName("grades.xlsx")).toBe("xlsx");
    expect(getOfficeFormatLabel("docx")).toBe("DOCX");
    expect(getOfficeFormatLabel("pptx")).toBe("PPTX");
    expect(getOfficeFormatLabel("xlsx")).toBe("XLSX");
    expect(getOfficeFormatNoun("docx")).toBe("Word document");
    expect(getOfficeFormatNoun("pptx")).toBe("presentation");
    expect(getOfficeFormatNoun("xlsx")).toBe("spreadsheet");
    expect(getOfficeWasmUrl("docx")).toBe(
      "celestite-file://ooxml/docx_parser_bg.wasm",
    );
    expect(getOfficeWasmUrl("pptx")).toBe(
      "celestite-file://ooxml/pptx_parser_bg.wasm",
    );
    expect(getOfficeWasmUrl("xlsx")).toBe(
      "celestite-file://ooxml/xlsx_parser_bg.wasm",
    );
  });
});

describe("Office zoom, navigation & search helpers", () => {
  test("clamps and steps zoom safely within bounds", () => {
    expect(clampOfficeZoom(0.05)).toBe(MIN_OFFICE_ZOOM);
    expect(clampOfficeZoom(10)).toBe(MAX_OFFICE_ZOOM);
    expect(clampOfficeZoom(Number.NaN)).toBe(1);
    expect(stepOfficeZoom(1, "in")).toBe(1.2);
    expect(stepOfficeZoom(1.2, "out")).toBe(1);
    expect(stepOfficeZoom(MAX_OFFICE_ZOOM, "in")).toBe(MAX_OFFICE_ZOOM);
    expect(stepOfficeZoom(MIN_OFFICE_ZOOM, "out")).toBe(MIN_OFFICE_ZOOM);
    expect(formatOfficeZoomPercent(1.254)).toBe("125%");
  });

  test("maps zoom mode and scale to toolbar select value", () => {
    expect(getOfficeZoomSelectValue("fit-width", 1.13)).toBe("fit-width");
    expect(getOfficeZoomSelectValue("fit-page", 0.88)).toBe("fit-page");
    expect(getOfficeZoomSelectValue("custom", 1.5)).toBe("1.5");
    expect(getOfficeZoomSelectValue("custom", 1.37)).toBe("custom");
  });

  test("clamps indices and parses 1-based page/slide jump inputs", () => {
    expect(clampZeroBasedIndex(-2, 5)).toBe(0);
    expect(clampZeroBasedIndex(9, 5)).toBe(4);
    expect(clampZeroBasedIndex(2, 0)).toBe(0);
    expect(parseOneBasedIndexInput("1", 10)).toBe(0);
    expect(parseOneBasedIndexInput(" 12 ", 10)).toBe(9);
    expect(parseOneBasedIndexInput("0", 10)).toBe(0);
    expect(parseOneBasedIndexInput("abc", 10)).toBeNull();
    expect(parseOneBasedIndexInput("", 10)).toBeNull();
    expect(parseOneBasedIndexInput("2", 0)).toBeNull();
  });

  test("wraps search match stepping in both directions", () => {
    expect(stepSearchMatchIndex(0, 4, 1)).toBe(1);
    expect(stepSearchMatchIndex(3, 4, 1)).toBe(0);
    expect(stepSearchMatchIndex(0, 4, -1)).toBe(3);
    expect(stepSearchMatchIndex(2, 0, 1)).toBe(0);
  });
});

describe("Office error formatting", () => {
  test("produces clear user-facing copy for known OoxmlError codes", () => {
    const encrypted = Object.assign(new Error("File is encrypted"), {
      code: "encrypted",
    });
    expect(formatOfficeError(encrypted, "docx").title).toBe(
      "Encrypted Word document",
    );

    const legacy = Object.assign(new Error("OLE2"), {
      code: "legacy-binary-format",
    });
    expect(formatOfficeError(legacy, "pptx").title).toBe(
      "Legacy binary presentation",
    );

    const corrupt = Object.assign(new Error("Not a zip"), {
      code: "not-ooxml",
    });
    expect(formatOfficeError(corrupt, "xlsx").title).toBe("Invalid XLSX file");

    const generic = new Error("Unexpected EOF");
    expect(formatOfficeError(generic, "docx")).toEqual({
      title: "Unable to preview Word document",
      detail: "Unexpected EOF",
    });
  });
});

describe("External reload invalidation & load lifecycle cleanup", () => {
  test("detects external stat changes and workspace event targeting", () => {
    const baseline = { size: 4096, mtimeMs: 1_700_000_000_000 };
    expect(shouldReloadForStatChange(null, baseline)).toBe(false);
    expect(shouldReloadForStatChange(baseline, { ...baseline })).toBe(false);
    expect(
      shouldReloadForStatChange(baseline, {
        size: 4096,
        mtimeMs: baseline.mtimeMs + 1000,
      }),
    ).toBe(true);
    expect(
      shouldReloadForStatChange(baseline, {
        size: 5120,
        mtimeMs: baseline.mtimeMs,
      }),
    ).toBe(true);

    expect(
      isDocPathAffectedByEvent("courses/slides.pptx", {
        changes: [{ kind: "file", path: "courses/slides.pptx" }],
        hasUnknownChanges: false,
      }),
    ).toBe(true);
    expect(
      isDocPathAffectedByEvent("courses/slides.pptx", {
        changes: [{ kind: "file", path: "courses/other.docx" }],
        hasUnknownChanges: false,
      }),
    ).toBe(false);
  });

  test("aborts superseded loads and disposes stale/active handles cleanly", () => {
    const controller = createOfficeLoadController();
    const destroyed: string[] = [];
    const makeHandle = (
      id: string,
      throwOnDestroy = false,
    ): DisposableHandle => ({
      destroy() {
        destroyed.push(id);
        if (throwOnDestroy) {
          throw new Error("teardown failure");
        }
      },
    });

    const first = controller.begin();
    expect(first.isCurrent()).toBe(true);
    expect(first.signal.aborted).toBe(false);

    // Rapid switch starts second load -> first must abort immediately
    const second = controller.begin();
    expect(first.signal.aborted).toBe(true);
    expect(first.isCurrent()).toBe(false);
    expect(second.isCurrent()).toBe(true);

    // Late commit from first load destroys stale handle immediately
    const staleHandle = makeHandle("stale");
    expect(first.commit(staleHandle)).toBe(false);
    expect(destroyed).toEqual(["stale"]);
    expect(controller.getActive()).toBeNull();

    // Commit second load
    const activeHandle = makeHandle("active", true);
    expect(second.commit(activeHandle)).toBe(true);
    expect(controller.getActive()).toBe(activeHandle);

    // Subsequent reload replaces & disposes previous handle (even if destroy throws)
    const third = controller.begin();
    const reloadedHandle = makeHandle("reloaded");
    expect(third.commit(reloadedHandle)).toBe(true);
    expect(destroyed).toEqual(["stale", "active"]);
    expect(controller.getActive()).toBe(reloadedHandle);

    // Unmount cancel destroys active handle
    controller.cancel();
    expect(destroyed).toEqual(["stale", "active", "reloaded"]);
    expect(controller.getActive()).toBeNull();
  });
});
