import { describe, expect, test } from "bun:test";
import { decodeSemanticTokens } from "./semanticTokens";

const NOTIST_LEGEND = {
  tokenTypes: [
    "keyword",
    "type",
    "function",
    "method",
    "namespace",
    "parameter",
    "variable",
    "string",
    "number",
    "comment",
    "operator",
    "path",
  ],
  tokenModifiers: ["declaration", "defaultLibrary"],
};

describe("decodeSemanticTokens", () => {
  test("decodes relative line/char deltas and modifier bitsets", () => {
    // Line 0: `fn` (0..2 keyword), `greet` (3..8 function + declaration)
    // Line 2: `name` (4..8 parameter), `"hi"` (11..15 string)
    const data = [
      0,
      0,
      2,
      0,
      0,
      0,
      3,
      5,
      2,
      1, // bit 0 = declaration
      2,
      4,
      4,
      5,
      0,
      0,
      7,
      4,
      7,
      2, // bit 1 = defaultLibrary
    ];

    const decoded = decodeSemanticTokens(data, NOTIST_LEGEND);
    expect(decoded).toEqual([
      { line: 0, startChar: 0, length: 2, type: "keyword", modifiers: [] },
      {
        line: 0,
        startChar: 3,
        length: 5,
        type: "function",
        modifiers: ["declaration"],
      },
      { line: 2, startChar: 4, length: 4, type: "parameter", modifiers: [] },
      {
        line: 2,
        startChar: 11,
        length: 4,
        type: "string",
        modifiers: ["defaultLibrary"],
      },
    ]);
  });

  test("skips zero-length and out-of-range token types safely", () => {
    const data = [
      0,
      0,
      0,
      0,
      0, // zero length
      0,
      4,
      3,
      99,
      0, // invalid type index
      1,
      2,
      5,
      1,
      0, // valid type
    ];
    const decoded = decodeSemanticTokens(data, NOTIST_LEGEND);
    expect(decoded).toEqual([
      { line: 1, startChar: 2, length: 5, type: "type", modifiers: [] },
    ]);
  });

  test('decodes Notist struct type declarations and p"..." path tokens', () => {
    // Line 0: `struct` (0..6 keyword), `Card` (7..11 type + declaration)
    // Line 1: `p"./logo.svg"` (4..16 path)
    const data = [0, 0, 6, 0, 0, 0, 7, 4, 1, 1, 1, 4, 12, 11, 0];
    const decoded = decodeSemanticTokens(data, NOTIST_LEGEND);
    expect(decoded).toEqual([
      { line: 0, startChar: 0, length: 6, type: "keyword", modifiers: [] },
      {
        line: 0,
        startChar: 7,
        length: 4,
        type: "type",
        modifiers: ["declaration"],
      },
      { line: 1, startChar: 4, length: 12, type: "path", modifiers: [] },
    ]);
  });
});

test("malformed data cannot produce invalid positions or shift following valid deltas", () => {
  const data = [
    0.5,
    0,
    2,
    1,
    0,
    0,
    NaN,
    3,
    1,
    0,
    0,
    2,
    Infinity,
    1,
    0,
    0,
    3,
    2,
    1,
    0,
    0,
    1,
  ];
  expect(decodeSemanticTokens(data, NOTIST_LEGEND)).toEqual([
    { line: 0, startChar: 5, length: 2, type: "type", modifiers: [] },
  ]);
});
