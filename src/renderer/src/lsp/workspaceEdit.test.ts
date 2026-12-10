import { describe, expect, test } from "bun:test";
import type { LspTextEdit, LspWorkspaceEdit } from "@shared/lsp";
import { applyLspTextEdits, extractEditsByUri } from "./textEdits";

describe("applyLspTextEdits", () => {
  test("inserts #import at top of file with zero-length range", () => {
    const source = "# Heading\n\n#pele.diagram()\n";
    const edits: LspTextEdit[] = [
      {
        range: {
          start: { line: 0, character: 0 },
          end: { line: 0, character: 0 },
        },
        newText: '#import "../modules/pele/lib.not" as pele;\n',
      },
    ];
    expect(applyLspTextEdits(source, edits)).toBe(
      '#import "../modules/pele/lib.not" as pele;\n# Heading\n\n#pele.diagram()\n',
    );
  });

  test("applies multiple unsorted edits on same and different lines without offset drift", () => {
    const source = "fn foo(x) = x + foo(1)\nlet a = foo(2)\n";
    const edits: LspTextEdit[] = [
      {
        range: {
          start: { line: 0, character: 3 },
          end: { line: 0, character: 6 },
        },
        newText: "renamed_fn",
      },
      {
        range: {
          start: { line: 1, character: 8 },
          end: { line: 1, character: 11 },
        },
        newText: "renamed_fn",
      },
      {
        range: {
          start: { line: 0, character: 16 },
          end: { line: 0, character: 19 },
        },
        newText: "renamed_fn",
      },
    ];
    expect(applyLspTextEdits(source, edits)).toBe(
      "fn renamed_fn(x) = x + renamed_fn(1)\nlet a = renamed_fn(2)\n",
    );
  });

  test("handles CJK and UTF-16 surrogate pairs accurately", () => {
    // "😀" is 2 UTF-16 code units; "中文" is 2 UTF-16 code units
    const source = "中文 😀 #old_anchor\n";
    const edits: LspTextEdit[] = [
      {
        range: {
          start: { line: 0, character: 7 },
          end: { line: 0, character: 17 },
        },
        newText: "new_anchor",
      },
    ];
    expect(applyLspTextEdits(source, edits)).toBe("中文 😀 #new_anchor\n");
  });

  test("handles CRLF line endings cleanly without corrupting \\r", () => {
    const source = "line1\r\nfoo bar\r\n";
    const edits: LspTextEdit[] = [
      {
        range: {
          start: { line: 1, character: 4 },
          end: { line: 1, character: 7 },
        },
        newText: "baz",
      },
    ];
    expect(applyLspTextEdits(source, edits)).toBe("line1\r\nfoo baz\r\n");
  });

  test("extracts edits from both changes and documentChanges formats", () => {
    const viaChanges: LspWorkspaceEdit = {
      changes: {
        "file:///vault/a.not": [
          {
            range: {
              start: { line: 0, character: 0 },
              end: { line: 0, character: 1 },
            },
            newText: "x",
          },
        ],
      },
    };
    expect(
      extractEditsByUri(viaChanges).get("file:///vault/a.not")?.length,
    ).toBe(1);

    const viaDocChanges: LspWorkspaceEdit = {
      documentChanges: [
        {
          textDocument: { uri: "file:///vault/b.not", version: 1 },
          edits: [
            {
              range: {
                start: { line: 0, character: 0 },
                end: { line: 0, character: 1 },
              },
              newText: "y",
            },
          ],
        },
      ],
    };
    expect(
      extractEditsByUri(viaDocChanges).get("file:///vault/b.not")?.length,
    ).toBe(1);
  });
});
