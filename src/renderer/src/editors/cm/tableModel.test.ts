import { Text } from "@codemirror/state";
import { describe, expect, test } from "bun:test";
import { resolveMarkdownAssetUrl } from "../media";
import {
  buildCellEditChange,
  buildDeleteColumnChange,
  buildDeleteRowChange,
  buildInsertColumnChange,
  buildInsertRowChange,
  buildSetColumnAlignChange,
  escapeTableCellText,
  extractMarkdownImages,
  findPipeTables,
  mapCellTextRangeToDocRange,
  mapUnescapedCellOffsetToRaw,
} from "./tableModel";

function applyChange(
  source: string,
  change: { from: number; to: number; insert: string } | null,
): string {
  if (!change) return source;
  return source.slice(0, change.from) + change.insert + source.slice(change.to);
}

describe("findPipeTables", () => {
  test("parses standard GFM pipe tables with alignments and exact cell spans", () => {
    const src = [
      "Intro paragraph",
      "",
      "| Name | Left | Center | Right |",
      "| --- | :--- | :---: | ---: |",
      "| **OEM** | ![ref](meta-level/ref.jpg) | a \\| b | `code` |",
      "| Next | plain | text | 42 |",
      "",
      "Outro",
    ].join("\n");

    const doc = Text.of(src.split("\n"));
    const tables = findPipeTables(doc);
    expect(tables.length).toBe(1);

    const t = tables[0];
    expect(t.columnCount).toBe(4);
    expect(t.alignments).toEqual(["none", "left", "center", "right"]);
    expect(t.rows.length).toBe(3);
    expect(t.rows[0].isHeader).toBe(true);
    expect(t.rows[0].cells.map((c) => c.text)).toEqual([
      "Name",
      "Left",
      "Center",
      "Right",
    ]);
    expect(t.rows[1].cells[2].rawText).toBe("a \\| b");
    expect(t.rows[1].cells[2].text).toBe("a | b");
    expect(
      doc.sliceString(
        t.rows[1].cells[1].contentFrom,
        t.rows[1].cells[1].contentTo,
      ),
    ).toBe("![ref](meta-level/ref.jpg)");
  });

  test("ignores pipe-like lines inside fenced code blocks and math blocks", () => {
    const src = [
      "```markdown",
      "| A | B |",
      "| --- | --- |",
      "| 1 | 2 |",
      "```",
      "",
      "$$",
      "| x | y |",
      "| --- | --- |",
      "$$",
      "",
      "| Real | Table |",
      "| --- | --- |",
      "| yes | ok |",
    ].join("\n");

    const doc = Text.of(src.split("\n"));
    const tables = findPipeTables(doc);
    expect(tables.length).toBe(1);
    expect(tables[0].rows[0].cells[0].text).toBe("Real");
  });

  test("parses tables without outer pipes and header-only tables", () => {
    const src = ["A | B", "--- | ---:", ""].join("\n");
    const doc = Text.of(src.split("\n"));
    const tables = findPipeTables(doc);
    expect(tables.length).toBe(1);
    expect(tables[0].rows.length).toBe(1);
    expect(tables[0].alignments).toEqual(["none", "right"]);
  });

  test("parses tables nested inside 2nd-level and 3rd-level lists while rejecting top-level 4-space code blocks", () => {
    const src = [
      "    | TopCode | Ignored |",
      "    | --- | --- |",
      "    | 1 | 2 |",
      "",
      "- Outer",
      "  - Inner",
      "",
      "    | Key | Value |",
      "    | --- | ---: |",
      "    | Alpha | 10 |",
      "",
      "  - Sibling",
      "",
      "1. Ordered outer",
      "   1. Ordered inner",
      "",
      "      | Col1 | Col2 |",
      "      | --- | --- |",
      "      | x | y |",
    ].join("\n");

    const doc = Text.of(src.split("\n"));
    const tables = findPipeTables(doc);
    expect(tables.length).toBe(2);

    expect(tables[0].indent).toBe("    ");
    expect(tables[0].listDepth).toBe(2);
    expect(tables[0].rows[0].cells.map((c) => c.text)).toEqual([
      "Key",
      "Value",
    ]);
    expect(tables[0].rows[1].cells[1].text).toBe("10");

    // Write-back preserves 4-space indentation and offsets cleanly
    const editedCell = applyChange(
      src,
      buildCellEditChange(tables[0], 1, 1, "20"),
    );
    expect(editedCell).toContain("    | Alpha | 20 |");
    const insertedRow = applyChange(src, buildInsertRowChange(tables[0], 1));
    expect(insertedRow).toContain("    | Alpha | 10 |\n    |  |  |");

    expect(tables[1].indent).toBe("      ");
    expect(tables[1].listDepth).toBe(2);
    expect(tables[1].rows[1].cells.map((c) => c.text)).toEqual(["x", "y"]);
  });
});

