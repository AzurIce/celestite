import type { WriteFileOptions } from "../../../shared/ipc";
import { isAuthStatusError, isRemoteFileConflictError } from "../transport";
import type { CelestiteTransport } from "../transport/types";
import { getParentDir, normalizeReaderRelPath } from "./mode";

export interface TextEditState {
  text: string;
  selectionStart: number;
  selectionEnd: number;
}

export interface TextEditResult extends TextEditState {
  changed: boolean;
}

export type QuickSymbolAction =
  | "heading"
  | "list"
  | "code"
  | "math"
  | "wikilink-open"
  | "wikilink-close"
  | "indent"
  | "outdent";

export interface QuickSymbolSpec {
  action: QuickSymbolAction;
  label: string;
  ariaLabel: string;
  group: "symbol" | "indent";
}

export const QUICK_SYMBOL_ITEMS: readonly QuickSymbolSpec[] = [
  { action: "heading", label: "# ", ariaLabel: "插入标题 #", group: "symbol" },
  { action: "list", label: "- ", ariaLabel: "插入列表 -", group: "symbol" },
  {
    action: "code",
    label: "`",
    ariaLabel: "插入或包裹行内代码",
    group: "symbol",
  },
  {
    action: "math",
    label: "$",
    ariaLabel: "插入或包裹数学公式",
    group: "symbol",
  },
  {
    action: "wikilink-open",
    label: "[[",
    ariaLabel: "插入或包裹双链",
    group: "symbol",
  },
  {
    action: "wikilink-close",
    label: "]]",
    ariaLabel: "插入双链闭合",
    group: "symbol",
  },
  { action: "indent", label: "缩进", ariaLabel: "增加缩进", group: "indent" },
  {
    action: "outdent",
    label: "反缩进",
    ariaLabel: "减少缩进",
    group: "indent",
  },
];

function clampSelection(state: TextEditState): { start: number; end: number } {
  const len = state.text.length;
  const start = Math.max(0, Math.min(state.selectionStart, len));
  const end = Math.max(start, Math.min(state.selectionEnd, len));
  return { start, end };
}

function insertTextAtSelection(
  state: TextEditState,
  insertion: string,
): TextEditResult {
  const { start, end } = clampSelection(state);
  const text = state.text.slice(0, start) + insertion + state.text.slice(end);
  const caret = start + insertion.length;
  return {
    text,
    selectionStart: caret,
    selectionEnd: caret,
    changed: text !== state.text,
  };
}

function wrapOrInsertAtSelection(
  state: TextEditState,
  open: string,
  close: string,
): TextEditResult {
  const { start, end } = clampSelection(state);
  if (end > start) {
    const selected = state.text.slice(start, end);
    const wrapped = `${open}${selected}${close}`;
    const text = state.text.slice(0, start) + wrapped + state.text.slice(end);
    return {
      text,
      selectionStart: start + open.length,
      selectionEnd: end + open.length,
      changed: true,
    };
  }
  return insertTextAtSelection(state, open);
}

function indentLines(state: TextEditState, spaces = "  "): TextEditResult {
  const { start, end } = clampSelection(state);
  const lineStart = state.text.lastIndexOf("\n", start - 1) + 1;
  const effectiveEnd =
    end > start && state.text[end - 1] === "\n" ? end - 1 : end;
  const nextNewline = state.text.indexOf("\n", effectiveEnd);
  const lineEnd = nextNewline === -1 ? state.text.length : nextNewline;

  const block = state.text.slice(lineStart, lineEnd);
  const lines = block.split("\n");
  const indented = lines.map((line) => `${spaces}${line}`).join("\n");
  const text =
    state.text.slice(0, lineStart) + indented + state.text.slice(lineEnd);

  const step = spaces.length;
  const isCollapsed = start === end;
  const selectionStart =
    isCollapsed || start > lineStart ? start + step : lineStart;
  const selectionEnd = isCollapsed ? selectionStart : end + lines.length * step;

  return {
    text,
    selectionStart,
    selectionEnd,
    changed: true,
  };
}

function outdentLines(state: TextEditState, maxSpaces = 2): TextEditResult {
  const { start, end } = clampSelection(state);
  const lineStart = state.text.lastIndexOf("\n", start - 1) + 1;
  const effectiveEnd =
    end > start && state.text[end - 1] === "\n" ? end - 1 : end;
  const nextNewline = state.text.indexOf("\n", effectiveEnd);
  const lineEnd = nextNewline === -1 ? state.text.length : nextNewline;

  const block = state.text.slice(lineStart, lineEnd);
  const lines = block.split("\n");
  let totalRemoved = 0;
  let removedFirst = 0;

  const outdentedLines = lines.map((line, index) => {
    let removed = 0;
    if (line.startsWith("\t")) {
      removed = 1;
    } else {
      while (removed < maxSpaces && line[removed] === " ") {
        removed += 1;
      }
    }
    if (index === 0) removedFirst = removed;
    totalRemoved += removed;
    return removed > 0 ? line.slice(removed) : line;
  });

  if (totalRemoved === 0) {
    return {
      text: state.text,
      selectionStart: start,
      selectionEnd: end,
      changed: false,
    };
  }

  const text =
    state.text.slice(0, lineStart) +
    outdentedLines.join("\n") +
    state.text.slice(lineEnd);

  const selectionStart = Math.max(lineStart, start - removedFirst);
  const selectionEnd =
    start === end
      ? selectionStart
      : Math.max(selectionStart, end - totalRemoved);

  return {
    text,
    selectionStart,
    selectionEnd,
    changed: true,
  };
}

