import { syntaxTree } from "@codemirror/language";
import { RangeSetBuilder, type Extension } from "@codemirror/state";
import {
  Decoration,
  type DecorationSet,
  EditorView,
  ViewPlugin,
  type ViewUpdate,
} from "@codemirror/view";
import {
  installEditorLinkNavigation,
  normalizeMarkdownLinkTarget,
  type EditorLinkNavigateHandler,
} from "./linkNavigation";

export interface WikiLinkMatch {
  from: number;
  to: number;
  target: string;
}

/** Extracts `[[target]]`, `[[target#anchor]]`, and `[[target|alias]]` spans from a single line. */
export function findWikiLinksInLine(lineText: string): WikiLinkMatch[] {
  const matches: WikiLinkMatch[] = [];
  let cursor = 0;
  while (cursor < lineText.length) {
    const open = lineText.indexOf("[[", cursor);
    if (open === -1) break;
    const close = lineText.indexOf("]]", open + 2);
    if (close === -1) break;
    const inner = lineText.slice(open + 2, close);
    if (!inner.includes("[") && !inner.includes("]")) {
      const pipe = inner.indexOf("|");
      const rawTarget = (pipe >= 0 ? inner.slice(0, pipe) : inner).trim();
      if (rawTarget) {
        matches.push({ from: open, to: close + 2, target: rawTarget });
      }
      cursor = close + 2;
    } else {
      cursor = open + 2;
    }
  }
  return matches;
}

function overlapsExcluded(
  from: number,
  to: number,
  excluded: readonly { from: number; to: number }[],
): boolean {
  for (const range of excluded) {
    if (from < range.to && to > range.from) return true;
  }
  return false;
}

function buildMarkdownLinkDecorations(view: EditorView): DecorationSet {
  const { state } = view;
  const doc = state.doc;
  const pending: Array<{ from: number; to: number; deco: Decoration }> = [];
  const excluded: Array<{ from: number; to: number }> = [];
  const visitedLines = new Set<number>();

  const addLinkMark = (
    from: number,
    to: number,
    target: string,
    styled: boolean,
  ) => {
    if (to <= from || !target) return;
    pending.push({
      from,
      to,
      deco: Decoration.mark({
        class: styled ? "cm-md-link" : undefined,
        attributes: { "data-celestite-link": target },
      }),
    });
  };

  for (const { from, to } of view.visibleRanges) {
    syntaxTree(state).iterate({
      from,
      to,
      enter(node) {
        if (
          node.name === "Table" ||
          node.name === "FencedCode" ||
          node.name === "InlineCode"
        ) {
          excluded.push({ from: node.from, to: node.to });
          return false;
        }

        if (node.name === "Autolink") {
          excluded.push({ from: node.from, to: node.to });
          const urlNode = node.node.getChild("URL");
          if (!urlNode) return false;
          const rawTarget = doc.sliceString(urlNode.from, urlNode.to);
          const target =
            rawTarget.includes("@") && !/^[a-z][a-z0-9+.-]*:/i.test(rawTarget)
              ? `mailto:${rawTarget}`
              : normalizeMarkdownLinkTarget(rawTarget);
          addLinkMark(urlNode.from, urlNode.to, target, true);
          return false;
        }

        if (node.name !== "Link") return;
        excluded.push({ from: node.from, to: node.to });
        const urlNode = node.node.getChild("URL");
        if (!urlNode) return;
        const target = normalizeMarkdownLinkTarget(
          doc.sliceString(urlNode.from, urlNode.to),
        );
        const marks = node.node.getChildren("LinkMark");
        if (marks.length >= 2) {
          addLinkMark(marks[0].to, marks[1].from, target, false);
        }
        addLinkMark(urlNode.from, urlNode.to, target, false);
      },
    });

    const startLine = doc.lineAt(from).number;
    const endLine = doc.lineAt(to).number;
    for (let ln = startLine; ln <= endLine; ln += 1) {
      if (visitedLines.has(ln)) continue;
      visitedLines.add(ln);
      const line = doc.line(ln);
      for (const wiki of findWikiLinksInLine(line.text)) {
        const absFrom = line.from + wiki.from;
        const absTo = line.from + wiki.to;
        if (!overlapsExcluded(absFrom, absTo, excluded)) {
          addLinkMark(absFrom, absTo, wiki.target, true);
        }
      }
    }
  }

  pending.sort(
    (a, b) =>
      a.from - b.from || a.deco.startSide - b.deco.startSide || a.to - b.to,
  );
  const builder = new RangeSetBuilder<Decoration>();
  for (const item of pending) builder.add(item.from, item.to, item.deco);
  return builder.finish();
}

/**
 * Adds link targets to Markdown preview decorations without changing the
 * preview renderer, so link navigation stays independent of preview features.
 */
export function createMarkdownLinkNavigationExtension(
  onNavigate: EditorLinkNavigateHandler,
): Extension {
  const plugin = ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;
      private readonly uninstallLinkNavigation: () => void;

      constructor(view: EditorView) {
        this.decorations = buildMarkdownLinkDecorations(view);
        this.uninstallLinkNavigation = installEditorLinkNavigation(
          view,
          onNavigate,
        );
      }

      update(update: ViewUpdate) {
        if (update.docChanged || update.viewportChanged) {
          this.decorations = buildMarkdownLinkDecorations(update.view);
        }
      }

      destroy() {
        this.uninstallLinkNavigation();
      }
    },
    { decorations: (value) => value.decorations },
  );

  return plugin;
}
