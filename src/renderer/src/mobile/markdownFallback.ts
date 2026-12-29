import { isAudioPath, isVideoPath } from "../editors/extensions";
import { resolveMarkdownAssetUrl } from "../editors/media";
import { slugifyHeadingId } from "../notist/documentHost";
import type { RenderedHeading } from "../notist/types";
import {
  parseInlineMarkdownTokens,
  parseMarkdownBlocks,
  renderLatexMathToHtml,
  type MarkdownBlock,
  type MarkdownInlineToken,
  type MarkdownListItem,
} from "../orca/markdown";

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function renderInlineTokens(
  tokens: readonly MarkdownInlineToken[],
  docRelPath: string,
): string {
  let out = "";
  for (const tok of tokens) {
    switch (tok.kind) {
      case "text":
        out += escapeHtml(tok.text);
        break;
      case "code":
        out += `<code>${escapeHtml(tok.text)}</code>`;
        break;
      case "math": {
        const rendered = renderLatexMathToHtml(tok.tex, tok.display);
        out += rendered.html;
        break;
      }
      case "wikilink": {
        const href = escapeHtml(tok.target);
        const label = escapeHtml(tok.label || tok.target);
        out += `<a href="${href}" data-notist-href="${href}">${label}</a>`;
        break;
      }
      case "link": {
        const inner = renderInlineTokens(tok.label, docRelPath);
        const href = escapeHtml(tok.href);
        out += `<a href="${href}" data-notist-href="${href}">${inner}</a>`;
        break;
      }
      case "strong":
        out += `<strong>${renderInlineTokens(tok.children, docRelPath)}</strong>`;
        break;
      case "em":
        out += `<em>${renderInlineTokens(tok.children, docRelPath)}</em>`;
        break;
      case "del":
        out += `<del>${renderInlineTokens(tok.children, docRelPath)}</del>`;
        break;
    }
  }
  return out;
}

function renderInlineText(text: string, docRelPath: string): string {
  // Handle standalone image/video syntax `![alt](src)` before inline markdown tokens
  const imageRe = /!\[([^\]]*)\]\((<[^>\r\n]+>|[^)\s]+)(?:\s+"([^"]*)")?\)/g;
  let lastIdx = 0;
  let result = "";
  let match: RegExpExecArray | null;
  while ((match = imageRe.exec(text)) !== null) {
    if (match.index > lastIdx) {
      result += renderInlineTokens(
        parseInlineMarkdownTokens(text.slice(lastIdx, match.index)),
        docRelPath,
      );
    }
    const rawAlt = match[1] ?? "";
    const alt = escapeHtml(rawAlt);
    const rawSrc = (match[2] ?? "").trim();
    const resolvedSrc = resolveMarkdownAssetUrl(docRelPath, rawSrc) ?? rawSrc;
    const titleAttr = match[3] ? ` title="${escapeHtml(match[3])}"` : "";
    if (isVideoPath(rawSrc)) {
      const ariaAttr = rawAlt ? ` aria-label="${alt}"` : "";
      result += `<video controls preload="metadata" playsinline src="${escapeHtml(resolvedSrc)}"${ariaAttr}${titleAttr}></video>`;
    } else if (isAudioPath(rawSrc)) {
      const ariaAttr = rawAlt ? ` aria-label="${alt}"` : "";
      result += `<audio controls preload="metadata" src="${escapeHtml(resolvedSrc)}"${ariaAttr}${titleAttr}></audio>`;
    } else {
      result += `<img src="${escapeHtml(resolvedSrc)}" alt="${alt}" loading="lazy"${titleAttr} />`;
    }
    lastIdx = match.index + match[0].length;
  }
  if (lastIdx < text.length) {
    result += renderInlineTokens(
      parseInlineMarkdownTokens(text.slice(lastIdx)),
      docRelPath,
    );
  }
  return result;
}

interface FallbackRenderContext {
  docRelPath: string;
  usedIds: Map<string, number>;
  headings: RenderedHeading[];
}

function lineAttrs(startLine?: number, endLine?: number): string {
  if (typeof startLine !== "number" || startLine < 0) return "";
  const end =
    typeof endLine === "number" && endLine >= startLine ? endLine : startLine;
  return ` data-notist-line="${startLine}" data-notist-line-end="${end}"`;
}

function renderListItems(
  items: readonly MarkdownListItem[],
  ctx: FallbackRenderContext,
): string {
  return items
    .map((item) => {
      const checkbox =
        item.checked !== undefined
          ? `<input type="checkbox" disabled${item.checked ? " checked" : ""} /> `
          : "";
      const body = renderInlineText(item.text, ctx.docRelPath);
      const children = item.children?.length
        ? renderBlocks(item.children, ctx)
        : "";
      return `<li${lineAttrs(item.startLine, item.endLine)}>${checkbox}${body}${children}</li>`;
    })
    .join("");
}

