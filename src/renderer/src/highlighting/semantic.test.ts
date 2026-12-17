import { EditorState, Text } from "@codemirror/state";
import { describe, expect, test } from "bun:test";
import { decodeSemanticTokens } from "../lsp/semanticTokens";
import { semanticDecorations, semanticMode } from "./semantic";
import { highlightMark } from "./theme";
import { tokenKind } from "./tokens";

describe("shared theme", () => {
  test("resolves capture names from most to least specific", () => {
    expect(tokenKind("function.method.call")).toBe("function");
    expect(tokenKind("variable.parameter")).toBe("parameter");
    expect(tokenKind("variable.builtin")).toBe("keyword");
    expect(tokenKind("string.special.path")).toBe("path");
    expect(tokenKind("string.special")).toBe("string");
    expect(tokenKind("variable.unknown")).toBe("variable");
    expect(tokenKind("constructor")).toBe("type");
    expect(tokenKind("toString")).toBeUndefined();
    expect(tokenKind("bad name")).toBeUndefined();
    expect(tokenKind("")).toBeUndefined();
  });

  test("uses the same mark for syntax captures and LSP symbols, with only recognized modifiers", () => {
    expect(highlightMark(tokenKind("string.special.path")!)).toBe(
      highlightMark(tokenKind("path")!),
    );
    expect(highlightMark("type", ["declaration"]).spec.class).toBe(
      "cm-hl-type cm-hl-declaration",
    );
    expect(
      highlightMark("function", ["definition", "deprecated", "abc xyz"]).spec
        .class,
    ).toBe("cm-hl-function cm-hl-declaration cm-hl-deprecated");
    expect(highlightMark("path", ["defaultLibrary"]).spec.class).toBe(
      "cm-hl-path",
    );
  });
});

describe("semantic layer", () => {
  test("defaults to combined and honors explicit setting", () => {
    expect(EditorState.create().facet(semanticMode)).toBe("combined");
    for (const mode of ["off", "combined", "full"] as const) {
      expect(
        EditorState.create({ extensions: semanticMode.of(mode) }).facet(
          semanticMode,
        ),
      ).toBe(mode);
    }
  });

  test("converts UTF-16 relative tokens into marks, clipping to the same line", () => {
    const doc = Text.of(["🍊 Card", 'p"./图.png"', "next"]);
    const tokens = decodeSemanticTokens(
      [
        0, 3, 4, 0, 1, 1, 0, 100, 1, 0, 1, 0, 4, 2, 0, 0, 35, 2, 0, 0, 8, 0, 3,
        0, 0,
      ],
      {
        tokenTypes: ["type", "path", "custom"],
        tokenModifiers: ["declaration"],
      },
    );
    const marks = semanticDecorations(doc, tokens);
    const got: [string, string][] = [];
    marks.between(0, doc.length, (from, to, mark) => {
      got.push([doc.sliceString(from, to), mark.spec.class]);
    });
    expect(got).toEqual([
      ["Card", "cm-hl-type cm-hl-declaration"],
      ['p"./图.png"', "cm-hl-path"],
    ]);
    expect(semanticDecorations(doc, []).size).toBe(0);
  });
});
