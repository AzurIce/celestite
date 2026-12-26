import {
  Facet,
  StateEffect,
  StateField,
  type ChangeSet,
} from "@codemirror/state";
import {
  Decoration,
  type DecorationSet,
  type EditorView,
  ViewPlugin,
  type ViewUpdate,
} from "@codemirror/view";
import type { LanguageId } from "../../../shared/languages";
import { openHighlightSession } from "./client";
import type { HighlightReply, MinimapHighlightReply } from "./protocol";
import { expandedRanges, covers, type Span } from "./ranges";
import { highlightMark } from "./theme";
import type { Highlight } from "./tokens";
import { semanticMode, semanticMarks } from "./semantic";

export const syntaxLanguage = Facet.define<LanguageId, LanguageId | undefined>({
  combine: (values) => values[0],
});
const highlighted = StateEffect.define<Highlight[]>();

export interface MinimapSyntaxSnapshot {
  range: Span;
  tokens: readonly Highlight[];
  version: number;
}

const EMPTY_MINIMAP_SNAPSHOT: MinimapSyntaxSnapshot = {
  range: { from: 0, to: 0 },
  tokens: [],
  version: 0,
};

const minimapHighlighted = StateEffect.define<{
  range: Span;
  tokens: readonly Highlight[];
}>();

export const minimapSyntaxField = StateField.define<MinimapSyntaxSnapshot>({
  create: () => EMPTY_MINIMAP_SNAPSHOT,
  update(prev, tr) {
    if (
      tr.startState.facet(syntaxLanguage) !== tr.state.facet(syntaxLanguage)
    ) {
      return {
        range: { from: 0, to: 0 },
        tokens: [],
        version: prev.version + 1,
      };
    }

    let next = prev;
    if (tr.docChanged && prev.tokens.length > 0) {
      const docLen = tr.state.doc.length;
      const mappedFrom = Math.max(
        0,
        Math.min(tr.changes.mapPos(prev.range.from, 1), docLen),
      );
      const mappedTo = Math.max(
        mappedFrom,
        Math.min(tr.changes.mapPos(prev.range.to, -1), docLen),
      );
      const mappedTokens: Highlight[] = [];
      for (const token of prev.tokens) {
        const from = tr.changes.mapPos(token.from, 1);
        const to = tr.changes.mapPos(token.to, -1);
        if (to > from && from < docLen) {
          mappedTokens.push({
            from,
            to: Math.min(to, docLen),
            kind: token.kind,
          });
        }
      }
      next = {
        range: { from: mappedFrom, to: mappedTo },
        tokens: mappedTokens,
        version: prev.version + 1,
      };
    }

    for (const effect of tr.effects) {
      if (effect.is(minimapHighlighted)) {
        next = {
          range: effect.value.range,
          tokens: effect.value.tokens,
          version: next.version + 1,
        };
      }
    }
    return next;
  },
});

const MINIMAP_HIGHLIGHT_DEBOUNCE_MS = 120;
export const MAX_MINIMAP_HIGHLIGHT_CHARS = 40_000;
export const MAX_MINIMAP_HIGHLIGHT_LINES = 400;

export function clampMinimapHighlightRange(
  view: EditorView,
  range: Span,
): Span {
  const doc = view.state.doc;
  const from = Math.max(0, Math.min(range.from, doc.length));
  let to = Math.max(from, Math.min(range.to, doc.length));
  if (to - from > MAX_MINIMAP_HIGHLIGHT_CHARS) {
    to = from + MAX_MINIMAP_HIGHLIGHT_CHARS;
  }
  const startLine = doc.lineAt(from).number;
  const maxEndLine = Math.min(
    doc.lines,
    startLine + MAX_MINIMAP_HIGHLIGHT_LINES - 1,
  );
  const maxLineTo = doc.line(maxEndLine).to;
  if (to > maxLineTo) {
    to = maxLineTo;
  }
  return { from, to: Math.max(from, to) };
}

