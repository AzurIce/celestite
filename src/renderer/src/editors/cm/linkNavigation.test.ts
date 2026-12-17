import { describe, expect, test } from "bun:test";
import type { WorkspaceState } from "../../store/workspace";
import {
  findAnchorLine,
  isLinkModifierClick,
  localLinkPathCandidates,
  normalizeMarkdownLinkTarget,
  openEditorLink,
  parseEditorLink,
} from "./linkNavigation";
import { findWikiLinksInLine } from "./markdownLinkNavigation";

function mouseEvent(
  overrides: Partial<
    Pick<MouseEvent, "button" | "ctrlKey" | "metaKey" | "altKey" | "shiftKey">
  > = {},
): MouseEvent {
  return {
    button: 0,
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    shiftKey: false,
    ...overrides,
  } as MouseEvent;
}

describe("editor link modifiers", () => {
  test("accepts Ctrl/Cmd + left click without Alt or Shift", () => {
    expect(isLinkModifierClick(mouseEvent({ ctrlKey: true }))).toBe(true);
    expect(isLinkModifierClick(mouseEvent({ metaKey: true }))).toBe(true);
  });

  test("rejects plain clicks, other buttons, and extra modifiers", () => {
    expect(isLinkModifierClick(mouseEvent())).toBe(false);
    expect(isLinkModifierClick(mouseEvent({ ctrlKey: true, button: 1 }))).toBe(
      false,
    );
    expect(
      isLinkModifierClick(mouseEvent({ ctrlKey: true, altKey: true })),
    ).toBe(false);
    expect(
      isLinkModifierClick(mouseEvent({ ctrlKey: true, shiftKey: true })),
    ).toBe(false);
  });
});

describe("parseEditorLink", () => {
  test("normalizes external URLs and protocol-relative URLs", () => {
    expect(
      parseEditorLink("https://example.com/a?b=1#c", "notes/current.md"),
    ).toEqual({
      kind: "external",
      href: "https://example.com/a?b=1#c",
    });
    expect(parseEditorLink("//example.com/path", "notes/current.md")).toEqual({
      kind: "external",
      href: "https://example.com/path",
    });
    expect(
      parseEditorLink("mailto:hi@example.com", "notes/current.md"),
    ).toEqual({
      kind: "external",
      href: "mailto:hi@example.com",
    });
  });

  test("rejects unsafe or unsupported schemes", () => {
    expect(
      parseEditorLink("javascript:alert(1)", "notes/current.md"),
    ).toBeNull();
    expect(
      parseEditorLink("file:///etc/passwd", "notes/current.md"),
    ).toBeNull();
    expect(
      parseEditorLink("vbscript:msgbox(1)", "notes/current.md"),
    ).toBeNull();
  });

  test("resolves relative, root-relative, parent, and percent-encoded paths", () => {
    expect(
      parseEditorLink("./other.md#Section", "notes/current.md"),
    ).toMatchObject({
      kind: "local",
      path: "notes/other.md",
      anchor: "Section",
      extensionFallback: false,
    });
    expect(parseEditorLink("../other.md", "notes/current.md")).toMatchObject({
      path: "other.md",
    });
    expect(parseEditorLink("/other.md", "notes/current.md")).toMatchObject({
      path: "other.md",
    });
    expect(
      parseEditorLink("./hello%20world.md", "notes/current.md"),
    ).toMatchObject({ path: "notes/hello world.md" });
  });

  test("keeps same-file anchors and enables bare-name vault lookup", () => {
    expect(parseEditorLink("#hello-world", "notes/current.md")).toMatchObject({
      kind: "local",
      path: "notes/current.md",
      anchor: "hello-world",
    });
    expect(parseEditorLink("Other", "notes/current.md")).toMatchObject({
      path: "notes/Other",
      extensionFallback: true,
      basenameSearch: true,
    });
  });

  test("rejects paths that escape the workspace root", () => {
    expect(parseEditorLink("../../other.md", "notes/current.md")).toBeNull();
    expect(parseEditorLink("../..", "current.md")).toBeNull();
  });

  test("normalizes CommonMark destinations and builds extension fallbacks", () => {
    expect(normalizeMarkdownLinkTarget("<hello world.md>")).toBe(
      "hello world.md",
    );
    expect(normalizeMarkdownLinkTarget("foo\\(bar\\).md")).toBe("foo(bar).md");

    const link = parseEditorLink("Other", "notes/current.md");
    expect(link).not.toBeNull();
    expect(localLinkPathCandidates(link!)).toEqual([
      "notes/Other",
      "notes/Other.md",
      "notes/Other.markdown",
      "notes/Other.nmd",
      "notes/Other.notmd",
      "notes/Other.not",
    ]);
  });
});

describe("findAnchorLine", () => {
  test("finds Markdown heading slugs and literal heading text", async () => {
    const content = ["Intro", "", "## Hello World", "", "### 中文 标题"].join(
      "\n",
    );
    expect(await findAnchorLine(content, "hello-world")).toBe(2);
    expect(await findAnchorLine(content, "Hello World")).toBe(2);
    expect(await findAnchorLine(content, "中文-标题")).toBe(4);
  });

  test("finds direct Data IDs across multiline annotations and stacked attributes", async () => {
    const content = [
      "## Target",
      '@!{ id: "target" }',
      '@meta.Section { id: "target" }',
      '@(id: "target")',
      "```nmd",
      '@{ id: "target" }',
      "```",
      '@Data { nested: Data { id: "target" } }',
      "Paragraph",
      "@Data {",
      '  title: "a closing } in a string",',
      '  id: "target",',
      "}",
      "@Wide",
      '@Tag("note")',
      "",
      "## Actual target",
    ].join("\r\n");
    expect(await findAnchorLine(content, "target")).toBe(16);
    expect(await findAnchorLine('lead\n@{ id: "中文" }\n# 标题', "中文")).toBe(
      2,
    );
    expect(
      await findAnchorLine('lead\n@{ id: "section" } #para[body]', "section"),
    ).toBe(1);
    expect(
      await findAnchorLine('lead\n@Data { "id": r#"a-b"# }\n# Target', "a-b"),
    ).toBe(2);
  });

  test("document metadata, typed fields, inline code and removed syntax do not claim IDs", async () => {
    const content = [
      '@!{ id: "section" }',
      '@Agent { id: "section" }',
      '@(id: "section")',
      'literal `@{ id: "section" }`',
      "## Section",
    ].join("\n");
    expect(await findAnchorLine(content, "section")).toBe(4);
  });
});

