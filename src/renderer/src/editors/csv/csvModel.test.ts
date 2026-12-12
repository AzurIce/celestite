import { describe, expect, test } from "bun:test";
import {
  buildViewRowIndices,
  deleteCsvColumn,
  deleteCsvRow,
  detectDelimiter,
  detectNumericColumns,
  getColumnLabel,
  insertCsvColumn,
  insertCsvRow,
  parseCsv,
  serializeCsv,
  updateCsvCell,
} from "./csvModel";

describe("CSV delimiter detection", () => {
  test("detects comma, semicolon, tab, and pipe delimiters", () => {
    expect(detectDelimiter("a,b,c\n1,2,3\n4,5,6")).toBe(",");
    expect(detectDelimiter("a;b;c\n1;2;3\n4;5;6")).toBe(";");
    expect(detectDelimiter("a\tb\tc\n1\t2\t3\n4\t5\t6")).toBe("\t");
    expect(detectDelimiter("a|b|c\n1|2|3\n4|5|6")).toBe("|");
  });

  test("ignores delimiters inside quoted fields", () => {
    const sample = '"a,b,c";desc;val\n"1,2,3";hello;42\n"4,5,6";world;99';
    expect(detectDelimiter(sample)).toBe(";");
  });

  test("defaults .tsv files to tab", () => {
    expect(detectDelimiter("a,b\n1,2", "data.tsv")).toBe("\t");
    expect(detectDelimiter("", "SHEET.TSV")).toBe("\t");
  });
});

describe("parseCsv & serializeCsv (RFC 4180)", () => {
  test("parses standard CSV and preserves trailing newline and CRLF", () => {
    const input = "name,age,city\r\nAlice,30,Tokyo\r\nBob,25,Berlin\r\n";
    const doc = parseCsv(input);
    expect(doc.rows).toEqual([
      ["name", "age", "city"],
      ["Alice", "30", "Tokyo"],
      ["Bob", "25", "Berlin"],
    ]);
    expect(doc.columnCount).toBe(3);
    expect(doc.lineEnding).toBe("\r\n");
    expect(doc.trailingNewline).toBe(true);
    expect(serializeCsv(doc)).toBe(input);
  });

  test("handles quoted fields, escaped quotes, embedded newlines, and BOM", () => {
    const input =
      '\uFEFFtitle,note,tags\n"Hello, ""World""","line 1\nline 2","a,b"\nplain,,';
    const doc = parseCsv(input);
    expect(doc.hasBom).toBe(true);
    expect(doc.trailingNewline).toBe(false);
    expect(doc.rows).toEqual([
      ["title", "note", "tags"],
      ['Hello, "World"', "line 1\nline 2", "a,b"],
      ["plain", "", ""],
    ]);
    expect(serializeCsv(doc)).toBe(input);
  });

  test("handles empty files and ragged rows cleanly", () => {
    const empty = parseCsv("");
    expect(empty.rows).toEqual([]);
    expect(empty.columnCount).toBe(0);
    expect(serializeCsv(empty)).toBe("");

    const ragged = parseCsv("a,b\n1,2,3,4\nx");
    expect(ragged.columnCount).toBe(4);
    expect(ragged.rows).toEqual([["a", "b"], ["1", "2", "3", "4"], ["x"]]);
  });
});

describe("view helpers (filtering, sorting, numeric detection, labels)", () => {
  test("generates Excel-style column labels", () => {
    expect(getColumnLabel(0)).toBe("A");
    expect(getColumnLabel(25)).toBe("Z");
    expect(getColumnLabel(26)).toBe("AA");
    expect(getColumnLabel(27)).toBe("AB");
  });

  test("filters case-insensitively and sorts numerically with empties at bottom", () => {
    const rows = [
      ["Name", "Score"],
      ["Charlie", "100"],
      ["Alice", "20"],
      ["Bob", ""],
      ["dave", "3.5"],
    ];

    const asc = buildViewRowIndices(rows, {
      hasHeader: true,
      filter: "",
      sort: { col: 1, direction: "asc" },
    });
    expect(asc.map((idx) => rows[idx]![0])).toEqual([
      "dave",
      "Alice",
      "Charlie",
      "Bob",
    ]);

    const desc = buildViewRowIndices(rows, {
      hasHeader: true,
      filter: "",
      sort: { col: 1, direction: "desc" },
    });
    expect(desc.map((idx) => rows[idx]![0])).toEqual([
      "Charlie",
      "Alice",
      "dave",
      "Bob",
    ]);

    const filtered = buildViewRowIndices(rows, {
      hasHeader: true,
      filter: "LI",
      sort: null,
    });
    expect(filtered.map((idx) => rows[idx]![0])).toEqual(["Charlie", "Alice"]);
  });

  test("detects numeric columns", () => {
    const rows = [
      ["Name", "Count", "Ratio"],
      ["A", "10", "0.5"],
      ["B", "25", "-1.25"],
      ["C", "", "3e2"],
    ];
    expect(detectNumericColumns(rows, 1, 3)).toEqual([false, true, true]);
  });
});

describe("CSV mutations", () => {
  test("updates cells (including ragged padding), inserts/deletes rows and columns", () => {
    let doc = parseCsv("a,b\n1\n");
    doc = updateCsvCell(doc, 1, 2, "x,y");
    expect(doc.rows).toEqual([
      ["a", "b"],
      ["1", "", "x,y"],
    ]);
    expect(doc.columnCount).toBe(3);

    doc = insertCsvRow(doc, 1);
    expect(doc.rows).toEqual([
      ["a", "b"],
      ["", "", ""],
      ["1", "", "x,y"],
    ]);

    doc = deleteCsvRow(doc, 1);
    expect(doc.rows).toEqual([
      ["a", "b"],
      ["1", "", "x,y"],
    ]);

    doc = insertCsvColumn(doc, 1, { headerName: "mid", hasHeader: true });
    expect(doc.rows).toEqual([
      ["a", "mid", "b"],
      ["1", "", "", "x,y"],
    ]);

    doc = deleteCsvColumn(doc, 1);
    expect(doc.rows).toEqual([
      ["a", "b"],
      ["1", "", "x,y"],
    ]);
    expect(serializeCsv(doc)).toBe('a,b\n1,,"x,y"\n');
  });
});
