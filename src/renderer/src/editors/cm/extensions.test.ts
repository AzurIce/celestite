import { EditorState } from "@codemirror/state";
import { describe, expect, test } from "bun:test";
import { syntaxLanguage } from "../../highlighting/syntax";
import { fileEditorExtensions, plainTextLanguageForFile } from "./extensions";

describe("plainTextLanguageForFile", () => {
  test("maps Markdown notes to notist_markdown for Plain text syntax highlighting", () => {
    expect(plainTextLanguageForFile("notes/文案.md")).toBe("notist_markdown");
    expect(plainTextLanguageForFile("docs/README.MARKDOWN")).toBe(
      "notist_markdown",
    );
    expect(plainTextLanguageForFile("notes/demo.nmd")).toBe("notist_markdown");
    expect(plainTextLanguageForFile("notes/demo.notmd")).toBe(
      "notist_markdown",
    );
  });

  test("preserves non-Markdown languages and configures the syntaxLanguage facet", () => {
    expect(plainTextLanguageForFile("components/video.not")).toBe("notist");
    expect(plainTextLanguageForFile("src/app.ts")).toBe("typescript");
    expect(plainTextLanguageForFile("README")).toBeUndefined();

    const state = EditorState.create({
      extensions: fileEditorExtensions(
        plainTextLanguageForFile("notes/文案.md"),
      ),
    });
    expect(state.facet(syntaxLanguage)).toBe("notist_markdown");
  });
});
