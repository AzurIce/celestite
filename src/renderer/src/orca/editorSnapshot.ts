import type { EditorState } from "@codemirror/state";
import { createSignal } from "solid-js";
import type { ActiveEditorSnapshot, EditorSelectionRange } from "@shared/orca";

export interface EditorSnapshotMeta {
  docId: string;
  relPath: string;
  virtualUri?: string | null;
  language: string | null;
  dirty: boolean;
  readOnly: boolean;
}

export function extractSelectionRanges(
  state: EditorState,
): EditorSelectionRange[] {
  const ranges: EditorSelectionRange[] = [];
  for (const range of state.selection.ranges) {
    const startLine = state.doc.lineAt(range.from);
    const endLine = state.doc.lineAt(range.to);
    ranges.push({
      startLine: startLine.number,
      startColumn: range.from - startLine.from + 1,
      endLine: endLine.number,
      endColumn: range.to - endLine.from + 1,
      text: range.empty ? "" : state.sliceDoc(range.from, range.to),
      isEmpty: range.empty,
    });
  }
  return ranges;
}

export function buildActiveEditorSnapshot(
  state: EditorState,
  meta: EditorSnapshotMeta,
): ActiveEditorSnapshot {
  const main = state.selection.main;
  const cursorLine = state.doc.lineAt(main.head);
  return {
    docId: meta.docId,
    relPath: meta.relPath,
    ...(meta.virtualUri ? { virtualUri: meta.virtualUri } : {}),
    language: meta.language,
    dirty: meta.dirty,
    readOnly: meta.readOnly,
    cursor: {
      line: cursorLine.number,
      column: main.head - cursorLine.from + 1,
    },
    selections: extractSelectionRanges(state),
    totalLines: state.doc.lines,
    updatedAt: Date.now(),
  };
}

const [activeEditorSnapshotSignal, setActiveEditorSnapshotSignal] =
  createSignal<ActiveEditorSnapshot | null>(null);

export const activeEditorSnapshot = activeEditorSnapshotSignal;

export function updateActiveEditorSnapshot(
  snapshot: ActiveEditorSnapshot | null,
): void {
  setActiveEditorSnapshotSignal(snapshot);
}

export function clearActiveEditorSnapshotIfDoc(docId: string): void {
  const current = activeEditorSnapshotSignal();
  if (current && current.docId === docId) {
    setActiveEditorSnapshotSignal(null);
  }
}
