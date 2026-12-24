import { StateEffect, StateField, type Text } from "@codemirror/state";
import { Decoration, EditorView, type DecorationSet } from "@codemirror/view";
import { createSignal } from "solid-js";

export interface InspectHighlightRange {
  /** UTF-16 start offset in the CM6 document */
  from: number;
  /** UTF-16 end offset in the CM6 document */
  to: number;
}

export interface InspectHoverTarget extends InspectHighlightRange {
  docId: string;
}

export const setInspectFlashEffect =
  StateEffect.define<InspectHighlightRange | null>();

export const setInspectHoverEffect =
  StateEffect.define<InspectHighlightRange | null>();

interface InspectHighlightState {
  flash: InspectHighlightRange | null;
  hover: InspectHighlightRange | null;
  decorations: DecorationSet;
}

function clampRange(
  range: InspectHighlightRange | null,
  docLen: number,
): InspectHighlightRange | null {
  if (!range) return null;
  const from = Math.max(0, Math.min(Math.min(range.from, range.to), docLen));
  const to = Math.max(from, Math.min(Math.max(range.from, range.to), docLen));
  return { from, to };
}

function buildDecorations(
  doc: Text,
  flash: InspectHighlightRange | null,
  hover: InspectHighlightRange | null,
): DecorationSet {
  const ranges: ReturnType<Decoration["range"]>[] = [];

  if (hover) {
    if (hover.to > hover.from) {
      ranges.push(
        Decoration.mark({ class: "cm-inspect-hover" }).range(
          hover.from,
          hover.to,
        ),
      );
    } else if (doc.length >= 0) {
      const line = doc.lineAt(Math.min(hover.from, doc.length));
      ranges.push(
        Decoration.line({ class: "cm-inspect-hover-line" }).range(line.from),
      );
    }
  }

  if (flash) {
    if (flash.to > flash.from) {
      ranges.push(
        Decoration.mark({ class: "cm-inspect-flash" }).range(
          flash.from,
          flash.to,
        ),
      );
    } else if (doc.length >= 0) {
      const line = doc.lineAt(Math.min(flash.from, doc.length));
      ranges.push(
        Decoration.line({ class: "cm-inspect-flash-line" }).range(line.from),
      );
    }
  }

  return ranges.length > 0 ? Decoration.set(ranges, true) : Decoration.none;
}

/**
 * Lightweight CodeMirror 6 state field for IR Inspector bidirectional highlights:
 * - `setInspectFlashEffect`: subtle 1.2s fading range highlight on click-jump
 * - `setInspectHoverEffect`: soft non-focus-stealing preview highlight on hover
 */
export const inspectHighlightField = StateField.define<InspectHighlightState>({
  create: () => ({
    flash: null,
    hover: null,
    decorations: Decoration.none,
  }),
  update(value, tr) {
    let flash = value.flash;
    let hover = value.hover;
    let changed = false;

    if (tr.docChanged) {
      const docLen = tr.state.doc.length;
      if (flash) {
        flash = clampRange(
          {
            from: tr.changes.mapPos(flash.from, 1),
            to: tr.changes.mapPos(flash.to, -1),
          },
          docLen,
        );
        changed = true;
      }
      if (hover) {
        hover = clampRange(
          {
            from: tr.changes.mapPos(hover.from, 1),
            to: tr.changes.mapPos(hover.to, -1),
          },
          docLen,
        );
        changed = true;
      }
    }

    for (const effect of tr.effects) {
      if (effect.is(setInspectFlashEffect)) {
        flash = clampRange(effect.value, tr.state.doc.length);
        changed = true;
      } else if (effect.is(setInspectHoverEffect)) {
        hover = clampRange(effect.value, tr.state.doc.length);
        changed = true;
      }
    }

    if (!changed) return value;

    return {
      flash,
      hover,
      decorations: buildDecorations(tr.state.doc, flash, hover),
    };
  },
  provide: (field) => EditorView.decorations.from(field, (s) => s.decorations),
});

const [inspectHoverHighlightSignal, setInspectHoverHighlightSignal] =
  createSignal<InspectHoverTarget | null>(null);

export const inspectHoverHighlight = inspectHoverHighlightSignal;

export function setInspectHoverHighlight(
  target: InspectHoverTarget | null,
): void {
  const prev = inspectHoverHighlightSignal();
  if (
    prev === target ||
    (prev &&
      target &&
      prev.docId === target.docId &&
      prev.from === target.from &&
      prev.to === target.to)
  ) {
    return;
  }
  setInspectHoverHighlightSignal(target);
}

export function clearInspectHoverHighlightIfDoc(docId: string): void {
  const current = inspectHoverHighlightSignal();
  if (current && current.docId === docId) {
    setInspectHoverHighlightSignal(null);
  }
}
