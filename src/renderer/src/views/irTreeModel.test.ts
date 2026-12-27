import { describe, expect, test } from "bun:test";
import type { LspDiagnostic } from "../../../shared/lsp";
import type { EditorDocument, PreviewWidgetsOutput } from "../notist/types";
import {
  buildAstTree,
  buildEditorMapTree,
  buildEvaluatedTree,
  buildLoweredTree,
  createSourceOffsetIndex,
  findDeepestNodeAtUtf16,
  formatEvaluatedFunctionName,
  formatLineRange,
  isNotistInspectablePath,
  validateQuerySelector,
} from "./irTreeModel";

const encoder = new TextEncoder();

describe("createSourceOffsetIndex (UTF-8 / UTF-16 / 1-based line:col)", () => {
  test("converts mixed ASCII, CJK, 2-byte Latin, and 4-byte emoji surrogate pairs with zero drift", () => {
    const text =
      "a中é😀b\n- **品质** $Q_t$\n  #components.quality_utility_curve()\n";
    const index = createSourceOffsetIndex(text);

    expect(index.totalUtf16).toBe(text.length);
    expect(index.totalUtf8).toBe(encoder.encode(text).length);
    expect(index.lineCount).toBe(4);

    // Check every valid code-point boundary matches TextEncoder byte length
    let u16 = 0;
    for (const ch of text) {
      const expectedByte = encoder.encode(text.slice(0, u16)).length;
      expect(index.utf16ToUtf8(u16)).toBe(expectedByte);
      expect(index.utf8ToUtf16(expectedByte)).toBe(u16);
      u16 += ch.length;
    }
    expect(index.utf16ToUtf8(text.length)).toBe(index.totalUtf8);
    expect(index.utf8ToUtf16(index.totalUtf8)).toBe(text.length);

    // Mid-character UTF-8 byte offsets snap cleanly to start of character
    // Line 1: "a" (0..1), "中" (1..4), "é" (4..6), "😀" (6..10), "b" (10..11)
    expect(index.utf8ToUtf16(2)).toBe(1); // inside "中"
    expect(index.utf8ToUtf16(3)).toBe(1);
    expect(index.utf8ToUtf16(7)).toBe(3); // inside "😀" (u16 index 3..5)
    expect(index.utf8ToUtf16(9)).toBe(3);
    expect(index.utf8ToUtf16(10)).toBe(5); // "b" after surrogate pair

    // Line/col bidirectional mapping on line 3
    const callUtf16 = text.indexOf("#components");
    const callByte = encoder.encode(text.slice(0, callUtf16)).length;
    expect(index.utf16ToLineCol(callUtf16)).toEqual({ line: 3, column: 3 });
    expect(index.utf8ToLineCol(callByte)).toEqual({ line: 3, column: 3 });
    expect(index.lineColToUtf16(3, 3)).toBe(callUtf16);
    expect(index.lineColToUtf8(3, 3)).toBe(callByte);

    // Leading whitespace detection before line 3 `#components...`
    const ws = index.leadingWhitespaceBefore(callUtf16);
    expect(ws.count).toBe(2);
    expect(ws.cols).toBe(2);
    expect(ws.allWhitespaceBefore).toBe(true);
  });

  test("trims trailing newline and inter-block indentation without trimming inline trailing space", () => {
    const text = "- **品质**\n\n  #comp()\n";
    const index = createSourceOffsetIndex(text);
    const paraEndByte = encoder.encode("- **品质**\n\n  ").length;
    const range = index.utf8SpanToSourceRange(0, paraEndByte);
    expect(range.startLine).toBe(1);
    expect(range.endLine).toBe(3);
    expect(range.displayEndLine).toBe(1);
    expect(formatLineRange(range)).toBe("L1");
    expect(index.sliceUtf16(range.utf16From, range.highlightUtf16To)).toBe(
      "- **品质**",
    );

    // Inline span ending with a space (no newline) preserves trailing space
    const inlineText = "进展 ";
    const inlineIdx = createSourceOffsetIndex(inlineText);
    const inlineRange = inlineIdx.utf8SpanToSourceRange(0, inlineIdx.totalUtf8);
    expect(
      inlineIdx.sliceUtf16(inlineRange.utf16From, inlineRange.highlightUtf16To),
    ).toBe("进展 ");
  });
});

