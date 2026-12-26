import { ChangeSet, Text } from "@codemirror/state";
import { Edit, type Tree, type Point } from "web-tree-sitter";
import type { LanguageId } from "../../../shared/languages";
import { loadGrammar, type Grammar } from "./grammars";
import { inRanges, type Span } from "./ranges";
import { injectionsFor } from "./injections";
import type { Highlight } from "./tokens";
import { highlightsFor, compareHighlights } from "./captures";

interface Layer {
  language: LanguageId;
  ranges: Span[];
  tree: Tree;
  dirty: boolean;
}

function pointAt(doc: Text, index: number): Point {
  const line = doc.lineAt(index);
  return { row: line.number - 1, column: index - line.from };
}

// Both web-tree-sitter and CodeMirror use UTF-16. Apply edits right to left
// so each start and old end still refer to the original document.
function treeEdits(doc: Text, changes: ChangeSet) {
  const edits: Edit[] = [];
  changes.iterChanges((from, to, _newFrom, _newTo, inserted) => {
    const start = pointAt(doc, from);
    edits.push(
      new Edit({
        startIndex: from,
        oldEndIndex: to,
        newEndIndex: from + inserted.length,
        startPosition: start,
        oldEndPosition: pointAt(doc, to),
        newEndPosition: {
          row: start.row + inserted.lines - 1,
          column:
            inserted.lines === 1
              ? start.column + inserted.length
              : inserted.line(inserted.lines).length,
        },
      }),
    );
  });
  return edits.reverse();
}

function keyOf(language: LanguageId, ranges: readonly Span[]) {
  return ranges.length
    ? language + ":" + ranges[0].from + ":" + ranges[ranges.length - 1].to
    : language;
}

function sameRanges(a: Span[], b: Span[]) {
  return (
    a.length === b.length &&
    a.every((r, i) => r.from === b[i].from && r.to === b[i].to)
  );
}

/** One editor view owns its root tree and the injected trees in its viewport. */
export class SyntaxDocument {
  private layers = new Map<string, Layer>();
  private disposed = false;
  private read = (index: number) => {
    // Markdown scanners need an end-of-line to close the last fence. Supply
    // a virtual line break without changing the editor's text or coordinates.
    if (
      index === this.doc.length &&
      (this.language === "markdown" || this.language === "notist_markdown")
    )
      return "\n";
    if (index >= this.doc.length) return undefined;
    return this.doc.sliceString(index, Math.min(index + 4096, this.doc.length));
  };

  constructor(
    private readonly language: LanguageId,
    private doc: Text,
  ) {}

  apply(changes: ChangeSet) {
    if (changes.empty) return;
    const edits = treeEdits(this.doc, changes);
    const next = new Map<string, Layer>();
    for (const layer of this.layers.values()) {
      const ranges = layer.ranges;
      layer.dirty ||=
        !ranges.length ||
        !!changes.touchesRange(ranges[0].from, ranges[ranges.length - 1].to);
      // The inline scanners use lookahead past an emphasis delimiter. Reusing
      // a changed tree can miss a new pairing after an adjacent punctuation
      // edit. Invalidate only the affected paragraph or cell.
      const changedInline =
        layer.dirty &&
        (layer.language === "notist_markdown_inline" ||
          layer.language === "markdown_inline");
      // Error recovery for incomplete code may depend on where an included
      // range starts. A moved, broken fragment needs a fresh recovery pass.
      const movedError =
        ranges.length &&
        changes.mapPos(ranges[0].from, -1) !== ranges[0].from &&
        layer.tree.rootNode.hasError;
      if (changedInline || movedError) {
        layer.tree.delete();
        continue;
      }
      for (const edit of edits) layer.tree.edit(edit);
      layer.ranges = ranges.map(({ from, to }) => ({
        from: changes.mapPos(from, -1),
        to: changes.mapPos(to, 1),
      }));
      const key = keyOf(layer.language, layer.ranges);
      next.get(key)?.tree.delete();
      next.set(key, layer);
    }
    this.layers = next;
    this.doc = changes.apply(this.doc);
  }

  private parse(
    grammar: Grammar,
    language: LanguageId,
    ranges: Span[],
    key: string,
  ) {
    const previous = this.layers.get(key);
    if (previous && !previous.dirty && sameRanges(previous.ranges, ranges))
      return previous.tree;
    const includedRanges = ranges.map(({ from, to }) => ({
      startIndex: from,
      endIndex: to,
      startPosition: pointAt(this.doc, from),
      endPosition: pointAt(this.doc, to),
    }));
    const tree = grammar.parser.parse(this.read, previous?.tree, {
      includedRanges,
    });
    if (!tree) {
      grammar.parser.reset();
      throw new Error("Could not parse " + language);
    }
    previous?.tree.delete();
    this.layers.set(key, { language, ranges, tree, dirty: false });
    return tree;
  }

  async highlight(viewports: readonly Span[]): Promise<Highlight[]> {
    const active = new Map<string, Span>();
    const failed = new Set<LanguageId>();
    const tokens: Highlight[] = [];
    const visit = async (
      language: LanguageId,
      ranges: Span[],
      viewport: Span,
      depth: number,
    ) => {
      const key = keyOf(language, ranges);
      // A grammar may inject itself. Stop cycles and pathological nesting.
      if (
        this.disposed ||
        active.get(key) === viewport ||
        depth > 24 ||
        (depth > 0 && failed.has(language))
      )
        return;
      active.set(key, viewport);
      try {
        const grammar = await loadGrammar(language);
        if (this.disposed) return;
        const tree = this.parse(grammar, language, ranges, key);
        for (const token of highlightsFor(tree, grammar, ranges, viewport))
          tokens.push(token);
        if (!grammar.injections) return;
        for (const child of injectionsFor(
          tree,
          grammar.injections,
          language,
          ranges,
          viewport,
          this.doc,
        )) {
          if (this.disposed) return;
          const included = child.ranges.filter((r) => r.from < this.doc.length);
          if (!included.length || !inRanges(viewport, included).length)
            continue;
          const last = included[included.length - 1];
          last.to = Math.min(last.to, this.doc.length);
          await visit(child.language, included, viewport, depth + 1);
        }
      } catch (error) {
        if (depth === 0) throw error;
        // A faulty embedded parser or query should not clear the entire note.
        active.delete(key);
        failed.add(language);
        console.warn("Could not highlight embedded language", language, error);
      }
    };

    try {
      for (const viewport of viewports) {
        if (viewport.from < viewport.to)
          await visit(this.language, [], viewport, 0);
      }
      return tokens.sort(compareHighlights);
    } finally {
      for (const [key, layer] of this.layers) {
        if (!active.has(key)) {
          layer.tree.delete();
          this.layers.delete(key);
        }
      }
    }
  }

  /**
   * Shallow root-language highlight query for the minimap window.
   * Reuses the already-parsed incremental root Tree without touching or evicting
   * any injected sub-language layers cached for the active editor viewport.
   */
  async highlightMinimap(range: Span): Promise<Highlight[]> {
    const from = Math.max(0, Math.min(range.from, this.doc.length));
    const to = Math.max(from, Math.min(range.to, this.doc.length));
    if (this.disposed || from >= to) return [];
    const grammar = await loadGrammar(this.language);
    if (this.disposed) return [];
    const tree = this.parse(grammar, this.language, [], this.language);
    return highlightsFor(tree, grammar, [], { from, to }).sort(
      compareHighlights,
    );
  }

  dispose() {
    this.disposed = true;
    for (const layer of this.layers.values()) layer.tree.delete();
    this.layers.clear();
  }
}