describe("openEditorLink local navigation", () => {
  test("opens an extensionless wikilink via its .md fallback", async () => {
    const opened: Array<{ path: string; line: number; character: number }> = [];
    const workspace = {
      rootPath: () => "/vault",
      documents: [],
      ensureDocumentByPath: async (path: string) =>
        path === "notes/Other.md"
          ? {
              id: "doc-other",
              name: "Other.md",
              folder: "notes",
              loaded: true,
              savedContent: "# Other",
              content: "# Other",
            }
          : undefined,
    } as unknown as WorkspaceState;

    const ok = await openEditorLink({
      target: "Other",
      docPath: "notes/current.md",
      workspace,
      openLocation: (path, line, character) => {
        opened.push({ path, line, character });
      },
    });

    expect(ok).toBe(true);
    expect(opened).toEqual([{ path: "notes/Other.md", line: 0, character: 0 }]);
  });

  test("uses unsaved current content for same-file anchors", async () => {
    const opened: Array<{ path: string; line: number; character: number }> = [];
    const current = {
      id: "doc-current",
      name: "current.md",
      folder: "notes",
      loaded: true,
      savedContent: "# Saved",
      content: "# Unsaved",
    };
    const workspace = {
      rootPath: () => "/vault",
      documents: [current],
      ensureDocumentByPath: async () => current,
    } as unknown as WorkspaceState;

    await openEditorLink({
      target: "#unsaved-heading",
      docPath: "notes/current.md",
      workspace,
      currentContent: "Intro\n\n# Unsaved Heading",
      openLocation: (path, line, character) => {
        opened.push({ path, line, character });
      },
    });

    expect(opened).toEqual([
      { path: "notes/current.md", line: 2, character: 0 },
    ]);
  });

  test("prefers LSP definition when ready and skips fallback lookup", async () => {
    const opened: Array<{ path: string; line: number; character: number }> = [];
    let lspCalled = false;
    const workspace = {
      rootPath: () => "/vault",
      documents: [],
      ensureDocumentByPath: async () => undefined,
    } as unknown as WorkspaceState;

    const ok = await openEditorLink({
      target: "毕设Draft#三个关键问题",
      docPath: "index.md",
      workspace,
      tryLspDefinition: async () => {
        lspCalled = true;
        opened.push({
          path: "history/2026-06 开题/Rua/毕设Draft.md",
          line: 2,
          character: 0,
        });
        return true;
      },
      openLocation: (path, line, character) => {
        opened.push({ path, line, character });
      },
    });

    expect(ok).toBe(true);
    expect(lspCalled).toBe(true);
    expect(opened).toEqual([
      {
        path: "history/2026-06 开题/Rua/毕设Draft.md",
        line: 2,
        character: 0,
      },
    ]);
  });

  test("falls back cleanly to shortest-unique-suffix lookup and scrolls to Chinese #anchor", async () => {
    const opened: Array<{ path: string; line: number; character: number }> = [];
    const targetDoc = {
      id: "doc-draft",
      name: "毕设Draft.md",
      folder: "history/2026-06 开题/Rua",
      loaded: true,
      savedContent: "# 毕设Draft\n\n## 三个关键问题\n\n内容\n",
      content: "# 毕设Draft\n\n## 三个关键问题\n\n内容\n",
    };
    const workspace = {
      rootPath: () => "/vault",
      documents: [targetDoc],
      ensureDocumentByPath: async () => undefined,
    } as unknown as WorkspaceState;

    const okBare = await openEditorLink({
      target: "毕设Draft#三个关键问题",
      docPath: "index.md",
      workspace,
      tryLspDefinition: async () => false,
      openLocation: (path, line, character) => {
        opened.push({ path, line, character });
      },
    });
    const okSuffix = await openEditorLink({
      target: "Rua/毕设Draft#三个关键问题",
      docPath: "index.md",
      workspace,
      tryLspDefinition: async () => false,
      openLocation: (path, line, character) => {
        opened.push({ path, line, character });
      },
    });

    expect(okBare).toBe(true);
    expect(okSuffix).toBe(true);
    expect(opened).toEqual([
      {
        path: "history/2026-06 开题/Rua/毕设Draft.md",
        line: 2,
        character: 0,
      },
      {
        path: "history/2026-06 开题/Rua/毕设Draft.md",
        line: 2,
        character: 0,
      },
    ]);
  });
});

describe("findWikiLinksInLine", () => {
  test("extracts WikiLink spans and targets with anchors and display aliases", () => {
    expect(
      findWikiLinksInLine(
        "参考 [[毕设Draft#三个关键问题]] 与 [[Rua/毕设Draft#三个关键问题|开题草稿]]。",
      ),
    ).toEqual([
      { from: 3, to: 21, target: "毕设Draft#三个关键问题" },
      { from: 24, to: 51, target: "Rua/毕设Draft#三个关键问题" },
    ]);
  });
});
