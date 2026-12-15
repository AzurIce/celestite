import { pickedCompletion } from "@codemirror/autocomplete";
import { EditorState, Text, type TransactionSpec } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { describe, expect, test } from "bun:test";
import type { LspCompletionItem, LspServerStatus } from "@shared/lsp";
import type { LspClient } from "../../lsp/client";
import {
  detectCompletionLinkContext,
  gotoLspDefinitionAtOffset,
  resolveCompletionRequestContext,
  toCmCompletion,
} from "./lspExtension";

const NOTIST_TRIGGERS = ["#", "@", ".", "/", '"', "(", "["] as const;

function applyCompletionOnDoc(
  initialDoc: string,
  fetchDoc: string,
  fetchPos: number,
  resultFrom: number,
  item: LspCompletionItem,
  applyFrom: number,
  applyTo: number,
): { doc: string; cursor: number; picked: boolean } {
  const fetchText = Text.of(fetchDoc.split("\n"));
  const comp = toCmCompletion(item, {
    doc: fetchText,
    pos: fetchPos,
    from: resultFrom,
  });

  let state = EditorState.create({
    doc: initialDoc,
    selection: { anchor: applyTo },
  });
  let picked = false;
  const mockView = {
    get state() {
      return state;
    },
    dispatch(spec: TransactionSpec) {
      const tr = state.update(spec);
      picked = tr.annotation(pickedCompletion) === comp;
      state = tr.state;
    },
  } as unknown as EditorView;

  expect(typeof comp.apply).toBe("function");
  if (typeof comp.apply === "function") {
    comp.apply(mockView, comp, applyFrom, applyTo);
  }

  return {
    doc: state.doc.toString(),
    cursor: state.selection.main.head,
    picked,
  };
}

describe("detectCompletionLinkContext", () => {
  test("detects WikiLink target and anchor contexts with Unicode and spaces", () => {
    const empty = detectCompletionLinkContext("See [[");
    expect(empty).toMatchObject({
      kind: "wikilink-target",
      tokenStartInLine: 6,
      query: "",
    });
    expect(empty!.validFor.test("毕设Draft")).toBe(true);
    expect(empty!.validFor.test("T 2026-07-07 开题")).toBe(true);
    expect(empty!.validFor.test("Rua/毕设Draft")).toBe(true);
    expect(empty!.validFor.test("毕设Draft#")).toBe(false);
    expect(empty!.validFor.test("毕设Draft]")).toBe(false);
    expect(empty!.validFor.test("毕设Draft|")).toBe(false);

    const zhTarget = detectCompletionLinkContext("See [[毕设");
    expect(zhTarget).toMatchObject({
      kind: "wikilink-target",
      tokenStartInLine: 6,
      query: "毕设",
    });

    const anchor = detectCompletionLinkContext("See [[毕设Draft#三个");
    expect(anchor).toMatchObject({
      kind: "wikilink-anchor",
      tokenStartInLine: 14,
      query: "三个",
    });
    expect(anchor!.validFor.test("三个关键问题")).toBe(true);
    expect(anchor!.validFor.test("section 1.2")).toBe(true);
    expect(anchor!.validFor.test("三个]")).toBe(false);
    expect(anchor!.validFor.test("三个|")).toBe(false);
  });

  test("ignores closed WikiLinks and alias sections after |", () => {
    expect(detectCompletionLinkContext("See [[毕设Draft|别名")).toBeNull();
    expect(detectCompletionLinkContext("See [[毕设Draft]] more")).toBeNull();
    expect(detectCompletionLinkContext("See [[毕设Draft]")).toBeNull();
  });

  test("detects Markdown link destinations and anchors with spaces and Unicode", () => {
    const open = detectCompletionLinkContext("[开题](");
    expect(open).toMatchObject({
      kind: "md-link-target",
      tokenStartInLine: 5,
      query: "",
    });
    expect(open!.validFor.test("./T 2026-07-07 开题.md")).toBe(true);
    expect(open!.validFor.test("foo)")).toBe(false);
    expect(open!.validFor.test("doc.md#")).toBe(false);

    const typed = detectCompletionLinkContext("[开题](T 2026");
    expect(typed).toMatchObject({
      kind: "md-link-target",
      tokenStartInLine: 5,
      query: "T 2026",
    });

    const mdAnchor = detectCompletionLinkContext("[开题](./毕设Draft.md#三个");
    expect(mdAnchor).toMatchObject({
      kind: "md-link-anchor",
      tokenStartInLine: 18,
      query: "三个",
    });
    expect(mdAnchor!.validFor.test("三个关键问题")).toBe(true);
    expect(mdAnchor!.validFor.test("三个)")).toBe(false);

    expect(detectCompletionLinkContext("[开题](./doc.md) text")).toBeNull();
  });

  test("detects Notist path literals and import strings while ignoring unrelated quotes", () => {
    const pathLit = detectCompletionLinkContext('#let img = p"./图');
    expect(pathLit).toMatchObject({
      kind: "path-literal",
      tokenStartInLine: 13,
      query: "./图",
    });
    expect(pathLit!.validFor.test("./图表 01.png")).toBe(true);
    expect(pathLit!.validFor.test('./图表.png"')).toBe(false);

    const hashImport = detectCompletionLinkContext('#import "notist/');
    expect(hashImport).toMatchObject({
      kind: "import-string",
      tokenStartInLine: 9,
      query: "notist/",
    });
    expect(hashImport!.validFor.test("notist/exp/agents")).toBe(true);

    const bareImport = detectCompletionLinkContext('import "./模块 1');
    expect(bareImport).toMatchObject({
      kind: "import-string",
      tokenStartInLine: 8,
      query: "./模块 1",
    });

    expect(detectCompletionLinkContext('map"./foo')).toBeNull();
    expect(detectCompletionLinkContext('reimport "foo')).toBeNull();
    expect(detectCompletionLinkContext('p"done.png" + "normal')).toBeNull();
    // Unclosed prose quote should not block a later WikiLink on the same line
    expect(detectCompletionLinkContext('He said "see [[毕设')).toMatchObject({
      kind: "wikilink-target",
      query: "毕设",
    });
  });
});

