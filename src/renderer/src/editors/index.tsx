import type { EditorProviderDefinition } from "../workbench/types";
import { MarkdownEditor } from "./MarkdownEditor";
import { PlainTextEditor } from "./PlainTextEditor";

/**
 * Central registry of tab content editors.
 * Resolution policy lives in `workbench/resolver.ts` and is decoupled from
 * these editor implementations.
 */
export const EDITOR_PROVIDERS: readonly EditorProviderDefinition[] = [
  {
    id: "markdown",
    label: "Markdown",
    role: "default",
    extensions: ["md", "markdown"],
    render: (ctx) => <MarkdownEditor ctx={ctx} />,
  },
  {
    id: "plain-text",
    label: "Plain text",
    role: "fallback",
    render: (ctx) => <PlainTextEditor ctx={ctx} />,
  },
];
