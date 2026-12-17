import { Facet, StateEffect, type ChangeSet } from "@codemirror/state";
import {
  Decoration,
  type EditorView,
  ViewPlugin,
  type ViewUpdate,
} from "@codemirror/view";
import type { LanguageId } from "../../../shared/languages";
import type { HighlightReply, HighlightRequest } from "./protocol";
import { expandedRanges, covers, type Span } from "./ranges";
import { highlightMark } from "./theme";
import type { Highlight } from "./tokens";
import { semanticMode, semanticMarks } from "./semantic";

export const syntaxLanguage = Facet.define<LanguageId, LanguageId | undefined>({
  combine: (values) => values[0],
});
const highlighted = StateEffect.define<Highlight[]>();
let worker: Worker | undefined;
let idleTimer: number | undefined;
let nextId = 0;
const sessions = new Map<number, (reply: HighlightReply) => void>();

function stopWorker() {
  worker?.terminate();
  worker = undefined;
}

function release(id: number) {
  sessions.delete(id);
  // Reuse compiled grammars while switching tabs, but release the WASM heap
  // after the last text editor has been closed for a while.
  if (!sessions.size && worker)
    idleTimer = window.setTimeout(stopWorker, 30_000);
}

function send(request: HighlightRequest) {
  if (request.type === "open") window.clearTimeout(idleTimer);
  try {
    if (!worker) {
      worker = new Worker(new URL("./worker.ts", import.meta.url), {
        type: "module",
      });
      worker.onmessage = (event: MessageEvent<HighlightReply>) => {
        const reply = event.data;
        sessions.get(reply.id)?.(reply);
      };
      worker.onerror = (event) => {
        stopWorker();
        for (const [id, receive] of sessions)
          receive({ id, error: event.message });
      };
    }
    worker.postMessage(request);
  } catch (error) {
    // Worker creation can fail during EditorView construction. Wait until
    // CodeMirror is ready for the transaction that clears stale decorations.
    const { id } = request;
    queueMicrotask(() => sessions.get(id)?.({ id, error: String(error) }));
  }
}

class SyntaxView {
  marks = Decoration.none;
  private id: number | undefined;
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
    if (this.id !== undefined && update.docChanged) {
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
    if (update.docChanged || (this.id !== undefined && update.viewportChanged))
      this.request();
  }

  private request() {
    const language = this.view.state.facet(syntaxLanguage);
    if (!language || this.busy) return;
    const { visibleRanges, state } = this.view;
    if (
      this.id !== undefined &&
      !this.pending &&
      covers(this.viewports, visibleRanges)
    )
      return;

    this.viewports = expandedRanges(visibleRanges, state.doc.length);
    this.busy = true;
    if (this.id === undefined) {
      this.id = ++nextId;
      sessions.set(this.id, (reply) => this.receive(reply));
      send({
        id: this.id,
        type: "open",
        language,
        lines: this.view.state.doc.toJSON(),
        viewports: this.viewports,
      });
    } else {
      send({
        id: this.id,
        type: "update",
        changes: this.pending?.toJSON(),
        viewports: this.viewports,
      });
    }
    this.pending = undefined;
  }

  private receive(reply: HighlightReply) {
    this.busy = false;
    if ("error" in reply) {
      console.error("Syntax highlighting failed", reply.error);
      release(reply.id);
      this.id = undefined;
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
    if (this.id !== undefined) {
      send({ type: "close", id: this.id });
      release(this.id);
    }
    this.id = undefined;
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
