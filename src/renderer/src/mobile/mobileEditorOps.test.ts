import { afterEach, describe, expect, test } from "bun:test";
import {
  createHttpTransport,
  HttpStatusError,
  RemoteFileConflictError,
} from "../transport/httpTransport";
import {
  applyQuickSymbolAction,
  applyTextEditToTextarea,
  buildNewFolderPath,
  buildNewNotePath,
  buildRenamedPath,
  computeMinimalTextPatch,
  isPathAffectedByDelete,
  performMobileFileSave,
  performMobileForceOverwrite,
  remapPathAfterRename,
  resolveMobileCreateTargetDir,
  validateEntryName,
  type MobileSaveTransport,
} from "./mobileEditorOps";
import {
  classifyMobileDocumentKind,
  isMobileEditableDocumentKind,
  readRecentReads,
  recordRecentRead,
  removeRecentReadsByPrefix,
  renameRecentReadsByPrefix,
} from "./mode";

const origLocalStorage = (globalThis as { localStorage?: Storage })
  .localStorage;

function installMemoryStorage(): void {
  const map = new Map<string, string>();
  (globalThis as { localStorage?: Storage }).localStorage = {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (key: string) => map.get(key) ?? null,
    key: (index: number) => Array.from(map.keys())[index] ?? null,
    removeItem: (key: string) => {
      map.delete(key);
    },
    setItem: (key: string, value: string) => {
      map.set(key, String(value));
    },
  };
}

afterEach(() => {
  if (origLocalStorage === undefined) {
    delete (globalThis as { localStorage?: Storage }).localStorage;
  } else {
    (globalThis as { localStorage?: Storage }).localStorage = origLocalStorage;
  }
});

