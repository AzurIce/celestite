import { describe, expect, test } from "bun:test";
import {
  CodeHighlightLruCache,
  highlightsToHtml,
  makeCodeHighlightKey,
} from "./codeBlocks";
import { highlightCodeBlocks } from "./client";

describe("highlightsToHtml", () => {
  test("escapes HTML safely when there are no tokens", () => {
    expect(highlightsToHtml('<div & "x">', [])).toBe(
      "&lt;div &amp; &quot;x&quot;&gt;",
    );
  });

  test("renders flat valid spans when inner tokens overlap outer tokens", () => {
    const text = 'const s = "a\\nb";';
    const html = highlightsToHtml(text, [
      { from: 0, to: 5, kind: "keyword" },
      { from: 10, to: 16, kind: "string" },
      // Inner escape sequence inside the string literal
      { from: 12, to: 14, kind: "escape" },
    ]);

    expect(html).toBe(
      '<span class="cm-hl-keyword">const</span> s = ' +
        '<span class="cm-hl-string">&quot;a</span>' +
        '<span class="cm-hl-escape">\\n</span>' +
        '<span class="cm-hl-string">b&quot;</span>;',
    );
  });
});

describe("CodeHighlightLruCache", () => {
  test("evicts oldest entry and refreshes recency on get()", () => {
    const cache = new CodeHighlightLruCache(2);
    cache.set("a", "<span>a</span>");
    cache.set("b", "<span>b</span>");
    // Touch "a" so "b" becomes least recently used
    expect(cache.get("a")).toBe("<span>a</span>");
    cache.set("c", "<span>c</span>");

    expect(cache.size).toBe(2);
    expect(cache.get("a")).toBe("<span>a</span>");
    expect(cache.get("b")).toBeUndefined();
    expect(cache.get("c")).toBe("<span>c</span>");
  });
});

describe("highlightCodeBlocks", () => {
  test("deduplicates pending blocks, skips unknown languages, and reuses LRU cache", async () => {
    const cache = new CodeHighlightLruCache(16);
    const workerBatches: Array<Array<{ lang: string; text: string }>> = [];

    const first = await highlightCodeBlocks(
      [
        { lang: "rust", text: "let x = 1;" },
        { lang: "rust", text: "let x = 1;" }, // duplicate
        { lang: "not-a-real-lang-xyz", text: "hello" }, // unsupported
      ],
      {
        cache,
        workerBatch: async (pending) => {
          workerBatches.push(pending);
          return pending.map(() => [{ from: 0, to: 3, kind: "keyword" }]);
        },
      },
    );

    expect(workerBatches).toHaveLength(1);
    expect(workerBatches[0]).toEqual([{ lang: "rust", text: "let x = 1;" }]);
    const key = makeCodeHighlightKey("rust", "let x = 1;");
    expect(first[key]).toBe('<span class="cm-hl-keyword">let</span> x = 1;');

    // Second call hits LRU cache with zero worker calls
    const second = await highlightCodeBlocks(
      [{ lang: "rust", text: "let x = 1;" }],
      {
        cache,
        workerBatch: async () => {
          throw new Error("Should have hit LRU cache");
        },
      },
    );
    expect(second[key]).toBe('<span class="cm-hl-keyword">let</span> x = 1;');
  });
});
