import {
  Facet,
  Prec,
  StateEffect,
  StateField,
  type Text,
} from "@codemirror/state";
import {
  Decoration,
  type DecorationSet,
  EditorView,
  ViewPlugin,
  type ViewUpdate,
} from "@codemirror/view";
import type { SemanticHighlighting } from "../../../shared/ipc";
import type { LspClient } from "../lsp/client";
import {
  decodeSemanticTokens,
  type DecodedSemanticToken,
} from "../lsp/semanticTokens";
import { highlightMark } from "./theme";
import { tokenKind } from "./tokens";

export const semanticMode = Facet.define<
  SemanticHighlighting,
  SemanticHighlighting
>({
  combine: (values) => values[0] ?? "combined",
});

interface Source {
  client: Pick<
    LspClient,
    | "getStatus"
    | "semanticTokensFull"
    | "awaitDocumentSynced"
    | "subscribeSemanticRefresh"
  >;
  serverId: string;
  uri: string;
  flush: () => Promise<void> | undefined;
}

const provider = Facet.define<Source, Source | undefined>({
  combine: (values) => values[0],
});
const setMarks = StateEffect.define<DecorationSet>();

// Only nonempty, usable semantic marks may hide syntax highlighting.
export const semanticMarks = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(previous, tr) {
    if (
      tr.state.facet(semanticMode) === "off" ||
      tr.startState.facet(provider) !== tr.state.facet(provider)
    )
      return Decoration.none;
    for (const effect of tr.effects)
      if (effect.is(setMarks)) return effect.value;
    return previous.map(tr.changes);
  },
  provide: (field) => Prec.highest(EditorView.decorations.from(field)),
});

export function semanticDecorations(
  doc: Text,
  tokens: readonly DecodedSemanticToken[],
) {
  const ranges = [];
  for (const { type, modifiers, line, startChar, length } of tokens) {
    const kind = tokenKind(type);
    if (!kind || line < 0 || line >= doc.lines || startChar < 0 || length <= 0)
      continue;
    const row = doc.line(line + 1);
    const from = row.from + startChar;
    const to = Math.min(row.to, from + length);
    if (to > from) ranges.push(highlightMark(kind, modifiers).range(from, to));
  }
  return Decoration.set(ranges, true);
}

const semanticPlugin = ViewPlugin.fromClass(
  class {
    private version = 0;
    private timer: number | undefined;
    private unsubscribe?: () => void;

    constructor(private view: EditorView) {
      this.subscribe();
    }

    private subscribe() {
      this.unsubscribe?.();
      const source = this.view.state.facet(provider);
      if (!source) return;
      this.unsubscribe = source.client.subscribeSemanticRefresh(
        source.serverId,
        () => this.schedule(0),
      );
      this.schedule(0);
    }

    update(update: ViewUpdate) {
      if (update.startState.facet(provider) !== update.state.facet(provider)) {
        this.subscribe();
      } else if (
        update.startState.facet(semanticMode) !==
        update.state.facet(semanticMode)
      ) {
        this.schedule(0);
      } else if (update.docChanged) {
        this.schedule(120);
      }
    }

    private schedule(delay: number) {
      const version = ++this.version;
      window.clearTimeout(this.timer);
      if (this.view.state.facet(semanticMode) === "off") return;
      this.timer = window.setTimeout(() => {
        void this.fetch(version).catch((error) => {
          console.warn("Semantic highlighting failed", error);
          this.publish(version, Decoration.none);
        });
      }, delay);
    }

    private async fetch(version: number) {
      const source = this.view.state.facet(provider);
      if (!source) return;
      const { client, serverId, uri } = source;
      const status = client.getStatus(serverId);
      const tokens = status?.capabilities?.semanticTokensProvider;
      if (status?.state !== "ready" || !tokens?.full || !tokens.legend) {
        this.publish(version, Decoration.none);
        return;
      }
      await source.flush();
      await client.awaitDocumentSynced(serverId, uri);
      if (version !== this.version) return;
      const result = await client.semanticTokensFull(serverId, uri);
      if (version !== this.version) return;
      this.publish(
        version,
        result
          ? semanticDecorations(
              this.view.state.doc,
              decodeSemanticTokens(result.data, tokens.legend),
            )
          : Decoration.none,
      );
    }

    private publish(version: number, marks: DecorationSet) {
      if (
        version !== this.version ||
        this.view.state.field(semanticMarks) === marks
      )
        return;
      this.view.dispatch({ effects: setMarks.of(marks) });
    }

    destroy() {
      this.version++;
      window.clearTimeout(this.timer);
      this.unsubscribe?.();
    }
  },
);

export function semanticHighlighting(source: Source) {
  return [provider.of(source), semanticMarks, semanticPlugin];
}
