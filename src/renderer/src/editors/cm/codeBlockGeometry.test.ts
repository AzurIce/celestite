import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const CM_DIR = resolve(import.meta.dir);
const RENDERER_DIR = resolve(import.meta.dir, "../../..");
const WORKBENCH_DIR = resolve(import.meta.dir, "../../workbench");
const STYLES_DIR = resolve(import.meta.dir, "../../styles");

function readSource(path: string): string {
  return readFileSync(path, "utf8");
}

function extractThemeBlock(source: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`"${escaped}"\\s*:\\s*\\{([\\s\\S]*?)\\n\\s*\\},`);
  const match = re.exec(source);
  if (!match) {
    throw new Error(`Selector "${selector}" not found`);
  }
  return match[1];
}

describe("CodeMirror block widget & fenced code block geometry invariants", () => {
  test("block widget roots and source lines avoid vertical margins that skew CM6 posAtCoords", () => {
    const tableSrc = readSource(resolve(CM_DIR, "tablePreview.ts"));
    const notistSrc = readSource(resolve(CM_DIR, "notistPreview.ts"));
    const mermaidSrc = readSource(resolve(CM_DIR, "mermaidPreview.ts"));

    const zeroMarginSelectors: Array<[string, string]> = [
      [tableSrc, ".cm-md-table-block"],
      [tableSrc, ".cm-md-table-card"],
      [tableSrc, ".cm-md-table-source-header-wrap"],
      [tableSrc, ".cm-md-table-source-header"],
      [tableSrc, ".cm-md-table-source-tray-wrap"],
      [tableSrc, ".cm-md-table-source-tray"],
      [notistSrc, ".cm-notist-block-wrap"],
      [notistSrc, ".cm-notist-block-widget"],
      [notistSrc, ".cm-notist-widget-error-wrap"],
      [notistSrc, ".cm-notist-widget-error-block"],
      [notistSrc, ".cm-notist-preview-tray-wrap"],
      [notistSrc, ".cm-notist-preview-tray"],
      [notistSrc, ".cm-notist-widget-source-start"],
      [notistSrc, ".cm-notist-widget-source-standalone"],
      [mermaidSrc, ".cm-md-mermaid-block-wrap"],
      [mermaidSrc, ".cm-md-mermaid-block"],
      [mermaidSrc, ".cm-md-mermaid-error-wrap"],
      [mermaidSrc, ".cm-md-mermaid-error"],
      [mermaidSrc, ".cm-md-mermaid-tray-wrap"],
      [mermaidSrc, ".cm-md-mermaid-tray"],
      [mermaidSrc, ".cm-md-mermaid-source-start"],
    ];

    for (const [src, selector] of zeroMarginSelectors) {
      const body = extractThemeBlock(src, selector);
      expect(body).not.toMatch(
        /margin(?:Top|Bottom)\s*:\s*"(?!0(?:px)?(?:\s*!important)?")/,
      );
      expect(body).not.toMatch(/margin\s*:\s*"(?!0(?:\s+0)*")/);
    }
  });

  test("fenced code block lines enforce text cursor and LSP modifier state clears on blur/mousemove", () => {
    const mdSrc = readSource(resolve(CM_DIR, "markdownPreview.ts"));
    const notistSrc = readSource(resolve(CM_DIR, "notistPreview.ts"));
    const lspSrc = readSource(resolve(CM_DIR, "lspExtension.ts"));

    expect(extractThemeBlock(mdSrc, ".cm-md-codeblock")).toContain(
      'cursor: "text"',
    );
    expect(extractThemeBlock(notistSrc, ".cm-notist-codeblock")).toContain(
      'cursor: "text"',
    );
    expect(lspSrc).toContain(
      'window.addEventListener("blur", this.onWindowBlur)',
    );
    expect(lspSrc).toContain(
      'window.addEventListener("keyup", this.onWindowKeyUp)',
    );
    expect(lspSrc).toContain("mousemove(event, view)");
  });

  test("inline Notist widgets flow inline while preserving block image layout", () => {
    const notistSrc = readSource(resolve(CM_DIR, "notistPreview.ts"));

    const inlineWidgetBlock = extractThemeBlock(
      notistSrc,
      ".cm-notist-inline-widget",
    );
    expect(inlineWidgetBlock).toContain('display: "inline"');
    expect(inlineWidgetBlock).not.toContain('display: "inline-block"');

    const inlineImageBlock = extractThemeBlock(
      notistSrc,
      ".cm-notist-inline-widget img",
    );
    expect(inlineImageBlock).toContain('display: "block"');
    expect(inlineImageBlock).toContain('maxWidth: "100%"');
    expect(inlineImageBlock).toContain('height: "auto"');
  });

  test("renderer CSP script-src permits unsafe-eval and wasm-unsafe-eval for typst.ts", () => {
    const indexHtml = readSource(resolve(RENDERER_DIR, "index.html"));
    const cspMatch = indexHtml.match(
      /http-equiv="Content-Security-Policy"[\s\S]*?content="([^"]+)"/,
    );
    expect(cspMatch).not.toBeNull();
    const directives = cspMatch![1].split(";").map((part) => part.trim());
    const scriptSrc = directives.find((part) => part.startsWith("script-src "));
    expect(scriptSrc).toBeDefined();
    const tokens = scriptSrc!.split(/\s+/);
    expect(tokens).toContain("'unsafe-eval'");
    expect(tokens).toContain("'wasm-unsafe-eval'");
  });
});

describe("TabBar dirty dot and close button exclusivity", () => {
  test("TabBar applies is-dirty class and CSS hides close button on unhovered dirty tabs", () => {
    const tabBarSrc = readSource(resolve(WORKBENCH_DIR, "TabBar.tsx"));
    const cssSrc = readSource(resolve(STYLES_DIR, "shell.css"));

    expect(tabBarSrc).toContain('"is-dirty": dirty()');
    expect(cssSrc).toContain(".tab-item.is-active:not(.is-dirty) .tab-close");
    expect(cssSrc).not.toMatch(/\.tab-item\.is-active\s+\.tab-close\s*\{/);
    expect(cssSrc).toContain(".tab-item:hover .tab-dirty-dot");
  });
});
