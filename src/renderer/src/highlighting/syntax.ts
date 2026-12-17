import { Facet, StateEffect, type ChangeSet } from "@codemirror/state";
import {
  Decoration,
  type EditorView,
  ViewPlugin,
  type ViewUpdate,
} from "@codemirror/view";
import type { LanguageId } from "../../../shared/languages";
import { openHighlightSession } from "./client";
import type { HighlightReply } from "./protocol";
import { expandedRanges, covers, type Span } from "./ranges";
import { highlightMark } from "./theme";
import type { Highlight } from "./tokens";
import { semanticMode, semanticMarks } from "./semantic";

export const syntaxLanguage = Facet.define<LanguageId, LanguageId | undefined>({
  combine: (values) => values[0],
});
const highlighted = StateEffect.define<Highlight[]>();

class SyntaxView {
  marks = Decoration.none;
  private session: ReturnType<typeof openHighlightSession> | undefined;
  private busy = false;
  private pending: ChangeSet | undefined;
  private viewports: Span[] = [];

  constructor(readonly view: EditorView) {
    this.request();
  }

  update(update: ViewUpdate) {
    if (
      update.startState.facet(syntaxLanguage) !==
      update.state.facet(syntaxLanguage)
    ) {
      this.destroy();
      this.request();
      return;
    }
    if (this.session !== undefined && update.docChanged) {
      this.marks = this.marks.map(update.changes);
      this.pending = this.pending?.compose(update.changes) ?? update.changes;
    }
    for (const tr of update.transactions) {
      for (const effect of tr.effects) {
        if (effect.is(highlighted)) {
          this.marks = Decoration.set(
            effect.value.map(({ from, to, kind }) =>
              highlightMark(kind).range(from, to),
            ),
          );
        }
      }
    }
    if (
      update.docChanged ||
      (this.session !== undefined && update.viewportChanged)
    )
      this.request();
  }

  private request() {
    const language = this.view.state.facet(syntaxLanguage);
    if (!language || this.busy) return;
    const { visibleRanges, state } = this.view;
    if (
      this.session !== undefined &&
      !this.pending &&
      covers(this.viewports, visibleRanges)
    )
      return;

    this.viewports = expandedRanges(visibleRanges, state.doc.length);
    this.busy = true;
    if (!this.session) {
      this.session = openHighlightSession(
        language,
        state.doc.toJSON(),
        this.viewports,
        (reply) => this.receive(reply),
      );
    } else {
      this.session.update(this.viewports, this.pending?.toJSON());
    }
    this.pending = undefined;
  }

  private receive(reply: HighlightReply) {
    this.busy = false;
    if ("error" in reply) {
      console.error("Syntax highlighting failed", reply.error);
      this.session = undefined;
      this.pending = undefined;
      this.view.dispatch({ effects: highlighted.of([]) });
      return;
    }
    // While loading a grammar, edits may have accumulated. Only display
    // captures for the current revision, then send a single composed delta.
    if (!this.pending)
      this.view.dispatch({ effects: highlighted.of(reply.tokens) });
    this.request();
  }

  destroy() {
    this.session?.close();
    this.session = undefined;
    this.busy = false;
    this.pending = undefined;
    this.marks = Decoration.none;
  }
}

export const syntaxHighlighting = ViewPlugin.fromClass(SyntaxView, {
  decorations(plugin) {
    const state = plugin.view.state;
    return state.facet(semanticMode) === "full" &&
      state.field(semanticMarks, false)?.size
      ? Decoration.none
      : plugin.marks;
  },
});