class SyntaxView {
  marks = Decoration.none;
  private session: ReturnType<typeof openHighlightSession> | undefined;
  private busy = false;
  private pending: ChangeSet | undefined;
  private viewports: Span[] = [];
  private minimapDesiredRange: Span | null = null;
  private minimapLastSentRange: Span | null = null;
  private minimapTimer: number | undefined;
  private minimapSeq = 0;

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
      this.minimapSeq += 1;
      this.minimapLastSentRange = null;
      if (this.minimapDesiredRange) {
        const docLen = update.state.doc.length;
        const from = Math.max(
          0,
          Math.min(
            update.changes.mapPos(this.minimapDesiredRange.from, 1),
            docLen,
          ),
        );
        const to = Math.max(
          from,
          Math.min(
            update.changes.mapPos(this.minimapDesiredRange.to, -1),
            docLen,
          ),
        );
        this.minimapDesiredRange = { from, to };
        this.scheduleMinimap(MINIMAP_HIGHLIGHT_DEBOUNCE_MS);
      }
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

  requestMinimap(range: Span | null, immediate = false) {
    if (!range || range.from >= range.to) {
      this.minimapDesiredRange = null;
      this.minimapLastSentRange = null;
      window.clearTimeout(this.minimapTimer);
      this.minimapTimer = undefined;
      return;
    }
    const clamped = clampMinimapHighlightRange(this.view, range);
    if (
      this.minimapLastSentRange &&
      this.minimapLastSentRange.from <= clamped.from &&
      this.minimapLastSentRange.to >= clamped.to
    ) {
      return;
    }
    this.minimapDesiredRange = clamped;
    this.scheduleMinimap(immediate ? 16 : MINIMAP_HIGHLIGHT_DEBOUNCE_MS);
  }

  private scheduleMinimap(delay: number) {
    window.clearTimeout(this.minimapTimer);
    this.minimapTimer = window.setTimeout(() => {
      this.minimapTimer = undefined;
      this.flushMinimap();
    }, delay);
  }

  private flushMinimap() {
    if (!this.minimapDesiredRange || !this.session || this.busy || this.pending)
      return;
    if (!this.view.state.field(minimapSyntaxField, false)) return;
    const range = clampMinimapHighlightRange(
      this.view,
      this.minimapDesiredRange,
    );
    if (range.from >= range.to) return;
    const seq = ++this.minimapSeq;
    this.minimapLastSentRange = range;
    this.session.requestMinimap(range, seq);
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
        (reply) => this.receiveMinimap(reply),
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
      this.minimapLastSentRange = null;
      this.view.dispatch({ effects: highlighted.of([]) });
      return;
    }
    // While loading a grammar, edits may have accumulated. Only display
    // captures for the current revision, then send a single composed delta.
    if (!this.pending)
      this.view.dispatch({ effects: highlighted.of(reply.tokens) });
    this.request();
    if (!this.busy && !this.pending && this.minimapDesiredRange) {
      this.scheduleMinimap(
        this.minimapLastSentRange ? MINIMAP_HIGHLIGHT_DEBOUNCE_MS : 16,
      );
    }
  }

  private receiveMinimap(reply: MinimapHighlightReply) {
    if (reply.seq !== this.minimapSeq || this.pending) return;
    if (!this.view.state.field(minimapSyntaxField, false)) return;
    this.view.dispatch({
      effects: minimapHighlighted.of({
        range: reply.range,
        tokens: reply.tokens,
      }),
    });
  }

  destroy() {
    window.clearTimeout(this.minimapTimer);
    this.minimapTimer = undefined;
    this.minimapSeq += 1;
    this.minimapDesiredRange = null;
    this.minimapLastSentRange = null;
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

export function requestMinimapSyntax(
  view: EditorView,
  range: Span | null,
  immediate = false,
) {
  view.plugin(syntaxHighlighting)?.requestMinimap(range, immediate);
}

export function getViewportSyntaxMarks(view: EditorView): DecorationSet {
  return view.plugin(syntaxHighlighting)?.marks ?? Decoration.none;
}
