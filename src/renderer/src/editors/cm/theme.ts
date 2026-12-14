import { HighlightStyle } from "@codemirror/language";
import { Prec } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { tags as t } from "@lezer/highlight";

/**
 * Quiet paper & graphite highlight style aligned with Celestite's achromatic UI.
 * Uses contrast, weight, and subtle opacity steps rather than loud syntax hues.
 */
export const celestiteHighlightStyle = HighlightStyle.define([
  { tag: t.heading, color: "var(--text-primary)", fontWeight: "500" },
  { tag: t.strong, color: "var(--text-primary)", fontWeight: "600" },
  { tag: t.emphasis, color: "var(--text-primary)", fontStyle: "italic" },
  {
    tag: t.strikethrough,
    color: "var(--text-muted)",
    textDecoration: "line-through",
  },
  { tag: t.link, color: "var(--text-primary)", textDecoration: "underline" },
  { tag: t.url, color: "var(--text-muted)" },
  {
    tag: [t.processingInstruction, t.punctuation, t.meta],
    color: "var(--text-muted)",
  },
  { tag: [t.comment, t.quote], color: "var(--text-muted)" },
  { tag: [t.monospace, t.string], color: "var(--text-secondary)" },
  {
    tag: [t.keyword, t.operatorKeyword, t.modifier],
    color: "var(--text-primary)",
    fontWeight: "500",
  },
  { tag: [t.number, t.bool, t.atom], color: "var(--text-secondary)" },
  { tag: [t.variableName, t.propertyName], color: "var(--text-primary)" },
]);

/**
 * Shared CodeMirror 6 base theme bound directly to Celestite CSS tokens.
 * Automatically tracks System / Light / Dark without re-mounting the editor.
 * Wrapped in `Prec.low` so it overrides CM6 built-in `baseTheme` (`Prec.lowest`)
 * while allowing editor-profile themes (`markdownEditorTheme`, `codeEditorTheme`)
 * to override defaults like padding, font size, line height, and active line.
 */