/**
 * Pure text transformation for the mobile quick-symbol toolbar.
 * Supports single-caret insertion, selection wrapping, and single/multi-line
 * 2-space indent & outdent.
 */
export function applyQuickSymbolAction(
  state: TextEditState,
  action: QuickSymbolAction,
): TextEditResult {
  switch (action) {
    case "heading":
      return insertTextAtSelection(state, "# ");
    case "list":
      return insertTextAtSelection(state, "- ");
    case "code":
      return wrapOrInsertAtSelection(state, "`", "`");
    case "math":
      return wrapOrInsertAtSelection(state, "$", "$");
    case "wikilink-open":
      return wrapOrInsertAtSelection(state, "[[", "]]");
    case "wikilink-close":
      return insertTextAtSelection(state, "]]");
    case "indent":
      return indentLines(state, "  ");
    case "outdent":
      return outdentLines(state, 2);
  }
}

export interface MinimalTextPatch {
  from: number;
  to: number;
  insert: string;
}

/**
 * Computes the minimal contiguous replacement span transforming `prev` into `next`,
 * enabling Undo-stack-friendly `document.execCommand("insertText")` edits on `<textarea>`.
 */
export function computeMinimalTextPatch(
  prev: string,
  next: string,
): MinimalTextPatch {
  let prefix = 0;
  const maxPrefix = Math.min(prev.length, next.length);
  while (prefix < maxPrefix && prev[prefix] === next[prefix]) {
    prefix += 1;
  }

  let prevEnd = prev.length;
  let nextEnd = next.length;
  while (
    prevEnd > prefix &&
    nextEnd > prefix &&
    prev[prevEnd - 1] === next[nextEnd - 1]
  ) {
    prevEnd -= 1;
    nextEnd -= 1;
  }

  return {
    from: prefix,
    to: prevEnd,
    insert: next.slice(prefix, nextEnd),
  };
}

/**
 * Applies a `TextEditResult` to a native `<textarea>` while preserving the
 * browser's native Undo/Redo stack whenever `execCommand("insertText")` is supported.
 */
export function applyTextEditToTextarea(
  textarea: HTMLTextAreaElement,
  next: TextEditResult,
): void {
  if (!next.changed) return;
  const prev = textarea.value;
  const patch = computeMinimalTextPatch(prev, next.text);

  textarea.focus();
  textarea.setSelectionRange(patch.from, patch.to);

  let appliedByExec = false;
  if (
    typeof document !== "undefined" &&
    typeof document.execCommand === "function"
  ) {
    try {
      appliedByExec = document.execCommand("insertText", false, patch.insert);
    } catch {
      appliedByExec = false;
    }
  }

  if (!appliedByExec || textarea.value !== next.text) {
    if (typeof textarea.setRangeText === "function") {
      textarea.setRangeText(patch.insert, patch.from, patch.to, "end");
    }
    if (textarea.value !== next.text) {
      textarea.value = next.text;
    }
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
  }

  textarea.setSelectionRange(next.selectionStart, next.selectionEnd);
}

// ---------------------------------------------------------------------------
// Optimistic-Lock File Save & 409 Conflict Helpers
// ---------------------------------------------------------------------------

export interface EditorFileBaseline {
  mtimeMs?: number;
  sha256?: string;
}

export interface EditorConflictState {
  message: string;
  currentMtimeMs: number;
  currentSha256: string;
  currentContent: string;
}

export type MobileSaveResult =
  | { status: "saved"; baseline: EditorFileBaseline }
  | { status: "conflict"; conflict: EditorConflictState }
  | { status: "auth-required" }
  | { status: "error"; message: string };

export type MobileSaveTransport = Pick<
  CelestiteTransport,
  "writeFile" | "acceptConflictBaseline" | "getCachedFileMeta"
>;

export async function performMobileFileSave(
  transport: MobileSaveTransport,
  relPath: string,
  content: string,
  baseline: EditorFileBaseline,
): Promise<MobileSaveResult> {
  const opts: WriteFileOptions = {};
  if (baseline.mtimeMs !== undefined) {
    opts.expectedMtimeMs = baseline.mtimeMs;
  }
  if (baseline.sha256) {
    opts.expectedSha256 = baseline.sha256;
  }
  try {
    await transport.writeFile(relPath, content, opts);
    const updated = transport.getCachedFileMeta?.(relPath);
    return {
      status: "saved",
      baseline: updated
        ? { mtimeMs: updated.mtimeMs, sha256: updated.sha256 }
        : baseline,
    };
  } catch (err) {
    if (isRemoteFileConflictError(err)) {
      return {
        status: "conflict",
        conflict: {
          message: err.message,
          currentMtimeMs: err.currentMtimeMs,
          currentSha256: err.currentSha256,
          currentContent: err.currentContent,
        },
      };
    }
    if (isAuthStatusError(err)) {
      return { status: "auth-required" };
    }
    return {
      status: "error",
      message: err instanceof Error ? err.message : "保存失败，请稍后重试",
    };
  }
}