describe("MobileTextEditor quick symbol, selection wrap, and indent/outdent operations", () => {
  test("inserts # , - , `, $, [[, ]] at collapsed caret cleanly", () => {
    expect(
      applyQuickSymbolAction(
        { text: "Title", selectionStart: 0, selectionEnd: 0 },
        "heading",
      ),
    ).toEqual({
      text: "# Title",
      selectionStart: 2,
      selectionEnd: 2,
      changed: true,
    });

    expect(
      applyQuickSymbolAction(
        { text: "item", selectionStart: 0, selectionEnd: 0 },
        "list",
      ),
    ).toEqual({
      text: "- item",
      selectionStart: 2,
      selectionEnd: 2,
      changed: true,
    });

    expect(
      applyQuickSymbolAction(
        { text: "a b", selectionStart: 2, selectionEnd: 2 },
        "code",
      ),
    ).toEqual({
      text: "a `b",
      selectionStart: 3,
      selectionEnd: 3,
      changed: true,
    });

    expect(
      applyQuickSymbolAction(
        { text: "x", selectionStart: 1, selectionEnd: 1 },
        "math",
      ),
    ).toEqual({
      text: "x$",
      selectionStart: 2,
      selectionEnd: 2,
      changed: true,
    });

    expect(
      applyQuickSymbolAction(
        { text: "see ", selectionStart: 4, selectionEnd: 4 },
        "wikilink-open",
      ),
    ).toEqual({
      text: "see [[",
      selectionStart: 6,
      selectionEnd: 6,
      changed: true,
    });

    expect(
      applyQuickSymbolAction(
        { text: "see [[Note", selectionStart: 10, selectionEnd: 10 },
        "wikilink-close",
      ),
    ).toEqual({
      text: "see [[Note]]",
      selectionStart: 12,
      selectionEnd: 12,
      changed: true,
    });
  });

  test("wraps active text selection for backtick, math $, and wikilink [[", () => {
    expect(
      applyQuickSymbolAction(
        { text: "call foo()", selectionStart: 5, selectionEnd: 10 },
        "code",
      ),
    ).toEqual({
      text: "call `foo()`",
      selectionStart: 6,
      selectionEnd: 11,
      changed: true,
    });

    expect(
      applyQuickSymbolAction(
        { text: "energy E=mc^2", selectionStart: 7, selectionEnd: 13 },
        "math",
      ),
    ).toEqual({
      text: "energy $E=mc^2$",
      selectionStart: 8,
      selectionEnd: 14,
      changed: true,
    });

    expect(
      applyQuickSymbolAction(
        { text: "open DesignDoc now", selectionStart: 5, selectionEnd: 14 },
        "wikilink-open",
      ),
    ).toEqual({
      text: "open [[DesignDoc]] now",
      selectionStart: 7,
      selectionEnd: 16,
      changed: true,
    });
  });

  test("indents and outdents single-line and multi-line selections accurately", () => {
    // Single line collapsed caret
    const indentedSingle = applyQuickSymbolAction(
      { text: "alpha\nbeta", selectionStart: 8, selectionEnd: 8 },
      "indent",
    );
    expect(indentedSingle).toEqual({
      text: "alpha\n  beta",
      selectionStart: 10,
      selectionEnd: 10,
      changed: true,
    });

    // Outdent single line back
    expect(applyQuickSymbolAction(indentedSingle, "outdent")).toEqual({
      text: "alpha\nbeta",
      selectionStart: 8,
      selectionEnd: 8,
      changed: true,
    });

    // Multi-line selection indent (including trailing newline boundary)
    const multiIndented = applyQuickSymbolAction(
      { text: "- one\n- two\n- three", selectionStart: 0, selectionEnd: 12 },
      "indent",
    );
    expect(multiIndented).toEqual({
      text: "  - one\n  - two\n- three",
      selectionStart: 0,
      selectionEnd: 16,
      changed: true,
    });

    // Multi-line outdent removes 2 spaces, single space, or leading tab
    const mixedOutdent = applyQuickSymbolAction(
      { text: "  a\n b\n\tc\nd", selectionStart: 0, selectionEnd: 9 },
      "outdent",
    );
    expect(mixedOutdent).toEqual({
      text: "a\nb\nc\nd",
      selectionStart: 0,
      selectionEnd: 5,
      changed: true,
    });

    // No-op outdent when lines have no leading whitespace
    expect(
      applyQuickSymbolAction(
        { text: "plain\ntext", selectionStart: 0, selectionEnd: 10 },
        "outdent",
      ),
    ).toEqual({
      text: "plain\ntext",
      selectionStart: 0,
      selectionEnd: 10,
      changed: false,
    });
  });

  test("computeMinimalTextPatch and applyTextEditToTextarea update textarea via Undo-friendly insertText or fallback", () => {
    expect(computeMinimalTextPatch("hello world", "hello `world`")).toEqual({
      from: 6,
      to: 11,
      insert: "`world`",
    });

    let focused = false;
    let inputDispatched = 0;
    const fakeTextarea = {
      value: "alpha",
      selectionStart: 5,
      selectionEnd: 5,
      focus() {
        focused = true;
      },
      setSelectionRange(start: number, end: number) {
        this.selectionStart = start;
        this.selectionEnd = end;
      },
      setRangeText(replacement: string, start: number, end: number) {
        this.value =
          this.value.slice(0, start) + replacement + this.value.slice(end);
      },
      dispatchEvent() {
        inputDispatched += 1;
        return true;
      },
    };

    const res = applyQuickSymbolAction(
      { text: "alpha", selectionStart: 0, selectionEnd: 5 },
      "wikilink-open",
    );
    applyTextEditToTextarea(
      fakeTextarea as unknown as HTMLTextAreaElement,
      res,
    );
    expect(focused).toBe(true);
    expect(fakeTextarea.value).toBe("[[alpha]]");
    expect(fakeTextarea.selectionStart).toBe(2);
    expect(fakeTextarea.selectionEnd).toBe(7);
    expect(inputDispatched).toBe(1);
  });
});