describe("mapUnescapedCellOffsetToRaw & mapCellTextRangeToDocRange", () => {
  test("maps unescaped offsets across escaped pipes and clamps leading/trailing spaces", () => {
    // Raw: "a \\| b" (len 6) -> Unescaped: "a | b" (len 5)
    expect(mapUnescapedCellOffsetToRaw("a \\| b", -2)).toBe(0);
    expect(mapUnescapedCellOffsetToRaw("a \\| b", 0)).toBe(0);
    expect(mapUnescapedCellOffsetToRaw("a \\| b", 1)).toBe(1);
    expect(mapUnescapedCellOffsetToRaw("a \\| b", 2)).toBe(2);
    expect(mapUnescapedCellOffsetToRaw("a \\| b", 3)).toBe(4);
    expect(mapUnescapedCellOffsetToRaw("a \\| b", 4)).toBe(5);
    expect(mapUnescapedCellOffsetToRaw("a \\| b", 5)).toBe(6);
    expect(mapUnescapedCellOffsetToRaw("a \\| b", 99)).toBe(6);

    const src = "| Name | Expr |\n| --- | --- |\n| P | a \\| b \\| c |";
    const doc = Text.of(src.split("\n"));
    const [table] = findPipeTables(doc);
    const cell = table.rows[1].cells[1];

    // Select `"| b"` (unescaped offsets 2..5 in `"a | b | c"`)
    const range = mapCellTextRangeToDocRange(cell, 2, 5);
    expect(doc.sliceString(range.from, range.to)).toBe("\\| b");
    expect(range.anchor).toBe(range.from);
    expect(range.head).toBe(range.to);

    // Backward selection swaps anchor/head
    const backward = mapCellTextRangeToDocRange(cell, 2, 5, {
      direction: "backward",
    });
    expect(backward.anchor).toBe(range.to);
    expect(backward.head).toBe(range.from);

    // Leading/trailing spaces in textarea value clamp cleanly to trimmed cell span
    const padded = mapCellTextRangeToDocRange(cell, 0, 13, {
      cellValue: "  a | b | c  ",
    });
    expect(padded.from).toBe(cell.contentFrom);
    expect(padded.to).toBe(cell.contentTo);

    const onlyLeadingWs = mapCellTextRangeToDocRange(cell, 0, 1, {
      cellValue: "  a | b | c  ",
    });
    expect(onlyLeadingWs.from).toBe(cell.contentFrom);
    expect(onlyLeadingWs.to).toBe(cell.contentFrom);
  });
});

describe("table mutations", () => {
  const base = [
    "| Type | Ref | Live |",
    "| --- | --- | --- |",
    "| OEM | ![a](a.png) | ![b](b.png) |",
  ].join("\n");

  test("edits a cell in place while escaping pipes and collapsing newlines", () => {
    const doc = Text.of(base.split("\n"));
    const [table] = findPipeTables(doc);
    const change = buildCellEditChange(table, 1, 0, "A | B\nLine 2");
    const next = applyChange(base, change);
    expect(next).toBe(
      [
        "| Type | Ref | Live |",
        "| --- | --- | --- |",
        "| A \\| B Line 2 | ![a](a.png) | ![b](b.png) |",
      ].join("\n"),
    );
  });

  test("inserts and deletes rows cleanly", () => {
    const doc = Text.of(base.split("\n"));
    const [table] = findPipeTables(doc);
    const withRow = applyChange(base, buildInsertRowChange(table, 1));
    expect(withRow.split("\n")).toEqual([
      "| Type | Ref | Live |",
      "| --- | --- | --- |",
      "| OEM | ![a](a.png) | ![b](b.png) |",
      "|  |  |  |",
    ]);

    const doc2 = Text.of(withRow.split("\n"));
    const [table2] = findPipeTables(doc2);
    const deleted = applyChange(withRow, buildDeleteRowChange(doc2, table2, 2));
    expect(deleted).toBe(base);
  });

  test("inserts, aligns, and deletes columns cleanly", () => {
    const doc = Text.of(base.split("\n"));
    const [table] = findPipeTables(doc);
    const withCol = applyChange(base, buildInsertColumnChange(table, 2));
    expect(withCol.split("\n")).toEqual([
      "| Type | Ref | Live |  |",
      "| --- | --- | --- | --- |",
      "| OEM | ![a](a.png) | ![b](b.png) |  |",
    ]);

    const doc2 = Text.of(withCol.split("\n"));
    const [table2] = findPipeTables(doc2);
    const aligned = applyChange(
      withCol,
      buildSetColumnAlignChange(table2, 1, "center"),
    );
    expect(aligned.split("\n")[1]).toBe("| --- | :---: | --- | --- |");

    const doc3 = Text.of(aligned.split("\n"));
    const [table3] = findPipeTables(doc3);
    const deleted = applyChange(aligned, buildDeleteColumnChange(table3, 3));
    expect(deleted.split("\n")).toEqual([
      "| Type | Ref | Live |",
      "| --- | :---: | --- |",
      "| OEM | ![a](a.png) | ![b](b.png) |",
    ]);
  });

  test("escapeTableCellText preserves already-escaped pipes", () => {
    expect(escapeTableCellText("a | b \\| c")).toBe("a \\| b \\| c");
  });
});

describe("extractMarkdownImages & resolveMarkdownAssetUrl", () => {
  test("extracts images outside code spans and resolves relative workspace URLs", () => {
    const imgs = extractMarkdownImages(
      'See `![ignored](x.png)` and ![BIOS ref](meta-level/ref.jpg "title")',
    );
    expect(imgs).toEqual([
      { alt: "BIOS ref", src: "meta-level/ref.jpg", title: "title" },
    ]);

    expect(
      resolveMarkdownAssetUrl("docs/guide/bios.md", "meta-level/ref.jpg"),
    ).toBe("celestite-file://workspace/docs/guide/meta-level/ref.jpg");
    expect(
      resolveMarkdownAssetUrl("docs/guide/bios.md", "../shared/pic 1.png"),
    ).toBe("celestite-file://workspace/docs/shared/pic%201.png");
    expect(
      resolveMarkdownAssetUrl("docs/bios.md", "../../escape.png"),
    ).toBeNull();
    expect(
      resolveMarkdownAssetUrl("docs/bios.md", "javascript:alert(1)"),
    ).toBeNull();
    expect(
      resolveMarkdownAssetUrl("docs/bios.md", "https://example.com/a.png"),
    ).toBe("https://example.com/a.png");
  });
});
