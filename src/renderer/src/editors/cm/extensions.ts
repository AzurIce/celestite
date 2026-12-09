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
 * Marks transactions applied from another split pane or external disk reload so
 * local `onChange` listeners and language services ignore them without echoing.
 */
export const RemoteSyncAnnotation = Annotation.define<boolean>();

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
