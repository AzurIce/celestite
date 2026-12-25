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
  isolateHistory,
} from "@codemirror/commands";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { htmlLanguage } from "@codemirror/lang-html";
import {
  javascriptLanguage,
  jsxLanguage,
  typescriptLanguage,
  tsxLanguage,
} from "@codemirror/lang-javascript";
import {
  bracketMatching,
  foldGutter,
  foldKeymap,
  indentOnInput,
  indentUnit,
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
  type TransactionSpec,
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
import { languageForFile, type LanguageId } from "../../../../shared/languages";
import { syntaxHighlighting, syntaxLanguage } from "../../highlighting/syntax";
import { highlightTheme } from "../../highlighting/theme";
import { embeddedSelectionField } from "./embeddedSelection";
import { inspectHighlightField } from "./inspectHighlight";
import { createMarkdownCommentSourceExtension } from "./markdownComments";
import { celestiteBaseTheme } from "./theme";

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

/**
 * Builds an isolated external-reload transaction spec applying the minimal
 * change from `state.doc` to `nextContent`.
 *
 * Uses `isolateHistory.of("full")` (instead of `Transaction.addToHistory.of(false)`)
 * so the disk reload becomes its own clean undo step without corrupting prior
 * undo entries, while `ExternalReloadAnnotation` prevents `onChange` / LSP from
 * treating the reload as a user edit or falsely marking the tab dirty.
 */
export function createExternalReloadTransactionSpec(
  state: EditorState,
  nextContent: string,
): TransactionSpec | null {
  const current = state.doc.toString();
  const diff = computeMinimalTextChange(current, nextContent);
  if (!diff) return null;

  const changeSet = state.changes(diff);
  const prevMain = state.selection.main;
  const mappedAnchor = Math.max(
    0,
    Math.min(changeSet.mapPos(prevMain.anchor, 1), nextContent.length),
  );
  const mappedHead = Math.max(
    0,
    Math.min(changeSet.mapPos(prevMain.head, 1), nextContent.length),
  );

  return {
    changes: diff,
    selection: { anchor: mappedAnchor, head: mappedHead },
    scrollIntoView: false,
    annotations: [ExternalReloadAnnotation.of(true), isolateHistory.of("full")],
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
 * Core editing extensions shared identically across all CM6-based editors
 * (Markdown Live Preview, Plain Text / Code, and future language editors).
 */
export function createCoreTextExtensions(): Extension[] {
  return [
    celestiteBaseTheme,
    highlightTheme,
    syntaxHighlighting,
    embeddedSelectionField,
    inspectHighlightField,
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

// Lezer still provides folding, smart indentation and the Markdown preview's
// syntax tree. It doesn't emit colors. Tree-sitter owns all lexical highlighting.
export const markdownEditing = markdown({ base: markdownLanguage });
const markdownSourceComments = createMarkdownCommentSourceExtension();

const editing: Partial<Record<LanguageId, Extension>> = {
  markdown: [markdownEditing, markdownSourceComments],
  notist_markdown: [markdownEditing, markdownSourceComments],
  notist: EditorState.languageData.of(() => [
    { commentTokens: { line: "//", block: { open: "/*", close: "*/" } } },
  ]),
  html: htmlLanguage,
  javascript: javascriptLanguage,
  jsx: jsxLanguage,
  typescript: typescriptLanguage,
  tsx: tsxLanguage,
};

/**
 * Resolves the Tree-sitter syntax language for the Plain text / code editor.
 * Markdown notes in Celestite use Notist Markdown by default (matching
 * NotistEditor and the built-in Notist LSP), while MarkdownEditor explicitly
 * opts into plain CommonMark (`markdown`).
 */
export function plainTextLanguageForFile(
  path: string,
  source?: string,
): LanguageId | undefined {
  const detected = languageForFile(path, source);
  return detected === "markdown" ? "notist_markdown" : detected;
}

export function fileEditorExtensions(
  language: LanguageId | undefined,
): Extension[] {
  return language ? [syntaxLanguage.of(language), editing[language] ?? []] : [];
}

export function computeTextMetrics(state: EditorState): TextMetrics {
  const embedded = state.field(embeddedSelectionField, false);
  if (embedded) {
    const head = Math.max(0, Math.min(embedded.head, state.doc.length));
    const from = Math.max(0, Math.min(embedded.from, state.doc.length));
    const to = Math.max(from, Math.min(embedded.to, state.doc.length));
    const line = state.doc.lineAt(head);
    const selectionChars = to > from ? (embedded.text?.length ?? to - from) : 0;
    return {
      line: line.number,
      column: head - line.from + 1,
      selectionChars,
      selectionCount: 1,
      totalChars: state.doc.length,
      totalLines: state.doc.lines,
    };
  }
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
