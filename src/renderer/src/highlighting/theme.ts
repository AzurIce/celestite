import { EditorView, Decoration } from "@codemirror/view";
import type { TokenKind } from "./tokens";

const styles = {
  added: { color: "var(--git-added)" },
  removed: { color: "var(--git-conflict)" },
  modified: { color: "var(--git-modified)" },
  error: { color: "var(--git-conflict)" },
  warning: { color: "var(--git-modified)" },
  plain: { color: "var(--text-primary)" },
  variable: { color: "var(--text-primary)" },
  property: { color: "var(--text-primary)" },
  keyword: { color: "var(--syn-keyword)", fontWeight: "500" },
  function: { color: "var(--syn-function)" },
  type: { color: "var(--syn-type)" },
  namespace: { color: "var(--syn-namespace)" },
  parameter: { color: "var(--syn-parameter)" },
  string: { color: "var(--syn-string)" },
  escape: { color: "var(--syn-namespace)" },
  number: { color: "var(--syn-number)" },
  path: {
    color: "var(--syn-path)",
    textDecoration: "underline dotted var(--border-strong)",
    textUnderlineOffset: "2px",
  },
  comment: { color: "var(--syn-comment)", fontStyle: "italic" },
  operator: { color: "var(--syn-operator)" },
  punctuation: { color: "var(--text-muted)" },
  marker: { color: "var(--syn-keyword)" },
  title: { color: "var(--text-primary)", fontWeight: "500" },
  strong: { fontWeight: "600" },
  emphasis: { fontStyle: "italic" },
  strike: { color: "var(--text-muted)", textDecoration: "line-through" },
  literal: { color: "var(--text-secondary)" },
  url: { color: "var(--syn-path)" },
  reference: { textDecoration: "underline", textUnderlineOffset: "2px" },
} satisfies Record<TokenKind, Record<string, string>>;

export const highlightTheme = EditorView.baseTheme({
  ...Object.fromEntries(
    Object.entries(styles).map(([name, style]) => [".cm-hl-" + name, style]),
  ),
  ".cm-hl-declaration": { fontWeight: "600" },
  ".cm-hl-deprecated": { textDecoration: "line-through", opacity: "0.7" },
});

const marks = new Map<string, Decoration>();

export function highlightMark(
  kind: TokenKind,
  modifiers: readonly string[] = [],
): Decoration {
  let cls = "cm-hl-" + kind;
  if (
    (kind === "function" || kind === "type") &&
    (modifiers.includes("declaration") || modifiers.includes("definition"))
  )
    cls += " cm-hl-declaration";
  if (modifiers.includes("deprecated")) cls += " cm-hl-deprecated";
  let mark = marks.get(cls);
  if (!mark) {
    mark = Decoration.mark({ class: cls });
    marks.set(cls, mark);
  }
  return mark;
}