function renderBlocks(
  blocks: readonly MarkdownBlock[],
  ctx: FallbackRenderContext,
): string {
  return blocks
    .map((block) => {
      const attrs = lineAttrs(block.startLine, block.endLine);
      switch (block.kind) {
        case "heading": {
          const level = Math.max(1, Math.min(6, block.level));
          const plain = block.text
            .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
            .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
            .replace(/[`*_~]/g, "")
            .trim();
          const baseId =
            slugifyHeadingId(plain) || `section-${ctx.headings.length + 1}`;
          const count = ctx.usedIds.get(baseId) ?? 0;
          ctx.usedIds.set(baseId, count + 1);
          const id = count === 0 ? baseId : `${baseId}-${count}`;
          ctx.headings.push({
            level,
            id,
            text: plain || block.text,
          });
          return `<h${level} id="${escapeHtml(id)}"${attrs}>${renderInlineText(block.text, ctx.docRelPath)}</h${level}>`;
        }
        case "paragraph":
          return `<p${attrs}>${renderInlineText(block.text, ctx.docRelPath)}</p>`;
        case "code": {
          const langAttr = block.lang
            ? ` class="language-${escapeHtml(block.lang)}"`
            : "";
          return `<pre${attrs}><code${langAttr}>${escapeHtml(block.text)}</code></pre>`;
        }
        case "math": {
          const rendered = renderLatexMathToHtml(block.tex, true);
          return `<div class="katex-display"${attrs}>${rendered.html}</div>`;
        }
        case "blockquote":
          return `<blockquote${attrs}>${renderBlocks(block.blocks, ctx)}</blockquote>`;
        case "list": {
          const tag = block.ordered ? "ol" : "ul";
          const startAttr =
            block.ordered && block.start !== 1 ? ` start="${block.start}"` : "";
          return `<${tag}${startAttr}${attrs}>${renderListItems(block.items, ctx)}</${tag}>`;
        }
        case "table": {
          const headCells = block.headers
            .map((cell, i) => {
              const align = block.alignments[i];
              const style = align ? ` style="text-align:${align}"` : "";
              return `<th${style}>${renderInlineText(cell, ctx.docRelPath)}</th>`;
            })
            .join("");
          const bodyRows = block.rows
            .map((row, rowIdx) => {
              const rowLine =
                typeof block.startLine === "number"
                  ? block.startLine + 2 + rowIdx
                  : undefined;
              const cells = block.headers
                .map((_, i) => {
                  const align = block.alignments[i];
                  const style = align ? ` style="text-align:${align}"` : "";
                  return `<td${style}>${renderInlineText(row[i] ?? "", ctx.docRelPath)}</td>`;
                })
                .join("");
              return `<tr${lineAttrs(rowLine, rowLine)}>${cells}</tr>`;
            })
            .join("");
          return `<table${attrs}><thead><tr>${headCells}</tr></thead><tbody>${bodyRows}</tbody></table>`;
        }
        case "hr":
          return `<hr${attrs} />`;
      }
    })
    .join("\n");
}

/**
 * Strips YAML frontmatter (`--- ... ---`) at the top of a Markdown file
 * and returns the remaining body plus its 0-based line offset in the original source.
 */
function stripFrontmatterWithOffset(source: string): {
  body: string;
  lineOffset: number;
} {
  const match = /^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/.exec(source);
  if (!match) return { body: source, lineOffset: 0 };
  const stripped = match[0];
  const lineOffset = (stripped.match(/\n/g) ?? []).length;
  return { body: source.slice(stripped.length), lineOffset };
}

/**
 * Renders Markdown/Notist source into clean HTML using `orca/markdown.ts`
 * (GFM tables, lists, code fences, Mermaid, and KaTeX math) as a graceful
 * fallback whenever `notist` LSP rendering is unavailable or fails.
 */
export function renderMarkdownFallbackDocument(
  source: string,
  docRelPath: string,
): { html: string; headings: RenderedHeading[] } {
  const ctx: FallbackRenderContext = {
    docRelPath,
    usedIds: new Map(),
    headings: [],
  };
  const { body, lineOffset } = stripFrontmatterWithOffset(source);
  const blocks = parseMarkdownBlocks(body, lineOffset);
  const html = renderBlocks(blocks, ctx);
  return { html, headings: ctx.headings };
}
