import { describe, expect, test } from "bun:test";
import {
  getFileExtension,
  languageIds,
  languages,
  languageForFile,
  languageForInjection,
  noteExtensions,
} from "./languages";
import { findMatchingLspServer, getLspLanguageId } from "./lsp";

describe("language registry", () => {
  test("separates file extensions from injection names", () => {
    expect(languageForFile("demo.MD")).toBe("markdown");
    expect(languageForFile("lib.not")).toBe("notist");
    expect(languageForFile("demo.nmd")).toBe("notist_markdown");
    expect(languageForFile("demo.notmd")).toBe("notist_markdown");
    expect(languageForFile("dir.with.dots/noext")).toBeUndefined();
    expect(languageForFile(".md")).toBeUndefined();
    expect(languageForFile("other.mod")).toBeUndefined();
    expect(languageForFile("other.work")).toBeUndefined();
    expect(getFileExtension("C:\\notes\\draft.PY")).toBe("py");
    expect(getFileExtension("dir.md\\.gitignore")).toBe("");
    expect(getFileExtension("file.")).toBe("");
  });
  test("specific filenames and path conventions win over simple suffixes", () => {
    for (const [path, id] of [
      ["src/Dockerfile", "dockerfile"],
      ["deploy/Containerfile.ci", "dockerfile"],
      ["Project.mk", "make"],
      ["makefile", "make"],
      ["Makefile.am", "make"],
      ["build/CMakeLists.txt", "cmake"],
      ["requirements.txt", "requirements"],
      ["Cargo.lock", "toml"],
      ["pkg/go.mod", "gomod"],
      ["go.work", "gowork"],
      [".git/COMMIT_EDITMSG", "gitcommit"],
      [".git/MERGE_MSG", "gitcommit"],
      ["theme.module.scss", "scss"],
      ["bun.lock", "json"],
      [".gitignore", "gitignore"],
      ["env/.env.development.local", "bash"],
      [".editorconfig", "editorconfig"],
      ["a/.git/config", "git_config"],
      ["C:\\notes\\.ssh\\config", "ssh_config"],
      ["queries/highlights.scm", "query"],
      ["app.scm", "scheme"],
      ["view.component.html", "angular"],
      ["main.html", "html"],
      ["config.jsonc", "json"],
      ["App.vue", "vue"],
      ["src/App.SVELTE", "svelte"],
      ["note.svg", "xml"],
      ["Gemfile", "ruby"],
      ["agent.ps1", "powershell"],
      ["data.SQL", "sql"],
      ["code.cs", "c_sharp"],
    ] as const)
      expect(languageForFile(path)).toBe(id);
  });
  test("first-line hints work on scripts without a known extension", () => {
    for (const [firstLine, id] of [
      ["#!/usr/bin/env -S python3.13 -u", "python"],
      ["#!/usr/bin/env MODE=prod node", "javascript"],
      ["#!/usr/bin/env /bin/bash -e", "bash"],
      ["#!/bin/sh", "bash"],
      ["#!/usr/bin/python3", "python"],
      ["#!/usr/bin/env deno run", "typescript"],
      ["#!/usr/bin/env ruby", "ruby"],
    ] as const)
      expect(languageForFile("bin/script", firstLine + "\n# hello")).toBe(id);
    expect(languageForFile("script.rb", "#!/bin/bash")).toBe("ruby");
    expect(languageForFile("main.m", "@implementation Demo")).toBe("objc");
    expect(languageForFile("main.m", "function out = main(x)")).toBe("matlab");
    expect(
      languageForFile("file", "plain text\n#!/usr/bin/env node"),
    ).toBeUndefined();
    expect(
      languageForFile("file", "#!/usr/bin/env unsupported"),
    ).toBeUndefined();
  });
  test("registry entries do not silently override other file extensions or ids", () => {
    for (const id of languageIds) {
      for (const ext of languages[id].extensions) {
        expect(languageForFile("sample." + ext)).toBe(id);
      }
      expect(languageForInjection(id)).toBe(
        id === "markdown" ? "notist_markdown" : id,
      );
    }
  });
  test("aliases work with code fence options and mixed case", () => {
    for (const [id, names] of [
      ["notist", ["not", "notist", "Not linenums"]],
      [
        "notist_markdown",
        ["md", "markdown", "nmd", "notmd", "notist-markdown"],
      ],
      ["javascript", ["js", "JAVASCRIPT", "mjs", " JS title=demo ", "js{1,3}"]],
      ["html", ["html", "HTM"]],
      ["cpp", ["cpp", "c++", "CXX"]],
      ["c_sharp", ["C#", "CSharp", "CS", "c-sharp"]],
      ["sql", ["sql", "MySQL", "PostgreSQL", "sqlite"]],
      ["typescript", ["application/typescript", "ts"]],
      ["dockerfile", ["docker", "dockerfile"]],
      ["bash", ["shell", "bash", "sh", "env", "dotenv"]],
      ["gomod", ["gomod", "go.mod", "go-mod"]],
      ["gowork", ["gowork", "go.work", "go-work"]],
      ["gitcommit", ["gitcommit", "git-commit"]],
      ["scss", ["scss", "text/scss", "text/x-scss"]],
    ] as const) {
      for (const alias of names) expect(languageForInjection(alias)).toBe(id);
    }
    for (const info of [
      "",
      "unknown",
      "mermaid",
      "__proto__",
      "constructor",
      "../html",
    ]) {
      expect(languageForInjection(info)).toBeUndefined();
    }
  });
  test("language server matching uses the same extensions and LSP-specific ids", () => {
    for (const extension of [...noteExtensions, "not"]) {
      const file = "note." + extension;
      const server = findMatchingLspServer(file)!;
      expect(server.id).toBe("notist");
      expect(getLspLanguageId(file, server)).toBe("notist");
    }
    for (const [name, id] of [
      ["view.jsx", "javascriptreact"],
      ["view.tsx", "typescriptreact"],
      ["app.cts", "typescript"],
      ["main.CJS", "javascript"],
      ["module.pyi", "python"],
    ]) {
      expect(getLspLanguageId(name, findMatchingLspServer(name)!)).toBe(id);
    }
    expect(findMatchingLspServer("app.rb")).toBeNull();
    expect(findMatchingLspServer("app.cs")).toBeNull();
    expect(
      getLspLanguageId("app.cs", { id: "omnisharp", languageId: "csharp" }),
    ).toBe("csharp");
    expect(getLspLanguageId("app.c", findMatchingLspServer("app.c")!)).toBe(
      "c",
    );
    expect(
      getLspLanguageId("a.other", { id: "custom", languageId: "custom-id" }),
    ).toBe("custom-id");
  });
});