describe("buildLoweredTree & buildAstTree", () => {
  const sampleText = [
    "- **品质**：四种规则",
    "  #components.quality_utility_curve()",
    "  - **纯完工**",
  ].join("\n");
  const index = createSourceOffsetIndex(sampleText);
  const byteOf = (sub: string) => {
    const pos = sampleText.indexOf(sub);
    const start = encoder.encode(sampleText.slice(0, pos)).length;
    const end = encoder.encode(sampleText.slice(0, pos + sub.length)).length;
    return { start, end };
  };

  test("resolves Function(id) via stages.lowered.symbols into readable symbol names", () => {
    const listSpan = { start: 0, end: index.totalUtf8 };
    const paraSpan = byteOf("**品质**：四种规则");
    const callSpan = byteOf("components.quality_utility_curve()");
    const subSpan = byteOf("- **纯完工**");

    const loweredJson = {
      attrs: [],
      symbols: {
        "10": "components::quality_utility_curve",
      },
      blocks: [
        {
          Call: [
            { Builtin: ["List", listSpan] },
            [
              { Bool: false },
              { Int: 1 },
              {
                List: [
                  {
                    BlockFragment: [
                      [
                        {
                          Call: [
                            { Builtin: ["Para", paraSpan] },
                            [],
                            {
                              InlineFragment: [
                                [
                                  {
                                    Call: [
                                      { Builtin: ["Text", paraSpan] },
                                      [{ String: "品质" }],
                                      null,
                                      paraSpan,
                                    ],
                                  },
                                ],
                                [],
                                paraSpan,
                              ],
                            },
                            paraSpan,
                          ],
                        },
                        {
                          Call: [{ Function: 10 }, [], null, callSpan],
                        },
                        {
                          Call: [
                            { Builtin: ["List", subSpan] },
                            [{ Bool: false }, { Int: 1 }, { List: [] }],
                            null,
                            subSpan,
                          ],
                        },
                      ],
                      [],
                      listSpan,
                    ],
                  },
                ],
              },
            ],
            null,
            listSpan,
          ],
        },
      ],
    };

    const res = buildLoweredTree(loweredJson, index);
    expect(res.symbols["10"]).toBe("components::quality_utility_curve");
    expect(res.nodes.length).toBe(1);

    const outerList = res.nodes[0]!;
    expect(outerList.label).toBe("List");
    expect(outerList.detail).toBe("ordered=false");
    expect(outerList.children.length).toBe(1);

    const item0 = outerList.children[0]!;
    expect(item0.label).toBe("Item[0]");
    expect(item0.children.length).toBe(3);

    const callNode = item0.children[1]!;
    expect(callNode.label).toBe("Call");
    expect(callNode.detail).toBe("fn=components::quality_utility_curve");
    expect(callNode.tags).toEqual(["#10"]);
    expect(callNode.meta?.symbol).toBe("components::quality_utility_curve");
    expect(callNode.range?.startLine).toBe(2);
    expect(callNode.range?.displayEndLine).toBe(2);
  });

  test("normalizes AST BlockPiece list with nested Expr and sub-List", () => {
    const callSpan = byteOf("#components.quality_utility_curve()");
    const astJson = {
      attrs: [],
      declarations: [],
      blocks: [
        {
          List: {
            ordered: false,
            start: 1,
            span: { start: 0, end: index.totalUtf8 },
            items: [
              [
                {
                  Expr: {
                    expr: {
                      kind: {
                        MethodCall: [
                          { kind: { Name: "components" }, span: callSpan },
                          "quality_utility_curve",
                          [],
                          null,
                        ],
                      },
                      span: callSpan,
                    },
                    attrs: [],
                    span: callSpan,
                  },
                },
              ],
            ],
          },
        },
      ],
    };

    const nodes = buildAstTree(astJson, index);
    expect(nodes[0]?.label).toBe("List");
    expect(nodes[0]?.children[0]?.label).toBe("Item[0]");
    expect(nodes[0]?.children[0]?.children[0]?.label).toBe("Expr");
    expect(nodes[0]?.children[0]?.children[0]?.detail).toBe(
      "components.quality_utility_curve()",
    );
  });

  test("normalizes new AST ListItemPiece ({ attrs, blocks, span }) alongside legacy BlockPiece[][]", () => {
    const docText = [
      "@Stack",
      '@Time { at: "+0.6s" }',
      "- 第一项",
      "- 第二项",
    ].join("\n");
    const docIdx = createSourceOffsetIndex(docText);
    const spanOf = (sub: string) => {
      const pos = docText.indexOf(sub);
      return {
        start: encoder.encode(docText.slice(0, pos)).length,
        end: encoder.encode(docText.slice(0, pos + sub.length)).length,
      };
    };

    const stackSpan = spanOf("@Stack");
    const timeSpan = spanOf('@Time { at: "+0.6s" }');
    const item0Span = spanOf('@Stack\n@Time { at: "+0.6s" }\n- 第一项');
    const item1Span = spanOf("- 第二项");
    const para0Span = spanOf("第一项");
    const para1Span = spanOf("第二项");

    const astJson = {
      attrs: [],
      declarations: [],
      blocks: [
        {
          List: {
            ordered: false,
            start: 1,
            span: { start: 0, end: docIdx.totalUtf8 },
            items: [
              {
                attrs: [
                  { name: "Stack", span: stackSpan },
                  { name: "Time", span: timeSpan },
                ],
                blocks: [
                  {
                    Paragraph: {
                      inlines: [{ Text: ["第一项", para0Span] }],
                      span: para0Span,
                    },
                  },
                ],
                span: item0Span,
              },
              {
                attrs: [],
                blocks: [
                  {
                    Paragraph: {
                      inlines: [{ Text: ["第二项", para1Span] }],
                      span: para1Span,
                    },
                  },
                ],
                span: item1Span,
              },
              {
                attrs: [],
                blocks: [],
                span: item1Span,
              },
            ],
          },
        },
      ],
    };

    const nodes = buildAstTree(astJson, docIdx);
    expect(nodes).toHaveLength(1);
    const listNode = nodes[0]!;
    expect(listNode.label).toBe("List");
    expect(listNode.children).toHaveLength(3);

    const li0 = listNode.children[0]!;
    expect(li0.label).toBe("ListItem");
    expect(li0.tone).toBe("block");
    expect(li0.tags).toEqual(["#0"]);
    expect(li0.detail).toBe("@Stack @Time · 1 block");
    expect(li0.range?.startLine).toBe(1);
    expect(li0.range?.displayEndLine).toBe(3);
    expect(li0.meta).toEqual({ index: 0, blockCount: 1, attrCount: 2 });
    expect(li0.children).toHaveLength(3);
    expect(li0.children[0]).toMatchObject({
      label: "Attr",
      detail: "Stack",
      tone: "attr",
    });
    expect(li0.children[0]?.range?.startLine).toBe(1);
    expect(li0.children[1]).toMatchObject({
      label: "Attr",
      detail: "Time",
      tone: "attr",
    });
    expect(li0.children[1]?.range?.startLine).toBe(2);
    expect(li0.children[2]?.label).toBe("Paragraph");

    const li1 = listNode.children[1]!;
    expect(li1.label).toBe("ListItem");
    expect(li1.tags).toEqual(["#1"]);
    expect(li1.detail).toBe("1 block");
    expect(li1.range?.startLine).toBe(4);
    expect(li1.children).toHaveLength(1);

    const li2Empty = listNode.children[2]!;
    expect(li2Empty.label).toBe("ListItem");
    expect(li2Empty.detail).toBe("0 blocks");
    expect(li2Empty.children).toEqual([]);
  });

  test("normalizes lowered Builtin::ListItem with attrs, fragment attrs, and wrapper attr calls", () => {
    const docText = ['@Time { at: "+0.6s" }', "- First", "- Second"].join("\n");
    const docIdx = createSourceOffsetIndex(docText);
    const spanOf = (sub: string) => {
      const pos = docText.indexOf(sub);
      return {
        start: encoder.encode(docText.slice(0, pos)).length,
        end: encoder.encode(docText.slice(0, pos + sub.length)).length,
      };
    };

    const fullSpan = { start: 0, end: docIdx.totalUtf8 };
    const timeSpan = spanOf('@Time { at: "+0.6s" }');
    const item0Span = spanOf('@Time { at: "+0.6s" }\n- First');
    const item1Span = spanOf("- Second");
    const firstSpan = spanOf("First");
    const secondSpan = spanOf("Second");

    const loweredJson = {
      attrs: [],
      symbols: {
        "7": "timeline::Time",
        "8": "layout::Stack",
      },
      blocks: [
        {
          Call: [
            { Builtin: ["List", fullSpan] },
            [
              { Bool: false },
              { Int: 1 },
              {
                List: [
                  {
                    Call: [
                      { Builtin: ["ListItem", item0Span] },
                      [],
                      {
                        BlockFragment: [
                          [
                            {
                              Call: [
                                { Builtin: ["Para", firstSpan] },
                                [],
                                {
                                  InlineFragment: [
                                    [
                                      {
                                        Call: [
                                          { Builtin: ["Text", firstSpan] },
                                          [{ String: "First" }],
                                          null,
                                          firstSpan,
                                        ],
                                      },
                                    ],
                                    [],
                                    firstSpan,
                                  ],
                                },
                                firstSpan,
                              ],
                            },
                          ],
                          [
                            {
                              Call: [
                                { Function: 7 },
                                [{ String: "+0.6s" }],
                                null,
                                timeSpan,
                              ],
                            },
                          ],
                          item0Span,
                        ],
                      },
                      item0Span,
                    ],
                  },
                  {
                    Call: [
                      { Function: 8 },
                      [],
                      {
                        Call: [
                          { Builtin: ["ListItem", item1Span] },
                          [],
                          {
                            BlockFragment: [
                              [
                                {
                                  Call: [
                                    { Builtin: ["Para", secondSpan] },
                                    [],
                                    null,
                                    secondSpan,
                                  ],
                                },
                              ],
                              [],
                              item1Span,
                            ],
                          },
                          item1Span,
                        ],
                      },
                      item1Span,
                    ],
                  },
                ],
              },
            ],
            null,
            fullSpan,
          ],
        },
      ],
    };

    const res = buildLoweredTree(loweredJson, docIdx);
    const listNode = res.nodes[0]!;
    expect(listNode.label).toBe("List");
    expect(listNode.children).toHaveLength(2);

    const item0 = listNode.children[0]!;
    expect(item0.label).toBe("ListItem");
    expect(item0.tone).toBe("block");
    expect(item0.detail).toBe("@timeline::Time · 1 block");
    expect(item0.meta).toEqual({
      builtin: "ListItem",
      blockCount: 1,
      attrCount: 1,
    });
    expect(item0.range?.startLine).toBe(1);
    expect(item0.range?.displayEndLine).toBe(2);
    expect(item0.children).toHaveLength(2);
    expect(item0.children[0]?.tone).toBe("attr");
    expect(item0.children[0]?.detail).toContain("fn=timeline::Time");
    expect(item0.children[1]?.label).toBe("Para");

    const wrappedItem1 = listNode.children[1]!;
    expect(wrappedItem1.label).toBe("Call");
    expect(wrappedItem1.detail).toBe("fn=layout::Stack");
    expect(wrappedItem1.children[0]?.label).toBe("ListItem");
    expect(wrappedItem1.children[0]?.detail).toBe("1 block");
    expect(wrappedItem1.children[0]?.range?.startLine).toBe(3);
  });
});