describe("MobileTextEditor optimistic-lock save and 409 conflict handling", () => {
  test("passes expectedMtimeMs/expectedSha256 on save and updates baseline on success", async () => {
    const calls: Array<{
      path: string;
      content: string;
      opts?: { expectedMtimeMs?: number; expectedSha256?: string };
    }> = [];
    const meta = new Map<string, { mtimeMs?: number; sha256?: string }>();
    meta.set("notes/a.md", { mtimeMs: 1000, sha256: "sha-v1" });

    const transport: MobileSaveTransport = {
      writeFile: async (relPath, content, opts) => {
        calls.push({ path: relPath, content, opts });
        meta.set(relPath, { mtimeMs: 2000, sha256: "sha-v2" });
      },
      getCachedFileMeta: (relPath) => meta.get(relPath),
      acceptConflictBaseline: () => {},
    };

    const result = await performMobileFileSave(
      transport,
      "notes/a.md",
      "# Updated",
      { mtimeMs: 1000, sha256: "sha-v1" },
    );
    expect(result).toEqual({
      status: "saved",
      baseline: { mtimeMs: 2000, sha256: "sha-v2" },
    });
    expect(calls[0]?.opts).toEqual({
      expectedMtimeMs: 1000,
      expectedSha256: "sha-v1",
    });
  });

  test("surfaces 409 conflict without silently overwriting and supports force overwrite with remote baseline", async () => {
    let acceptedPath: string | null = null;
    const writeCalls: Array<{
      content: string;
      opts?: { expectedMtimeMs?: number; expectedSha256?: string };
    }> = [];

    const transport: MobileSaveTransport = {
      writeFile: async (_relPath, content, opts) => {
        writeCalls.push({ content, opts });
        if (opts?.expectedSha256 === "sha-v1") {
          throw new RemoteFileConflictError({
            code: "conflict",
            error: "File changed on server",
            currentMtimeMs: 3000,
            currentSha256: "sha-remote",
            currentContent: "# Remote version",
          });
        }
      },
      acceptConflictBaseline: (relPath) => {
        acceptedPath = relPath;
      },
      getCachedFileMeta: () => ({ mtimeMs: 4000, sha256: "sha-forced" }),
    };

    const first = await performMobileFileSave(
      transport,
      "notes/a.md",
      "# My local edit",
      { mtimeMs: 1000, sha256: "sha-v1" },
    );
    expect(first.status).toBe("conflict");
    if (first.status !== "conflict") throw new Error("Expected conflict");
    expect(first.conflict.currentContent).toBe("# Remote version");
    expect(first.conflict.currentSha256).toBe("sha-remote");

    const forced = await performMobileForceOverwrite(
      transport,
      "notes/a.md",
      "# My local edit",
      first.conflict,
    );
    expect(acceptedPath).toBe("notes/a.md");
    expect(writeCalls[1]?.opts).toEqual({
      expectedMtimeMs: 3000,
      expectedSha256: "sha-remote",
    });
    expect(forced).toEqual({
      status: "saved",
      baseline: { mtimeMs: 4000, sha256: "sha-forced" },
    });
  });

  test("returns auth-required on 401 and integrates with HttpTransport optimistic lock & readOnly gate", async () => {
    const authTransport: MobileSaveTransport = {
      writeFile: async () => {
        throw new HttpStatusError(401, "Unauthorized");
      },
    };
    expect(
      await performMobileFileSave(authTransport, "a.md", "hi", {}),
    ).toEqual({ status: "auth-required" });

    // Read-only HttpTransport refuses write/create/rename/delete and exposes write=false
    const roTransport = createHttpTransport({
      baseUrl: "http://127.0.0.1:4711",
      initialCapabilities: { readOnly: true, write: false },
      fetchImpl: (async () =>
        new Response("{}", { status: 200 })) as typeof fetch,
    });
    expect(roTransport.capabilities.write).toBe(false);
    await expect(roTransport.createFile("new.md")).rejects.toThrow("read-only");
    await expect(roTransport.renameEntry("a.md", "b.md")).rejects.toThrow(
      "read-only",
    );
    await expect(roTransport.deleteEntry("a.md")).rejects.toThrow("read-only");
    roTransport.dispose?.();
  });
});

