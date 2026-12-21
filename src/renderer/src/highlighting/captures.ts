import type { Query, QueryCapture, Tree } from "web-tree-sitter";
import { queryBounds, intersection, inRanges, type Span } from "./ranges";
import type { Grammar } from "./grammars";
import { tokenKind, type Highlight } from "./tokens";

// web-tree-sitter exposes #is? / #is-not? as properties. Resolve "local"
// against the grammar's scope, definition and reference captures. Definitions
// can be above the viewport, even when only a single line is visible.
function filterLocalPredicates(
  tree: Tree,
  query: Query,
  captures: QueryCapture[],
) {
  const targets = new Set<number>();
  let to = 0;
  for (const { node, refutedProperties, assertedProperties } of captures) {
    if (
      (refutedProperties && "local" in refutedProperties) ||
      (assertedProperties && "local" in assertedProperties)
    ) {
      targets.add(node.id);
      to = Math.max(to, node.endIndex);
    }
  }
  if (!targets.size) return captures;

  const local = new Set<number>();
  const scopes = [{ end: Infinity, names: new Set<string>() }];
  for (const { name, node } of query.captures(
    tree.rootNode,
    queryBounds({ from: 0, to }),
  )) {
    while (scopes[scopes.length - 1].end <= node.startIndex) scopes.pop();
    if (name === "local.scope") {
      scopes.push({ end: node.endIndex, names: new Set() });
    } else if (name === "local.definition") {
      scopes[scopes.length - 1].names.add(node.text);
      if (targets.has(node.id)) local.add(node.id);
    } else if (name === "local.reference" && targets.has(node.id)) {
      const text = node.text;
      if (scopes.some((scope) => scope.names.has(text))) local.add(node.id);
    }
  }
  return captures.filter(({ node, refutedProperties, assertedProperties }) => {
    if (refutedProperties && "local" in refutedProperties)
      return !local.has(node.id);
    if (assertedProperties && "local" in assertedProperties)
      return local.has(node.id);
    return true;
  });
}

// Generic @variable / @property captures may share a node with @function,
// @type or @variable.parameter. Preserve nested markup but resolve ties.
function priority({ kind }: Highlight) {
  return kind === "variable" || kind === "plain"
    ? 0
    : kind === "property" || kind === "string"
      ? 1
      : 2;
}

export function compareHighlights(a: Highlight, b: Highlight) {
  return a.from - b.from || b.to - a.to;
}

// Resolve generic captures before clipping. Otherwise unrelated nested marks
// (a fence, its content and the first keyword) can collapse to the same range.
export function highlightsFor(
  tree: Tree,
  grammar: Grammar,
  ranges: Span[],
  viewport: Span,
) {
  let captures = grammar.highlights.captures(
    tree.rootNode,
    queryBounds(viewport),
  );
  if (grammar.locals)
    captures = filterLocalPredicates(tree, grammar.locals, captures);
  const tokens: Highlight[] = [];
  for (const { name, node, setProperties } of captures) {
    if (setProperties?.ancestor) {
      let parent = node.parent;
      while (parent && parent.type !== setProperties.ancestor)
        parent = parent.parent;
      if (!parent) continue;
    }
    // The inline parser can recover a nested Notist #[...] body as a
    // shortcut link. Only an adjacent hash makes it a markup opener.
    if (grammar.id === "notist_markdown_inline" && node.type === "link_text") {
      const link = node.parent;
      if (link?.type === "shortcut_link") {
        const prefix = link.previousSibling;
        if (prefix?.type === "#" && prefix.endIndex === link.startIndex)
          continue;
      }
    }
    const kind = tokenKind(name);
    if (kind) tokens.push({ from: node.startIndex, to: node.endIndex, kind });
  }
  tokens.sort((a, b) => compareHighlights(a, b) || priority(a) - priority(b));
  const highlights: Highlight[] = [];
  let nameEnd = 0;
  for (const [i, token] of tokens.entries()) {
    const next = tokens[i + 1];
    if (next && compareHighlights(token, next) === 0) continue;
    // A qualified name (e.g. ui.greet in .not) has a specific capture on
    // the whole path as well as generic identifiers for its components.
    if (token.kind === "variable" && token.to <= nameEnd) continue;
    if (token.kind === "function" || token.kind === "type")
      nameEnd = Math.max(nameEnd, token.to);
    const span = intersection(token, viewport);
    if (!span) continue;
    for (const part of inRanges(span, ranges))
      highlights.push({ ...part, kind: token.kind });
  }
  return highlights;
}
