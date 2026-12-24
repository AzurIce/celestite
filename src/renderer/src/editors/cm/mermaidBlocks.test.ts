import { Text } from "@codemirror/state";
import { describe, expect, test } from "bun:test";
import {
  findMermaidBlocks,
  getMermaidBlockStartOffsets,
  isMermaidInfoString,
} from "./mermaidBlocks";

describe("isMermaidInfoString", () => {
  test("matches mermaid language tokens case-insensitively with optional attributes", () => {
    expect(isMermaidInfoString("mermaid")).toBe(true);
    expect(isMermaidInfoString("MERMAID")).toBe(true);
    expect(isMermaidInfoString("  Mermaid  ")).toBe(true);
    expect(isMermaidInfoString('mermaid title="Architecture"')).toBe(true);
    expect(isMermaidInfoString("mermaid{width=100%}")).toBe(true);
  });

  test("rejects non-mermaid or empty info strings", () => {
    expect(isMermaidInfoString("")).toBe(false);
    expect(isMermaidInfoString("   ")).toBe(false);
    expect(isMermaidInfoString("ts")).toBe(false);
    expect(isMermaidInfoString("mermaidjs")).toBe(false);
    expect(isMermaidInfoString("mermaid-config")).toBe(false);
  });
});

describe("findMermaidBlocks", () => {
  test("parses standard backtick and tilde mermaid fenced blocks with accurate ranges", () => {
    const doc = Text.of([
      "# Title",
      "",
      "```mermaid",
      "graph TD",
      "  A --> B",
      "```",
      "",
      "~~~MERMAID",
      "sequenceDiagram",
      "  Alice->>Bob: Hi",
      "~~~",
    ]);

    const blocks = findMermaidBlocks(doc);
    expect(blocks).toHaveLength(2);

    expect(blocks[0].startLine).toBe(3);
    expect(blocks[0].endLine).toBe(6);
    expect(blocks[0].source).toBe("graph TD\n  A --> B");
    expect(doc.sliceString(blocks[0].from, blocks[0].to)).toBe(
      "```mermaid\ngraph TD\n  A --> B\n```",
    );
    expect(doc.sliceString(blocks[0].contentFrom, blocks[0].contentTo)).toBe(
      "graph TD\n  A --> B",
    );

    expect(blocks[1].startLine).toBe(8);
    expect(blocks[1].endLine).toBe(11);
    expect(blocks[1].source).toBe("sequenceDiagram\n  Alice->>Bob: Hi");

    const starts = getMermaidBlockStartOffsets(doc);
    expect(starts.has(blocks[0].from)).toBe(true);
    expect(starts.has(blocks[1].from)).toBe(true);
    expect(starts.size).toBe(2);
  });

  test("ignores nested mermaid fences inside longer outer fences", () => {
    const doc = Text.of([
      "````markdown",
      "```mermaid",
      "graph LR",
      "  A --> B",
      "```",
      "````",
      "",
      "```mermaid",
      "flowchart LR",
      "  X --> Y",
      "```",
    ]);

    const blocks = findMermaidBlocks(doc);
    expect(blocks).toHaveLength(1);
    expect(blocks[0].startLine).toBe(8);
    expect(blocks[0].endLine).toBe(11);
    expect(blocks[0].source).toBe("flowchart LR\n  X --> Y");
  });

  test("ignores unclosed mermaid fences and 4-space indented fences", () => {
    const doc = Text.of([
      "    ```mermaid",
      "    graph TD",
      "      A --> B",
      "    ```",
      "",
      "```mermaid",
      "graph TD",
      "  Unclosed --> Node",
    ]);

    expect(findMermaidBlocks(doc)).toHaveLength(0);
  });

  test("strips up to opening fence indentation (1-3 spaces) and handles empty blocks", () => {
    const doc = Text.of([
      "  ```mermaid",
      "  graph LR",
      "    A --> B",
      "  ```",
      "",
      "```mermaid",
      "```",
    ]);

    const blocks = findMermaidBlocks(doc);
    expect(blocks).toHaveLength(2);
    expect(blocks[0].source).toBe("graph LR\n  A --> B");

    expect(blocks[1].startLine).toBe(6);
    expect(blocks[1].endLine).toBe(7);
    expect(blocks[1].source).toBe("");
    expect(blocks[1].contentFrom).toBe(blocks[1].openFenceTo);
    expect(blocks[1].contentTo).toBe(blocks[1].openFenceTo);
  });

  test("parses Mermaid blocks nested inside 2nd-level unordered and ordered lists with stripped indent and listDepth", () => {
    const doc = Text.of([
      "- Outer item",
      "  - Inner item",
      "",
      "    ```mermaid",
      "    graph TD",
      "      A --> B",
      "    ```",
      "",
      "1. Ordered outer",
      "   1. Ordered inner",
      "",
      "      ```mermaid",
      "      flowchart LR",
      "        X --> Y",
      "      ```",
    ]);

    const blocks = findMermaidBlocks(doc);
    expect(blocks).toHaveLength(2);

    expect(blocks[0].startLine).toBe(4);
    expect(blocks[0].endLine).toBe(7);
    expect(blocks[0].listDepth).toBe(2);
    expect(blocks[0].source).toBe("graph TD\n  A --> B");

    expect(blocks[1].startLine).toBe(12);
    expect(blocks[1].endLine).toBe(15);
    expect(blocks[1].listDepth).toBe(2);
    expect(blocks[1].source).toBe("flowchart LR\n  X --> Y");
  });
});
