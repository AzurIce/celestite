import type { EditorState } from "@codemirror/state";
import { createSignal } from "solid-js";
import type { ActiveEditorSnapshot, EditorSelectionRange } from "@shared/orca";
import { embeddedSelectionField } from "../editors/cm/embeddedSelection";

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
  const embedded = state.field(embeddedSelectionField, false);
  if (embedded) {
    const docLen = state.doc.length;
    const from = Math.max(0, Math.min(embedded.from, docLen));
    const to = Math.max(from, Math.min(embedded.to, docLen));
    const startLine = state.doc.lineAt(from);
    const endLine = state.doc.lineAt(to);
    const isEmpty = from === to;
    return [
      {
        startLine: startLine.number,
        startColumn: from - startLine.from + 1,
        endLine: endLine.number,
        endColumn: to - endLine.from + 1,
        text: isEmpty ? "" : (embedded.text ?? state.sliceDoc(from, to)),
        isEmpty,
      },
    ];
  }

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
  const embedded = state.field(embeddedSelectionField, false);
  const cursorOffset = embedded
    ? Math.max(0, Math.min(embedded.head, state.doc.length))
    : state.selection.main.head;
  const cursorLine = state.doc.lineAt(cursorOffset);
  return {
    docId: meta.docId,
    relPath: meta.relPath,
    ...(meta.virtualUri ? { virtualUri: meta.virtualUri } : {}),
    language: meta.language,
    dirty: meta.dirty,
    readOnly: meta.readOnly,
    cursor: {
      line: cursorLine.number,
      column: cursorOffset - cursorLine.from + 1,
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

export function syncActiveEditorSnapshotMeta(meta: EditorSnapshotMeta): void {
  const current = activeEditorSnapshotSignal();
  if (!current || current.docId !== meta.docId) return;
  const nextVirtualUri = meta.virtualUri || undefined;
  if (
    current.relPath === meta.relPath &&
    current.virtualUri === nextVirtualUri &&
    current.language === meta.language &&
    current.dirty === meta.dirty &&
    current.readOnly === meta.readOnly
  ) {
    return;
  }
  const next: ActiveEditorSnapshot = {
    ...current,
    relPath: meta.relPath,
    language: meta.language,
    dirty: meta.dirty,
    readOnly: meta.readOnly,
    updatedAt: Date.now(),
  };
  if (nextVirtualUri) {
    next.virtualUri = nextVirtualUri;
  } else {
    delete next.virtualUri;
  }
  setActiveEditorSnapshotSignal(next);
}

export function clearActiveEditorSnapshotIfDoc(docId: string): void {
  const current = activeEditorSnapshotSignal();
  if (current && current.docId === docId) {
    setActiveEditorSnapshotSignal(null);
  }
}