describe("buildEvaluatedTree & deepest cursor match", () => {
  test("formats compact evaluated nodes and finds deepest matching node with ancestor path", () => {
    const text = "- **品质**：说明\n  #components.quality_utility_curve()\n";
    const index = createSourceOffsetIndex(text);
    const total = index.totalUtf8;
    const callPos = text.indexOf("#components");
    const callStartByte = encoder.encode(text.slice(0, callPos)).length;
    const callEndByte = encoder.encode(
      text.slice(0, callPos + "#components.quality_utility_curve()".length),
    ).length;

    const evaluatedJson = {
      attrs: {},
      blocks: [
        {
          ctor: "list",
          level: "block",
          ordered: false,
          attrs: {},
          span: { start: 0, end: total },
          children: [
            {
              ctor: "fragment",
              level: "block",
              attrs: {},
              span: { start: 0, end: total },
              children: [
                {
                  ctor: "quality_utility_curve",
                  level: "block",
                  attrs: {},
                  span: { start: callStartByte, end: callEndByte },
                  module: "path+__Notist/components#lib.not",
                  function:
                    "path+__Notist/components#lib.not::quality_utility_curve",
                  props: { title: "" },
                },
              ],
            },
          ],
        },
      ],
    };

    const res = buildEvaluatedTree(evaluatedJson, index);
    expect(res.nodes.length).toBe(1);
    expect(res.nodes[0]?.label).toBe("list");
    expect(res.nodes[0]?.detail).toBe("ordered=false");

    const curveNode = res.nodes[0]!.children[0]!.children[0]!;
    expect(curveNode.label).toBe("quality_utility_curve");
    expect(curveNode.detail).toBe("fn=components::quality_utility_curve");
    expect(curveNode.range?.startLine).toBe(2);

    // Cursor inside `#components.quality_utility_curve()` hits curveNode directly
    const match = findDeepestNodeAtUtf16(res.nodes, callPos + 5);
    expect(match).not.toBeNull();
    expect(match!.node.id).toBe(curveNode.id);
    expect(match!.ancestorIds).toEqual([
      res.nodes[0]!.id,
      res.nodes[0]!.children[0]!.id,
    ]);
  });

  test("handles selector matches response and validates selector syntax", () => {
    const index = createSourceOffsetIndex("- item\n");
    const res = buildEvaluatedTree(
      {
        selector: "ctor:list",
        matches: [
          {
            ctor: "list",
            level: "block",
            ordered: false,
            span: { start: 0, end: 7 },
            children: [],
          },
        ],
      },
      index,
    );
    expect(res.selector).toBe("ctor:list");
    expect(res.matchCount).toBe(1);
    expect(res.nodes[0]?.label).toBe("list");

    expect(validateQuerySelector("").valid).toBe(true);
    expect(validateQuerySelector("ctor:list").valid).toBe(true);
    expect(validateQuerySelector("function:math").valid).toBe(true);
    expect(validateQuerySelector("list").valid).toBe(false);
    expect(validateQuerySelector("unknown:list").valid).toBe(false);
    expect(validateQuerySelector("ctor:").valid).toBe(false);
  });

  test("normalizes evaluated list_item nodes with attrs, annotations, and span", () => {
    const text = [
      "@Stack",
      '@Time { at: "+0.6s", duration: "2.0s" }',
      "- **第一项**",
    ].join("\n");
    const index = createSourceOffsetIndex(text);
    const total = index.totalUtf8;
    const paraStart = encoder.encode(
      '@Stack\n@Time { at: "+0.6s", duration: "2.0s" }\n- ',
    ).length;

    const evaluatedJson = {
      attrs: {},
      blocks: [
        {
          ctor: "list",
          level: "block",
          ordered: false,
          attrs: {},
          span: { start: 0, end: total },
          children: [
            {
              ctor: "list_item",
              level: "block",
              span: { start: 0, end: total },
              attrs: {
                id: "step-1",
                classes: ["featured"],
                tags: ["intro"],
              },
              annotations: [
                {
                  $type: "path+__Notist/layout#lib.not::Stack",
                  fields: {},
                },
                {
                  $type: "path+__Notist/timeline#lib.not::Time",
                  fields: { at: "+0.6s", duration: "2.0s" },
                },
              ],
              children: [
                {
                  ctor: "paragraph",
                  level: "block",
                  attrs: {},
                  span: { start: paraStart, end: total },
                  children: [],
                },
              ],
            },
          ],
        },
      ],
    };

    const res = buildEvaluatedTree(evaluatedJson, index);
    expect(res.nodes).toHaveLength(1);
    const listItem = res.nodes[0]!.children[0]!;
    expect(listItem.label).toBe("list_item");
    expect(listItem.tone).toBe("block");
    expect(listItem.detail).toContain("#step-1");
    expect(listItem.detail).toContain(".featured");
    expect(listItem.detail).toContain("@intro");
    expect(listItem.detail).toContain("@layout::Stack");
    expect(listItem.detail).toContain(
      '@timeline::Time(at="+0.6s", duration="2.0s")',
    );
    expect(listItem.meta?.annotationCount).toBe(2);
    expect(listItem.range?.startLine).toBe(1);
    expect(listItem.range?.displayEndLine).toBe(3);
    expect(listItem.children[0]?.label).toBe("paragraph");
    expect(listItem.children[0]?.range?.startLine).toBe(3);

    // Also verifies annotations nested inside `attrs.annotations` do not render as opaque `[1]`
    const nestedAnnRes = buildEvaluatedTree(
      {
        blocks: [
          {
            ctor: "list_item",
            span: { start: 0, end: total },
            attrs: {
              annotations: [{ $type: "Time", fields: { at: "+0.6s" } }],
            },
            children: [],
          },
        ],
      },
      index,
    );
    const nestedLi = nestedAnnRes.nodes[0]!;
    expect(nestedLi.tone).toBe("block");
    expect(nestedLi.detail).toBe('@Time(at="+0.6s")');
  });

  test("formats module-qualified function names concisely", () => {
    expect(
      formatEvaluatedFunctionName(
        "path+__Notist/components#lib.not::quality_utility_curve",
      ),
    ).toBe("components::quality_utility_curve");
    expect(
      formatEvaluatedFunctionName(
        "git+https://github.com/AzurIce/notist-components#typst/lib.not::math",
      ),
    ).toBe("typst::math");
  });
});

