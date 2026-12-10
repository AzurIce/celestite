import type {
  LspPosition,
  LspTextDocumentEdit,
  LspTextEdit,
  LspWorkspaceEdit,
} from "@shared/lsp";

/**
 * Computes UTF-16 line start offsets for a string (matching LSP UTF-16 positions).
 */
function computeLineStarts(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10 /* '\n' */) {
      starts.push(i + 1);
    }
  }
  return starts;
}

function positionToOffset(
  text: string,
  lineStarts: readonly number[],
  pos: LspPosition,
): number {
  const lineIdx = Math.max(0, Math.min(pos.line, lineStarts.length - 1));
  const lineStart = lineStarts[lineIdx];
  const rawEnd =
    lineIdx + 1 < lineStarts.length ? lineStarts[lineIdx + 1] - 1 : text.length;
  const lineEnd =
    rawEnd > lineStart && text.charCodeAt(rawEnd - 1) === 13 /* '\r' */
      ? rawEnd - 1
      : rawEnd;
  return Math.max(
    lineStart,
    Math.min(lineEnd, lineStart + Math.max(0, pos.character)),
  );
}

/**
 * Applies a batch of non-overlapping LSP `TextEdit`s to `text` in descending
 * offset order so earlier ranges never shift subsequent offsets.
 */
export function applyLspTextEdits(
  text: string,
  edits: readonly LspTextEdit[],
): string {
  if (edits.length === 0) return text;
  const lineStarts = computeLineStarts(text);
  const resolved = edits.map((edit, idx) => {
    const start = positionToOffset(text, lineStarts, edit.range.start);
    const end = Math.max(
      start,
      positionToOffset(text, lineStarts, edit.range.end),
    );
    return { start, end, newText: edit.newText, idx };
  });

  // Reverse document order; preserve original order for identical zero-width inserts
  resolved.sort((a, b) => {
    if (b.start !== a.start) return b.start - a.start;
    if (b.end !== a.end) return b.end - a.end;
    return b.idx - a.idx;
  });

  let result = text;
  for (const edit of resolved) {
    result =
      result.slice(0, edit.start) + edit.newText + result.slice(edit.end);
  }
  return result;
}

function isTextDocumentEdit(entry: unknown): entry is LspTextDocumentEdit {
  if (!entry || typeof entry !== "object") return false;
  const rec = entry as Record<string, unknown>;
  const td = rec.textDocument as Record<string, unknown> | undefined;
  return Boolean(td && typeof td.uri === "string") && Array.isArray(rec.edits);
}

/**
 * Extracts normalized `uri -> LspTextEdit[]` batches from either `edit.changes`
 * or `edit.documentChanges`.
 */
export function extractEditsByUri(
  edit: LspWorkspaceEdit,
): Map<string, LspTextEdit[]> {
  const byUri = new Map<string, LspTextEdit[]>();
  const pushEdits = (uri: string, edits: readonly LspTextEdit[]) => {
    if (edits.length === 0) return;
    const existing = byUri.get(uri);
    if (existing) {
      existing.push(...edits);
    } else {
      byUri.set(uri, [...edits]);
    }
  };

  if (Array.isArray(edit.documentChanges) && edit.documentChanges.length > 0) {
    for (const change of edit.documentChanges) {
      if (isTextDocumentEdit(change)) {
        pushEdits(change.textDocument.uri, change.edits);
      }
    }
  } else if (edit.changes) {
    for (const [uri, edits] of Object.entries(edit.changes)) {
      if (Array.isArray(edits)) {
        pushEdits(uri, edits);
      }
    }
  }

  return byUri;
}