describe("resolveCompletionRequestContext", () => {
  test("triggers automatically inside link, path, and import contexts including Unicode and spaces", () => {
    const cases = [
      { text: "[[", pos: 2, trigger: "[", from: 2 },
      { text: "[[毕设", pos: 4, trigger: undefined, from: 2 },
      { text: "[[毕设Draft#三个", pos: 12, trigger: undefined, from: 10 },
      { text: "[开题](", pos: 5, trigger: "(", from: 5 },
      { text: "[开题](T 2026", pos: 11, trigger: undefined, from: 5 },
      { text: 'p"./图', pos: 5, trigger: undefined, from: 2 },
      { text: '#import "notist/', pos: 16, trigger: "/", from: 9 },
    ];

    for (const c of cases) {
      const doc = Text.of([c.text]);
      const res = resolveCompletionRequestContext(
        doc,
        c.pos,
        NOTIST_TRIGGERS,
        false,
      );
      expect(res.shouldTrigger).toBe(true);
      expect(res.triggerCharacter).toBe(c.trigger);
      expect(res.fallbackFrom).toBe(c.from);
      expect(res.validFor).toBeDefined();
    }
  });

  test("suppresses automatic completion on plain [ and plain ( in prose", () => {
    for (const line of [
      "Hello [",
      "Hello (",
      "Hello (中文",
      "See [[毕设Draft|别名",
      "#heading(",
    ]) {
      const doc = Text.of([line]);
      const res = resolveCompletionRequestContext(
        doc,
        line.length,
        NOTIST_TRIGGERS,
        false,
      );
      expect(res.shouldTrigger).toBe(false);
    }
  });

  test("preserves normal code triggers (#, ., @) and explicit Ctrl+Space", () => {
    const hashRes = resolveCompletionRequestContext(
      Text.of(["#"]),
      1,
      NOTIST_TRIGGERS,
      false,
    );
    expect(hashRes.shouldTrigger).toBe(true);
    expect(hashRes.triggerCharacter).toBe("#");

    const explicitRes = resolveCompletionRequestContext(
      Text.of(["Hello ("]),
      7,
      NOTIST_TRIGGERS,
      true,
    );
    expect(explicitRes.shouldTrigger).toBe(true);
  });
});