export const celestiteBaseTheme = Prec.low(
  EditorView.theme({
    "&": {
      height: "100%",
      backgroundColor: "var(--bg-canvas)",
      color: "var(--text-primary)",
      fontSize: "14px",
    },
    "&.cm-focused": {
      outline: "none",
    },
    ".cm-scroller": {
      overflow: "auto",
      fontFamily: "inherit",
      lineHeight: "1.7",
    },
    ".cm-content": {
      caretColor: "var(--indicator)",
      padding: "0",
    },
    ".cm-cursor, .cm-dropCursor": {
      borderLeftColor: "var(--indicator)",
      borderLeftWidth: "1.5px",
    },
    "&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, &.cm-focused .cm-selectionBackground, .cm-content ::selection":
      {
        backgroundColor: "var(--bg-selected)",
      },
    ".cm-selectionBackground": {
      backgroundColor: "var(--bg-active)",
    },
    ".cm-selectionMatch": {
      backgroundColor: "var(--bg-hover)",
      outline: "1px solid var(--border)",
      borderRadius: "2px",
    },
    ".cm-matchingBracket, .cm-nonmatchingBracket": {
      backgroundColor: "var(--bg-active)",
      outline: "1px solid var(--border-strong)",
      borderRadius: "2px",
    },
    ".cm-activeLine": {
      backgroundColor: "var(--bg-hover)",
    },
    ".cm-gutters": {
      backgroundColor: "var(--bg-canvas)",
      color: "var(--text-muted)",
      borderRight: "1px solid var(--border-subtle)",
      userSelect: "none",
    },
    ".cm-activeLineGutter": {
      backgroundColor: "var(--bg-hover)",
      color: "var(--text-primary)",
    },
    ".cm-lineNumbers .cm-gutterElement": {
      padding: "0 10px 0 12px",
      minWidth: "36px",
      fontFamily: "var(--font-mono)",
      fontSize: "12px",
      fontVariantNumeric: "tabular-nums",
    },
    ".cm-foldGutter .cm-gutterElement": {
      padding: "0 4px",
      color: "var(--text-muted)",
      cursor: "default",
    },
    ".cm-foldPlaceholder": {
      backgroundColor: "var(--bg-hover)",
      border: "1px solid var(--border)",
      color: "var(--text-muted)",
      borderRadius: "3px",
      padding: "0 4px",
      margin: "0 2px",
    },
    /* Quiet Find & Replace panel (Ctrl/Cmd+F, Ctrl/Cmd+H) */
    ".cm-panels": {
      backgroundColor: "var(--bg-chrome)",
      color: "var(--text-primary)",
      borderColor: "var(--border)",
      zIndex: "20",
    },
    ".cm-panels.cm-panels-top": {
      borderBottom: "1px solid var(--border)",
    },
    ".cm-search": {
      display: "flex",
      flexWrap: "wrap",
      alignItems: "center",
      gap: "6px",
      padding: "8px 12px",
      fontSize: "12px",
      fontFamily: "var(--font-ui)",
    },
    ".cm-search input, .cm-search button": {
      fontFamily: "var(--font-ui)",
      fontSize: "12px",
      color: "var(--text-primary)",
      borderRadius: "4px",
    },
    ".cm-search .cm-textfield": {
      backgroundColor: "var(--bg-canvas)",
      border: "1px solid var(--border)",
      padding: "3px 8px",
      outline: "none",
    },
    ".cm-search .cm-textfield:focus": {
      borderColor: "var(--border-strong)",
    },
    ".cm-search .cm-button": {
      backgroundImage: "none",
      backgroundColor: "transparent",
      border: "1px solid var(--border)",
      padding: "3px 8px",
      cursor: "default",
    },
    ".cm-search .cm-button:hover": {
      backgroundColor: "var(--bg-hover)",
    },
    ".cm-search label": {
      display: "inline-flex",
      alignItems: "center",
      gap: "4px",
      color: "var(--text-secondary)",
      fontSize: "12px",
    },
    ".cm-search button[name=close]": {
      color: "var(--text-muted)",
      backgroundColor: "transparent",
      border: "none",
      cursor: "default",
      fontSize: "15px",
      padding: "0 4px",
    },
    ".cm-searchMatch": {
      backgroundColor: "var(--bg-active)",
      outline: "1px solid var(--border-strong)",
      borderRadius: "2px",
    },
    ".cm-searchMatch.cm-searchMatch-selected": {
      backgroundColor: "var(--border-strong)",
    },
    ".cm-tooltip": {
      backgroundColor: "var(--bg-elevated)",
      border: "1px solid var(--border)",
      borderRadius: "6px",
      boxShadow: "var(--shadow-modal)",
      color: "var(--text-primary)",
    },
  }),
);

/** Code / plain-text profile (VS Code ergonomics) */
export const codeEditorTheme = EditorView.theme({
  "&": {
    fontFamily: "var(--font-mono)",
    fontSize: "var(--code-font-size, 13px)",
  },
  ".cm-scroller": {
    lineHeight: "1.65",
    padding: "12px 0 48px",
  },
  ".cm-content": {
    padding: "0 24px 0 12px",
  },
});

/** Markdown writing profile (Obsidian paper Live Preview) */
export const markdownEditorTheme = EditorView.theme({
  "&": {
    fontFamily: "var(--font-editor)",
    fontSize: "var(--editor-font-size, 15px)",
  },
  ".cm-scroller": {
    lineHeight: "1.75",
    boxSizing: "border-box",
    padding: "0 clamp(16px, 5cqi, 40px)",
  },
  ".cm-content": {
    boxSizing: "border-box",
    width: "100%",
    minWidth: "0",
    maxWidth: "var(--markdown-max-width, 720px)",
    margin: "0 auto",
    padding: "16px 0 96px",
  },
  ".cm-line": {
    padding: "1px 0",
  },
  ".cm-activeLine": {
    backgroundColor: "transparent",
  },
});
