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
} from "./linkNavigation";

function buildMarkdownLinkDecorations(view: EditorView): DecorationSet {
  const { state } = view;
  const doc = state.doc;
  const pending: Array<{ from: number; to: number; deco: Decoration }> = [];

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
        if (node.name === "Table" || node.name === "FencedCode") return false;

        if (node.name === "Autolink") {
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
  onNavigate: (target: string) => void,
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
