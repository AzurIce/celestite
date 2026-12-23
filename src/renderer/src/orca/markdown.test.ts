import { describe, expect, test } from "bun:test";
import { isMermaidInfoString } from "../editors/cm/mermaidBlocks";
import { parseInlineCodePathReference } from "./contextBuilder";
import {
  parseInlineMarkdownTokens,
  parseMarkdownBlocks,
  renderLatexMathToHtml,
  type MarkdownInlineToken,
} from "./markdown";
import {
  activateOrcaNotistLink,
  classifyOrcaNotistLink,
} from "./notistRenderer";

function collectTokensOfKind<K extends MarkdownInlineToken["kind"]>(
  tokens: readonly MarkdownInlineToken[],
  kind: K,
): Array<Extract<MarkdownInlineToken, { kind: K }>> {
  const out: Array<Extract<MarkdownInlineToken, { kind: K }>> = [];
  const walk = (list: readonly MarkdownInlineToken[]) => {
    for (const tok of list) {
      if (tok.kind === kind) {
        out.push(tok as Extract<MarkdownInlineToken, { kind: K }>);
      }
      if (tok.kind === "strong" || tok.kind === "em" || tok.kind === "del") {
        walk(tok.children);
      } else if (tok.kind === "link") {
        walk(tok.label);
      }
    }
  };
  walk(tokens);
  return out;
}

describe("Layer-1 LaTeX math parsing & KaTeX rendering", () => {
  test("parses and renders real-world high-difficulty inline LaTeX formulas cleanly via KaTeX", () => {
    const formulas = [
      "\\psi",
      "\\mathbf{p}_{\\text{cond}} \\in \\Delta^9",
      "(\\tilde{q}_1, \\tilde{q}_2, \\tilde{q}_3)",
      "\\tilde{q}_{\\text{target}}",
      "s_t",
      "\\phi(s_t,\\psi)",
      "o_t \\to \\hat{s}_t",
    ];

    const sentence = `观察状态 $s_t$ 与策略参数 $\\psi$，条件分布 $\\mathbf{p}_{\\text{cond}} \\in \\Delta^9$，目标分位 $(\\tilde{q}_1, \\tilde{q}_2, \\tilde{q}_3)$ 及 $\\tilde{q}_{\\text{target}}$，特征 $\\phi(s_t,\\psi)$ 满足 $o_t \\to \\hat{s}_t$。`;
    const tokens = parseInlineMarkdownTokens(sentence);
    const mathTokens = collectTokensOfKind(tokens, "math");

    expect(mathTokens).toHaveLength(formulas.length);
    for (const tok of mathTokens) {
      expect(tok.display).toBe(false);
      const rendered = renderLatexMathToHtml(tok.tex, false);
      expect(rendered.hasError).toBe(false);
      expect(rendered.html).toContain("katex");
      expect(rendered.html).toContain("<math");
    }

    // Verify exact formula extraction order
    expect(mathTokens.map((m) => m.tex)).toEqual([
      "s_t",
      "\\psi",
      "\\mathbf{p}_{\\text{cond}} \\in \\Delta^9",
      "(\\tilde{q}_1, \\tilde{q}_2, \\tilde{q}_3)",
      "\\tilde{q}_{\\text{target}}",
      "\\phi(s_t,\\psi)",
      "o_t \\to \\hat{s}_t",
    ]);
  });

  test("supports \\(...\\) inline math and $$...$$ / \\[...\\] single & multi-line block math including aligned", () => {
    const inlineParen = parseInlineMarkdownTokens(
      "Inline \\(\\mathbf{p}_{\\text{cond}} \\in \\Delta^9\\) and \\(o_t \\to \\hat{s}_t\\).",
    );
    const parenMath = collectTokensOfKind(inlineParen, "math");
    expect(parenMath).toHaveLength(2);
    expect(parenMath[0]).toEqual({
      kind: "math",
      tex: "\\mathbf{p}_{\\text{cond}} \\in \\Delta^9",
      display: false,
    });
    expect(parenMath[1]).toEqual({
      kind: "math",
      tex: "o_t \\to \\hat{s}_t",
      display: false,
    });

    const md = [
      "Derivation:",
      "$$",
      "\\begin{aligned}",
      "\\hat{s}_t &= f_\\theta(o_t, \\psi) \\\\",
      "\\mathbf{p}_{\\text{cond}} &= \\operatorname{softmax}(\\phi(s_t, \\psi)) \\in \\Delta^9",
      "\\end{aligned}",
      "$$",
      "",
      "Single line block:",
      "$$E = mc^2$$",
      "",
      "\\[",
      "\\tilde{q}_{\\text{target}} = \\frac{1}{3}(\\tilde{q}_1 + \\tilde{q}_2 + \\tilde{q}_3)",
      "\\]",
    ].join("\n");

    const blocks = parseMarkdownBlocks(md);
    const mathBlocks = blocks.filter((b) => b.kind === "math");
    expect(mathBlocks).toHaveLength(3);

    for (const block of mathBlocks) {
      if (block.kind !== "math") continue;
      const rendered = renderLatexMathToHtml(block.tex, true);
      expect(rendered.hasError).toBe(false);
      expect(rendered.html).toContain("katex-display");
    }
  });

  test("never misclassifies currency ranges, shell variables, escaped $, or code spans/blocks as math", () => {
    const safeProseCases = [
      "Budget is $20 ~ $50 per month.",
      "Compact range $20~$50 and $20-$50 or ($50/$60).",
      "Total cost is $10, or $20.",
      "Check $HOME and $PATH in your shell.",
      "Path $HOME/$PATH and $FOO:$BAR should stay plain text.",
      "Escaped \\$x\\$ should render literally.",
      "Inline code `$\\psi$` and ``$s_t$`` must stay code.",
      "Identifier foo_bar_baz should not be italicized.",
    ];

    for (const sample of safeProseCases) {
      const tokens = parseInlineMarkdownTokens(sample);
      const mathTokens = collectTokensOfKind(tokens, "math");
      expect(mathTokens).toEqual([]);
    }

    // Verify fenced code blocks never become math blocks
    const codeMd = [
      "```bash",
      "echo $HOME",
      "price=$20",
      "$$",
      "\\psi",
      "$$",
      "```",
    ].join("\n");
    const blocks = parseMarkdownBlocks(codeMd);
    expect(blocks).toHaveLength(1);
    expect(blocks[0]?.kind).toBe("code");
  });

  test("degrades malformed LaTeX gracefully via throwOnError: false without crashing", () => {
    const malformed = ["\\invalidcommand{", "\\frac{1}{", "\\begin{aligned} x"];
    for (const bad of malformed) {
      const rendered = renderLatexMathToHtml(bad, false);
      expect(rendered.hasError).toBe(true);
      expect(rendered.html.length).toBeGreaterThan(0);
      expect(rendered.html).toContain("katex-error");
    }
  });
});