describe("buildEditorMapTree", () => {
  test("computes semantic list depth D0/D1, widget leading whitespace, and merges eval + diagnostics", () => {
    const text = [
      "- **品质**：说明",
      "  #components.quality_utility_curve()",
      "  - **纯完工**",
    ].join("\n");
    const index = createSourceOffsetIndex(text);

    const outerFrom = 0;
    const outerTo = text.length;
    const widgetFrom = text.indexOf("#components");
    const widgetTo = widgetFrom + "#components.quality_utility_curve()".length;
    const innerLineStart = text.indexOf("  - **纯完工**");
    const innerMarkerFrom = innerLineStart + 2;
    const innerMarkerTo = innerMarkerFrom + 2;

    const editorDoc: EditorDocument = {
      decors: [
        {
          kind: {
            type: "list-item",
            ordered: false,
            marker: { from: 0, to: 2 },
            checkbox: null,
          },
          span: { from: outerFrom, to: outerTo },
          markers: [{ from: 0, to: 2 }],
          content: { from: 2, to: outerTo },
        },
        {
          kind: {
            type: "list-item",
            ordered: false,
            marker: { from: innerMarkerFrom, to: innerMarkerTo },
            checkbox: null,
          },
          span: { from: innerMarkerFrom, to: outerTo },
          markers: [{ from: innerMarkerFrom, to: innerMarkerTo }],
          content: { from: innerMarkerTo, to: outerTo },
        },
      ],
      widget_slots: [
        {
          id: 10,
          kind: "notist-block-expr",
          span: { from: widgetFrom, to: widgetTo },
          is_block: true,
        },
      ],
    };

    const widgets: PreviewWidgetsOutput = {
      widgets: [
        {
          slotId: 10,
          kind: "notist-block-expr",
          isBlock: true,
          from: widgetFrom,
          to: widgetTo,
          html: "<notist-vault-components-quality-utility-curve></notist-vault-components-quality-utility-curve>",
          error: null,
        },
      ],
      components: [],
    };

    const diagnostics: LspDiagnostic[] = [
      {
        range: {
          start: { line: 1, character: 2 },
          end: { line: 1, character: 12 },
        },
        severity: 2,
        message: "Sample warning",
      },
    ];

    const nodes = buildEditorMapTree({
      index,
      editorDoc,
      widgets,
      diagnostics,
    });

    expect(nodes.length).toBe(4);
    expect(nodes[0]?.label).toBe("list-item");
    expect(nodes[0]?.tags).toContain("D0");

    const widgetNode = nodes.find((n) => n.label === "notist-block-expr")!;
    expect(widgetNode).toBeDefined();
    expect(widgetNode.tags).toContain("block");
    expect(widgetNode.tags).toContain("#10");
    expect(widgetNode.tags).toContain("D1");
    expect(widgetNode.tags).toContain("ws=2");
    expect(widgetNode.meta?.leadingWs).toBe(2);
    expect(widgetNode.meta?.allWhitespaceBefore).toBe(true);
    expect(widgetNode.detail).toContain(
      "<notist-vault-components-quality-utility-curve>",
    );

    const innerLi = nodes.find(
      (n) => n.label === "list-item" && n.tags?.includes("D1"),
    );
    expect(innerLi).toBeDefined();
    expect(innerLi?.tags).toContain("ws=2");
    expect(innerLi?.range?.startLine).toBe(3);

    const diagNode = nodes.find((n) => n.label === "diagnostic")!;
    expect(diagNode.tags).toEqual(["WARN"]);
    expect(diagNode.tone).toBe("warn");
    expect(diagNode.range?.startLine).toBe(2);
  });

  test("identifies inspectable document extensions", () => {
    expect(isNotistInspectablePath("notes/README.md")).toBe(true);
    expect(isNotistInspectablePath("doc.nmd")).toBe(true);
    expect(isNotistInspectablePath("components/lib.not")).toBe(true);
    expect(isNotistInspectablePath("image.png")).toBe(false);
    expect(isNotistInspectablePath("script.ts")).toBe(false);
  });
});
