import type { Text } from "@codemirror/state";
import type { Node, Query, Tree } from "web-tree-sitter";
import {
  languageForInjection,
  type LanguageId,
} from "../../../shared/languages";

import { inRanges, queryBounds, type Span } from "./ranges";

export interface Injection {
  language: LanguageId;
  ranges: Span[];
}

// Markdown emits a zero-width block_continuation for every line of a normal
// fence. Only quotes and lists can give those children a non-empty prefix.
function isTopLevelFence(node: Node) {
  if (node.type !== "code_fence_content") return false;
  let parent = node.parent?.parent;
  while (parent?.type === "section") parent = parent.parent;
  return parent?.type === "document";
}

// Children belong to the outer grammar unless the query opts in. For example,
// a blockquote's "> " prefixes must not become part of the injected program.
function contentRanges(
  node: Node,
  includeChildren: boolean,
  offset?: string | null,
): Span[] {
  const [start, finish] = offset ? offset.split(" ").map(Number) : [0, 0];
  let from = node.startIndex + start;
  const end = node.endIndex + finish;
  const ranges: Span[] = [];
  if (!includeChildren && node.namedChildCount && !isTopLevelFence(node)) {
    for (const child of node.namedChildren) {
      if (!child || child.endIndex <= child.startIndex) continue;
      if (child.startIndex >= end) break;
      if (from < child.startIndex) ranges.push({ from, to: child.startIndex });
      from = Math.max(from, child.endIndex);
    }
  }
  if (from < end) ranges.push({ from, to: end });
  return ranges;
}

// Notist strips the minimum common leading indentation of `[...]` block content
// before parsing it as Markdown (`dedent_block_literal` in notist-core). Mirror
// that dedent via disjoint included ranges so nested 4+ space indented blocks
// (e.g. `#storyboard[ #beat[ #scene[...] ] ]` or `.not` block literals) are not
// misparsed as CommonMark indented code blocks.
function dedentBlockRanges(spans: readonly Span[], doc: Text): Span[] {
  if (!spans.length) return [];

  const lines: Span[][] = [[]];
  for (const span of spans) {
    const text = doc.sliceString(span.from, span.to);
    let offset = 0;
    while (offset < text.length) {
      const nl = text.indexOf("\n", offset);
      if (nl === -1) {
        lines[lines.length - 1].push({
          from: span.from + offset,
          to: span.to,
        });
        break;
      }
      lines[lines.length - 1].push({
        from: span.from + offset,
        to: span.from + nl + 1,
      });
      lines.push([]);
      offset = nl + 1;
    }
  }

  let minIndent = Infinity;
  for (const segs of lines) {
    if (!segs.length) continue;
    let indent = 0;
    let sawContent = false;
    let countingIndent = true;
    for (const seg of segs) {
      const text = doc.sliceString(seg.from, seg.to);
      for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (ch === "\r" || ch === "\n") break;
        if (countingIndent && (ch === " " || ch === "\t")) {
          indent++;
        } else {
          countingIndent = false;
          if (ch !== " " && ch !== "\t") {
            sawContent = true;
            break;
          }
        }
      }
      if (sawContent) break;
    }
    if (sawContent) {
      minIndent = Math.min(minIndent, indent);
      if (minIndent === 0) break;
    }
  }

  if (minIndent === 0 || minIndent === Infinity) return [...spans];

  const dedented: Span[] = [];
  for (const segs of lines) {
    if (!segs.length) continue;
    let remaining = minIndent;
    for (const seg of segs) {
      let from = seg.from;
      if (remaining > 0) {
        const text = doc.sliceString(seg.from, seg.to);
        let skip = 0;
        while (
          skip < text.length &&
          remaining > 0 &&
          (text[skip] === " " || text[skip] === "\t")
        ) {
          skip++;
          remaining--;
        }
        from += skip;
        if (skip < text.length) remaining = 0;
      }
      if (from >= seg.to) continue;
      const prev = dedented.at(-1);
      if (prev && prev.to === from) prev.to = seg.to;
      else dedented.push({ from, to: seg.to });
    }
  }

  return dedented;
}

export function injectionsFor(
  tree: Tree,
  query: Query,
  language: LanguageId,
  ranges: readonly Span[],
  viewport: Span,
  doc?: Text,
): Injection[] {
  const injections: Injection[] = [];
  const combined = new Map<string, Injection>();
  const byNode = new Map<number, Injection>();
  const matches = query.matches(tree.rootNode, queryBounds(viewport));
  for (const { captures, setProperties: props, patternIndex } of matches) {
    const name =
      props?.["injection.language"] ??
      captures.find((c) => c.name === "injection.language")?.node.text;
    const id = name
      ? languageForInjection(name)
      : props && "injection.self" in props
        ? language
        : undefined;
    if (!id) continue;
    const includeChildren = !!props && "injection.include-children" in props;
    const nodes = captures.filter((c) => c.name === "injection.content");
    // A host can supply a default plus a more specific rule for one node.
    // Prefer the explicit language (e.g. <script lang="ts">) in either order.
    const single =
      nodes.length === 1 && !(props && "injection.combined" in props)
        ? nodes[0].node.id
        : undefined;
    const existing = single === undefined ? undefined : byNode.get(single);
    if (existing) {
      if (captures.some((c) => c.name === "injection.language"))
        existing.language = id;
      continue;
    }
    const rawContent = nodes.flatMap(({ node }) =>
      contentRanges(node, includeChildren, props?.["injection.offset"]).flatMap(
        (part) => inRanges(part, ranges),
      ),
    );
    const content =
      doc &&
      id === "notist_markdown" &&
      nodes.length === 1 &&
      nodes[0].node.type === "markdown_block_content"
        ? dedentBlockRanges(rawContent, doc)
        : rawContent;
    if (!content.length) continue;
    if (props && "injection.combined" in props) {
      // Combine the fragments on either side of a template interpolation,
      // without letting separate tagged templates affect each other's syntax.
      const key = patternIndex + ":" + id + ":" + nodes[0].node.parent?.id;
      const existing = combined.get(key);
      if (existing) {
        existing.ranges.push(...content);
        continue;
      }
      const injection = { language: id, ranges: content };
      combined.set(key, injection);
      injections.push(injection);
      continue;
    }
    const injection = { language: id, ranges: content };
    if (single !== undefined) byNode.set(single, injection);
    injections.push(injection);
  }
  return injections;
}
