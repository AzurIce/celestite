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

export function injectionsFor(
  tree: Tree,
  query: Query,
  language: LanguageId,
  ranges: readonly Span[],
  viewport: Span,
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
    const content = nodes.flatMap(({ node }) =>
      contentRanges(node, includeChildren, props?.["injection.offset"]).flatMap(
        (part) => inRanges(part, ranges),
      ),
    );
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