export async function performMobileForceOverwrite(
  transport: MobileSaveTransport,
  relPath: string,
  content: string,
  conflict: EditorConflictState,
): Promise<MobileSaveResult> {
  transport.acceptConflictBaseline?.(relPath);
  return performMobileFileSave(transport, relPath, content, {
    mtimeMs: conflict.currentMtimeMs,
    sha256: conflict.currentSha256,
  });
}

// ---------------------------------------------------------------------------
// Mobile Drawer File/Folder CRUD Path Validation & Remapping Helpers
// ---------------------------------------------------------------------------

export type ValidatedNameResult =
  { ok: true; name: string } | { ok: false; error: string };

export type ValidatedPathResult =
  { ok: true; relPath: string } | { ok: false; error: string };

export type ValidatedRenameResult =
  | { ok: true; relPath: string; unchanged: boolean }
  | { ok: false; error: string };

const INVALID_NAME_CHARS_RE = /[\\/\0-\x1f\x7f]/;

export function validateEntryName(rawName: string): ValidatedNameResult {
  const name = rawName.trim();
  if (!name) {
    return { ok: false, error: "名称不能为空" };
  }
  if (name === "." || name === "..") {
    return { ok: false, error: "名称不能为 . 或 .." };
  }
  if (INVALID_NAME_CHARS_RE.test(name)) {
    return { ok: false, error: "名称不能包含路径分隔符或控制字符" };
  }
  return { ok: true, name };
}

function joinParentAndName(parentDir: string, name: string): string {
  const cleanParent = normalizeReaderRelPath(parentDir);
  return cleanParent ? `${cleanParent}/${name}` : name;
}

/**
 * Resolves the target directory for drawer creation actions: prefers an explicit
 * folder target when chosen, falling back to the active scope (or vault root).
 */
export function resolveMobileCreateTargetDir(
  activeScopePath: string,
  explicitFolderPath: string | null,
): string {
  if (explicitFolderPath !== null) {
    return normalizeReaderRelPath(explicitFolderPath);
  }
  return normalizeReaderRelPath(activeScopePath);
}

/**
 * Validates and constructs a new note relative path. Appends `.md` automatically
 * when no extension is provided (while preserving explicit extensions like `.not` or `.txt`).
 */
export function buildNewNotePath(
  parentDir: string,
  rawName: string,
): ValidatedPathResult {
  const checked = validateEntryName(rawName);
  if (!checked.ok) return checked;
  const hasExplicitExt =
    checked.name.includes(".") &&
    !checked.name.startsWith(".") &&
    !checked.name.endsWith(".");
  const fileName = hasExplicitExt ? checked.name : `${checked.name}.md`;
  return { ok: true, relPath: joinParentAndName(parentDir, fileName) };
}

export function buildNewFolderPath(
  parentDir: string,
  rawName: string,
): ValidatedPathResult {
  const checked = validateEntryName(rawName);
  if (!checked.ok) return checked;
  return { ok: true, relPath: joinParentAndName(parentDir, checked.name) };
}

export function buildRenamedPath(
  oldRelPath: string,
  rawNewName: string,
): ValidatedRenameResult {
  const checked = validateEntryName(rawNewName);
  if (!checked.ok) return checked;
  const cleanOld = normalizeReaderRelPath(oldRelPath);
  const parent = getParentDir(cleanOld);
  const relPath = joinParentAndName(parent, checked.name);
  return { ok: true, relPath, unchanged: relPath === cleanOld };
}

export function isPathAffectedByDelete(
  targetPath: string | null,
  deletedPath: string,
): boolean {
  if (!targetPath) return false;
  const cleanTarget = normalizeReaderRelPath(targetPath);
  const cleanDeleted = normalizeReaderRelPath(deletedPath);
  if (!cleanTarget || !cleanDeleted) return false;
  return (
    cleanTarget === cleanDeleted || cleanTarget.startsWith(`${cleanDeleted}/`)
  );
}

export function remapPathAfterRename(
  targetPath: string,
  oldPath: string,
  newPath: string,
): string {
  const cleanTarget = normalizeReaderRelPath(targetPath);
  const cleanOld = normalizeReaderRelPath(oldPath);
  const cleanNew = normalizeReaderRelPath(newPath);
  if (!cleanTarget || !cleanOld || !cleanNew) return cleanTarget;
  if (cleanTarget === cleanOld) return cleanNew;
  if (cleanTarget.startsWith(`${cleanOld}/`)) {
    return `${cleanNew}${cleanTarget.slice(cleanOld.length)}`;
  }
  return cleanTarget;
}