describe("Mobile drawer CRUD path validation, editable kind gate, and recent reads sync", () => {
  test("allows direct text editing only for text/note/code/csv documents", () => {
    expect(
      isMobileEditableDocumentKind(classifyMobileDocumentKind("notes/a.md")),
    ).toBe(true);
    expect(
      isMobileEditableDocumentKind(classifyMobileDocumentKind("lib/comp.not")),
    ).toBe(true);
    expect(
      isMobileEditableDocumentKind(classifyMobileDocumentKind("src/main.ts")),
    ).toBe(true);
    expect(
      isMobileEditableDocumentKind(classifyMobileDocumentKind("data/t.csv")),
    ).toBe(true);

    expect(
      isMobileEditableDocumentKind(classifyMobileDocumentKind("doc.pdf")),
    ).toBe(false);
    expect(
      isMobileEditableDocumentKind(classifyMobileDocumentKind("pic.png")),
    ).toBe(false);
    expect(
      isMobileEditableDocumentKind(classifyMobileDocumentKind("clip.mp4")),
    ).toBe(false);
    expect(
      isMobileEditableDocumentKind(classifyMobileDocumentKind("deck.pptx")),
    ).toBe(false);
    expect(
      isMobileEditableDocumentKind(classifyMobileDocumentKind("mail.eml")),
    ).toBe(false);
    expect(isMobileEditableDocumentKind(null)).toBe(false);
  });

  test("validates names and constructs create/rename paths within scope or target folder", () => {
    expect(validateEntryName("")).toEqual({ ok: false, error: "名称不能为空" });
    expect(validateEntryName("..").ok).toBe(false);
    expect(validateEntryName("a/b.md").ok).toBe(false);
    expect(validateEntryName("a\\b.md").ok).toBe(false);

    expect(resolveMobileCreateTargetDir("scopes/default", null)).toBe(
      "scopes/default",
    );
    expect(
      resolveMobileCreateTargetDir("scopes/default", "scopes/default/notes"),
    ).toBe("scopes/default/notes");

    expect(buildNewNotePath("scopes/default", "今日记录")).toEqual({
      ok: true,
      relPath: "scopes/default/今日记录.md",
    });
    expect(buildNewNotePath("", "widget.not")).toEqual({
      ok: true,
      relPath: "widget.not",
    });
    expect(buildNewFolderPath("scopes/default", "archive")).toEqual({
      ok: true,
      relPath: "scopes/default/archive",
    });

    expect(buildRenamedPath("scopes/default/old.md", "new.md")).toEqual({
      ok: true,
      relPath: "scopes/default/new.md",
      unchanged: false,
    });
    expect(buildRenamedPath("scopes/default/old.md", "old.md")).toEqual({
      ok: true,
      relPath: "scopes/default/old.md",
      unchanged: true,
    });
    expect(buildRenamedPath("scopes/default/old.md", "../escape.md").ok).toBe(
      false,
    );
  });

  test("tracks delete impact, rename path remapping, and recent reads cleanup", () => {
    expect(isPathAffectedByDelete("docs/a.md", "docs/a.md")).toBe(true);
    expect(isPathAffectedByDelete("docs/sub/a.md", "docs")).toBe(true);
    expect(isPathAffectedByDelete("docs2/a.md", "docs")).toBe(false);

    expect(remapPathAfterRename("docs/a.md", "docs/a.md", "docs/b.md")).toBe(
      "docs/b.md",
    );
    expect(remapPathAfterRename("docs/sub/a.md", "docs", "archive/docs")).toBe(
      "archive/docs/sub/a.md",
    );
    expect(remapPathAfterRename("docs2/a.md", "docs", "archive")).toBe(
      "docs2/a.md",
    );

    installMemoryStorage();
    recordRecentRead("v1", "docs/a.md", 100);
    recordRecentRead("v1", "docs/sub/b.md", 200);
    recordRecentRead("v1", "other.md", 300);

    renameRecentReadsByPrefix("v1", "docs", "notes");
    expect(readRecentReads("v1").map((r) => r.path)).toEqual([
      "other.md",
      "notes/sub/b.md",
      "notes/a.md",
    ]);

    removeRecentReadsByPrefix("v1", "notes");
    expect(readRecentReads("v1").map((r) => r.path)).toEqual(["other.md"]);
  });
});