describe("Layer-1 GFM Markdown, nested lists, tables with math, Mermaid, and link interception", () => {
  test("parses nested lists, task checkboxes, blockquotes, and GFM tables containing math pipes", () => {
    const md = [
      "# Heading with $\\psi$",
      "",
      "- Top item **bold $\\phi(s_t,\\psi)$**",
      "  - Nested bullet with ~~strike~~ and *italic*",
      "  - [x] Done task",
      "- Second top item",
      "",
      "> Quote line with `notes/arch.md:42`",
      ">",
      "> - Quoted list item",
      "",
      "| Norm | Formula |",
      "| :--- | :---: |",
      "| L1 | $|x| + |y|$ |",
      "| L2 | $\\|v\\|_2$ |",
      "",
      "```mermaid",
      "flowchart LR",
      "  A[Input] --> B[Output]",
      "```",
    ].join("\n");

    const blocks = parseMarkdownBlocks(md);
    expect(blocks.map((b) => b.kind)).toEqual([
      "heading",
      "list",
      "blockquote",
      "table",
      "code",
    ]);

    // Nested list check
    const listBlock = blocks[1];
    expect(listBlock?.kind).toBe("list");
    if (listBlock?.kind === "list") {
      expect(listBlock.items).toHaveLength(2);
      expect(listBlock.items[0]?.children?.[0]?.kind).toBe("list");
      const childList = listBlock.items[0]?.children?.[0];
      if (childList?.kind === "list") {
        expect(childList.items).toHaveLength(2);
        expect(childList.items[1]?.checked).toBe(true);
      }
    }

    // Table with `$|x| + |y|$` stays 2 columns instead of splitting on math pipes
    const tableBlock = blocks[3];
    expect(tableBlock?.kind).toBe("table");
    if (tableBlock?.kind === "table") {
      expect(tableBlock.headers).toEqual(["Norm", "Formula"]);
      expect(tableBlock.rows).toEqual([
        ["L1", "$|x| + |y|$"],
        ["L2", "$\\|v\\|_2$"],
      ]);
      const cellTokens = parseInlineMarkdownTokens(tableBlock.rows[0]![1]!);
      expect(collectTokensOfKind(cellTokens, "math")).toEqual([
        { kind: "math", tex: "|x| + |y|", display: false },
      ]);
    }

    // Mermaid code block detection
    const codeBlock = blocks[4];
    expect(codeBlock?.kind).toBe("code");
    if (codeBlock?.kind === "code") {
      expect(isMermaidInfoString(codeBlock.lang)).toBe(true);
    }
  });

  test("parses wikilinks, markdown links, and inline code path references and routes clicks cleanly", async () => {
    const tokens = parseInlineMarkdownTokens(
      "See [[notes/design|Design Doc]], [Arch](notes/arch.md:42), [File](file:///vault/spec.md#L12), [Docs](https://example.com/a_(b)), and `src/main/index.ts:10`.",
    );

    const wikilinks = collectTokensOfKind(tokens, "wikilink");
    expect(wikilinks).toEqual([
      { kind: "wikilink", target: "notes/design", label: "Design Doc" },
    ]);

    const links = collectTokensOfKind(tokens, "link");
    expect(links.map((l) => l.href)).toEqual([
      "notes/arch.md:42",
      "file:///vault/spec.md#L12",
      "https://example.com/a_(b)",
    ]);

    const codes = collectTokensOfKind(tokens, "code");
    expect(codes).toEqual([{ kind: "code", text: "src/main/index.ts:10" }]);
    expect(
      parseInlineCodePathReference("src/main/index.ts:10", "/vault"),
    ).toEqual({
      label: "index.ts:10",
      relPath: "src/main/index.ts",
      line: 10,
      character: 1,
    });

    const openedRefs: string[] = [];
    const openedEditorLinks: string[] = [];
    const openedExternal: string[] = [];

    // Wikilink -> editor link
    const rWiki = await activateOrcaNotistLink("notes/design", {
      vaultRoot: "/vault",
      onOpenReference: (ref) => openedRefs.push(ref.relPath ?? ""),
      onOpenEditorLink: async (target) => {
        openedEditorLinks.push(target);
        return true;
      },
      onOpenExternalUrl: (href) => openedExternal.push(href),
    });
    expect(rWiki).toBe("editor-link");
    expect(openedEditorLinks).toEqual(["notes/design"]);

    // path:line -> reference
    const rLine = await activateOrcaNotistLink("notes/arch.md:42", {
      vaultRoot: "/vault",
      onOpenReference: (ref) => openedRefs.push(`${ref.relPath}:${ref.line}`),
      onOpenExternalUrl: (href) => openedExternal.push(href),
    });
    expect(rLine).toBe("reference");

    // file:// Vault link -> reference
    expect(
      classifyOrcaNotistLink("file:///vault/spec.md#L12", "/vault").kind,
    ).toBe("reference");
    const rFile = await activateOrcaNotistLink("file:///vault/spec.md#L12", {
      vaultRoot: "/vault",
      onOpenReference: (ref) => openedRefs.push(`${ref.relPath}:${ref.line}`),
    });
    expect(rFile).toBe("reference");
    expect(openedRefs).toEqual(["notes/arch.md:42", "spec.md:12"]);

    // https external -> external handler
    const rExt = await activateOrcaNotistLink("https://example.com/a_(b)", {
      vaultRoot: "/vault",
      onOpenReference: () => {},
      onOpenExternalUrl: (href) => openedExternal.push(href),
    });
    expect(rExt).toBe("external");
    expect(openedExternal).toEqual(["https://example.com/a_(b)"]);
  });
});
