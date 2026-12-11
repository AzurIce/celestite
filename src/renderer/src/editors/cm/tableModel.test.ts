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
