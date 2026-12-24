import { StateEffect, StateField, type Transaction } from "@codemirror/state";

export interface EmbeddedSelectionRange {
  from: number;
  to: number;
  anchor: number;
  head: number;
  text?: string;
}

export const setEmbeddedSelectionEffect =
  StateEffect.define<EmbeddedSelectionRange | null>();

function clampPos(pos: number, docLen: number): number {
  return Math.max(0, Math.min(pos, docLen));
}

function normalizeEmbeddedSelection(
  range: EmbeddedSelectionRange,
  docLen: number,
): EmbeddedSelectionRange {
  const from = clampPos(Math.min(range.from, range.to), docLen);
  const to = clampPos(Math.max(range.from, range.to), docLen);
  const anchor = clampPos(range.anchor, docLen);
  const head = clampPos(range.head, docLen);
  return {
    from,
    to,
    anchor,
    head,
    ...(range.text !== undefined ? { text: range.text } : {}),
  };
}

/**
 * Tracks a read-only selection inside an embedded editor widget (such as a GFM
 * table cell `<textarea>`) without touching CodeMirror 6's `state.selection`
 * (zero focus stealing).
 *
 * - Updated explicitly via `setEmbeddedSelectionEffect`.
 * - Preserved across `tr.docChanged` via `tr.changes.mapPos` so cell edits or
 *   background sync never clobber the snapshot with the outer CM6 caret.
 * - Cleared only when the outer CM6 editor receives an explicit `tr.selection`
 *   (e.g. clicking back into body prose or pressing Escape); blurring a cell
 *   `<textarea>` to click the Orca sidebar input keeps the selection alive.
 */
export const embeddedSelectionField =
  StateField.define<EmbeddedSelectionRange | null>({
    create: () => null,
    update(value, tr) {
      let explicitSet = false;
      let next: EmbeddedSelectionRange | null = value;

      for (const effect of tr.effects) {
        if (effect.is(setEmbeddedSelectionEffect)) {
          explicitSet = true;
          next = effect.value
            ? normalizeEmbeddedSelection(effect.value, tr.state.doc.length)
            : null;
        }
      }

      if (explicitSet) {
        return next;
      }

      if (tr.selection) {
        return null;
      }

      if (tr.docChanged && next) {
        const docLen = tr.state.doc.length;
        const wasEmpty = next.from === next.to;
        const from = clampPos(tr.changes.mapPos(next.from, 1), docLen);
        const to = wasEmpty
          ? from
          : Math.max(from, clampPos(tr.changes.mapPos(next.to, -1), docLen));
        const anchor =
          next.anchor === next.head
            ? from
            : clampPos(tr.changes.mapPos(next.anchor, 1), docLen);
        const head =
          next.anchor === next.head
            ? from
            : clampPos(
                tr.changes.mapPos(next.head, next.head >= next.anchor ? -1 : 1),
                docLen,
              );

        let touched = false;
        tr.changes.iterChangedRanges((fromA, toA) => {
          if (fromA <= next!.to && toA >= next!.from) {
            touched = true;
          }
        });

        return {
          from,
          to,
          anchor,
          head,
          ...(!touched && next.text !== undefined ? { text: next.text } : {}),
        };
      }

      return next;
    },
  });

export function hasEmbeddedSelectionEffect(
  transactions: readonly Transaction[],
): boolean {
  for (const tr of transactions) {
    for (const effect of tr.effects) {
      if (effect.is(setEmbeddedSelectionEffect)) {
        return true;
      }
    }
  }
  return false;
}

export function sameEmbeddedSelection(
  a: EmbeddedSelectionRange | null | undefined,
  b: EmbeddedSelectionRange | null | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.from === b.from &&
    a.to === b.to &&
    a.anchor === b.anchor &&
    a.head === b.head &&
    a.text === b.text
  );
}
