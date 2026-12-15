import {
  autocompletion,
  closeBrackets,
  closeBracketsKeymap,
  completionKeymap,
} from "@codemirror/autocomplete";
import {
  defaultKeymap,
  history,
  historyKeymap,
  indentWithTab,
} from "@codemirror/commands";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import {
  bracketMatching,
  foldGutter,
  foldKeymap,
  indentOnInput,
  indentUnit,
  syntaxHighlighting,
} from "@codemirror/language";
import {
  highlightSelectionMatches,
  search,
  searchKeymap,
} from "@codemirror/search";
import {
  Annotation,
  EditorState,
  type ChangeSet,
  type Extension,
  type Transaction,
} from "@codemirror/state";
import {
  crosshairCursor,
  drawSelection,
  dropCursor,
  highlightActiveLine,
  highlightActiveLineGutter,
  highlightSpecialChars,
  keymap,
  lineNumbers,
  rectangularSelection,
  tooltips,
} from "@codemirror/view";
import { getFileExtension } from "../../store/workspace";
import { celestiteBaseTheme, celestiteHighlightStyle } from "./theme";

/**
 * Marks transactions applied from another split pane so local `onChange`
 * listeners and language services ignore them without echoing.
 */
export const RemoteSyncAnnotation = Annotation.define<boolean>();

/**
 * Marks transactions applied from an external disk reload so `onChange` does
 * NOT mark the tab dirty and LSP extensions do not emit duplicate `didChange`s.
 */
export const ExternalReloadAnnotation = Annotation.define<boolean>();

export function isProgrammaticDocSync(
  transactions: readonly Transaction[],
): boolean {
  return (
    transactions.length > 0 &&
    transactions.every(
      (tr) =>
        Boolean(tr.annotation(RemoteSyncAnnotation)) ||
        Boolean(tr.annotation(ExternalReloadAnnotation)),
    )
  );
}

/**
 * Computes a minimal single-span replacement (`{ from, to, insert }`) between
 * `prev` and `next` using longest common prefix/suffix matching. Preserves
 * unchanged lines, cursor mapping, and scroll position on external reloads.
 */
export function computeMinimalTextChange(
  prev: string,
  next: string,
): { from: number; to: number; insert: string } | null {
  if (prev === next) return null;

  let start = 0;
  const minLen = Math.min(prev.length, next.length);
  while (start < minLen && prev.charCodeAt(start) === next.charCodeAt(start)) {
    start += 1;
  }

  let prevEnd = prev.length;
  let nextEnd = next.length;
  while (
    prevEnd > start &&
    nextEnd > start &&
    prev.charCodeAt(prevEnd - 1) === next.charCodeAt(nextEnd - 1)
  ) {
    prevEnd -= 1;
    nextEnd -= 1;
  }

  return {
    from: start,
    to: prevEnd,
    insert: next.slice(start, nextEnd),
  };
}

export interface TextChangeEvent {
  docId: string;
  version: number;
  content: string;
  /** Incremental CM6 ChangeSet — maps directly to LSP textDocument/didChange. */
  changes: ChangeSet;
}

export interface TextMetrics {
  line: number;
  column: number;
  selectionChars: number;
  selectionCount: number;
  totalChars: number;
  totalLines: number;
}

/**
 * Extension point for future LSP clients (diagnostics, completion, hover, goto-def).
 * Any language service simply attaches a CM6 Extension onto the shared editor surface.
 */
export type LanguageServiceExtensionFactory = (doc: {
  id: string;
  path: string;
}) => Extension;

/**
 * Core editing extensions shared identically across all CM6-based editors
 * (Markdown Live Preview, Plain Text / Code, and future language editors).
 */
export function createCoreTextExtensions(): Extension[] {
  return [
    celestiteBaseTheme,
    syntaxHighlighting(celestiteHighlightStyle, { fallback: true }),
    tooltips({ parent: document.body }),
    history(),
    drawSelection(),
    dropCursor(),
    highlightSpecialChars(),
    EditorState.allowMultipleSelections.of(true),
    indentUnit.of("  "),
    EditorState.tabSize.of(2),
    indentOnInput(),
    bracketMatching(),
    closeBrackets(),
    autocompletion(),
    highlightSelectionMatches(),
    search({ top: true }),
    keymap.of([
      ...closeBracketsKeymap,
      ...defaultKeymap,
      ...searchKeymap,
      ...historyKeymap,
      ...foldKeymap,
      ...completionKeymap,
      indentWithTab,
    ]),
  ];
}

/**
 * VS Code-style code/text ergonomics layered on top of core extensions.
 */
export function createCodeEditorExtensions(): Extension[] {
  return [
    lineNumbers(),
    highlightActiveLineGutter(),
    highlightActiveLine(),
    foldGutter({
      openText: "⌄",
      closedText: "›",
    }),
    rectangularSelection(),
    crosshairCursor(),
  ];
}

/**
 * Resolves a Lezer language grammar extension by filename.
 * Easily extended as more language packages (TS, Rust, JSON, Notist) are added.
 */
export function resolveLanguageExtension(fileName: string): Extension[] {
  const ext = getFileExtension(fileName);
  if (ext === "md" || ext === "markdown") {
    return [markdown({ base: markdownLanguage })];
  }
  return [];
}

export function computeTextMetrics(state: EditorState): TextMetrics {
  const main = state.selection.main;
  const line = state.doc.lineAt(main.head);
  let selectionChars = 0;
  for (const range of state.selection.ranges) {
    selectionChars += Math.abs(range.to - range.from);
  }
  return {
    line: line.number,
    column: main.head - line.from + 1,
    selectionChars,
    selectionCount: state.selection.ranges.length,
    totalChars: state.doc.length,
    totalLines: state.doc.lines,
  };
}