describe("toCmCompletion textEdit application", () => {
  test("replaces cleanly inside [[...]] without duplicating or swallowing closing ]]", () => {
    // Popup opened at `[[]]`, user typed `毕设` -> `[[毕设]]`, then accepted `毕设Draft`
    const item: LspCompletionItem = {
      label: "毕设Draft",
      kind: 17,
      textEdit: {
        range: {
          start: { line: 0, character: 2 },
          end: { line: 0, character: 2 },
        },
        newText: "毕设Draft",
      },
    };
    const res = applyCompletionOnDoc("[[]]", "[[]]", 2, 2, item, 2, 2);
    expect(res).toEqual({ doc: "[[毕设Draft]]", cursor: 9, picked: true });

    const afterTyping = applyCompletionOnDoc(
      "[[毕设]]",
      "[[]]",
      2,
      2,
      item,
      2,
      4,
    );
    expect(afterTyping).toEqual({
      doc: "[[毕设Draft]]",
      cursor: 9,
      picked: true,
    });
  });

  test("preserves closing ]] even when backspacing mid-token with non-empty textEdit tail", () => {
    // Popup fetched at `[[毕设Dr|aft]]` (pos 6, edit range 2..9), user backspaced `r` -> `[[毕设D|aft]]`
    const item: LspCompletionItem = {
      label: "毕设Draft",
      kind: 17,
      textEdit: {
        range: {
          start: { line: 0, character: 2 },
          end: { line: 0, character: 9 },
        },
        newText: "毕设Draft",
      },
    };
    const res = applyCompletionOnDoc(
      "[[毕设Daft]]",
      "[[毕设Draft]]",
      6,
      2,
      item,
      2,
      5,
    );
    expect(res).toEqual({ doc: "[[毕设Draft]]", cursor: 9, picked: true });
  });

  test("replaces cleanly for WikiLink anchors and Markdown links with spaces while preserving closing delimiters", () => {
    const anchorItem: LspCompletionItem = {
      label: "三个关键问题",
      kind: 18,
      textEdit: {
        range: {
          start: { line: 0, character: 10 },
          end: { line: 0, character: 10 },
        },
        newText: "三个关键问题",
      },
    };
    const anchorRes = applyCompletionOnDoc(
      "[[毕设Draft#三个]]",
      "[[毕设Draft#]]",
      10,
      10,
      anchorItem,
      10,
      12,
    );
    expect(anchorRes).toEqual({
      doc: "[[毕设Draft#三个关键问题]]",
      cursor: 16,
      picked: true,
    });

    const mdItem: LspCompletionItem = {
      label: "./T 2026-07-07 开题.md",
      kind: 17,
      textEdit: {
        range: {
          start: { line: 0, character: 5 },
          end: { line: 0, character: 5 },
        },
        newText: "./T 2026-07-07 开题.md",
      },
    };
    const mdRes = applyCompletionOnDoc(
      "[开题](T 2026)",
      "[开题]()",
      5,
      5,
      mdItem,
      5,
      11,
    );
    expect(mdRes).toEqual({
      doc: "[开题](./T 2026-07-07 开题.md)",
      cursor: 25,
      picked: true,
    });
  });
});

describe("gotoLspDefinitionAtOffset", () => {
  test("opens target file and exact anchor line returned by LSP definition", async () => {
    const opened: Array<{ relPath: string; line: number; character: number }> =
      [];
    const status: LspServerStatus = {
      serverId: "notist",
      name: "Notist",
      state: "ready",
      command: "notist",
      capabilities: { definitionProvider: true },
    };
    const mockClient = {
      getStatus: () => status,
      awaitDocumentSynced: async () => {},
      definition: async () => ({
        uri: "file:///vault/history/2026-06%20%E5%BC%80%E9%A2%98/Rua/%E6%AF%95%E8%AE%BEDraft.md",
        range: {
          start: { line: 2, character: 0 },
          end: { line: 4, character: 0 },
        },
      }),
    } as unknown as LspClient;

    const handled = await gotoLspDefinitionAtOffset({
      client: mockClient,
      serverId: "notist",
      rootPath: "/vault",
      relPath: "index.md",
      doc: Text.of(["See [[毕设Draft#三个关键问题]]"]),
      offset: 8,
      onOpenLocation: (relPath, line, character) => {
        opened.push({ relPath, line, character });
      },
    });

    expect(handled).toBe(true);
    expect(opened).toEqual([
      {
        relPath: "history/2026-06 开题/Rua/毕设Draft.md",
        line: 2,
        character: 0,
      },
    ]);
  });

  test("returns false cleanly when LSP is not ready", async () => {
    const mockClient = {
      getStatus: () => ({
        serverId: "notist",
        name: "Notist",
        state: "starting",
        command: "notist",
      }),
    } as unknown as LspClient;

    const handled = await gotoLspDefinitionAtOffset({
      client: mockClient,
      serverId: "notist",
      rootPath: "/vault",
      relPath: "index.md",
      doc: Text.of(["See [[毕设Draft#三个关键问题]]"]),
      offset: 8,
    });

    expect(handled).toBe(false);
  });
});
