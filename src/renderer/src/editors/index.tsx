import { getFileExtension } from "../store/workspace";
import type { EditorProviderDefinition } from "../workbench/types";
import { MarkdownEditor } from "./MarkdownEditor";
import { PlainTextEditor } from "./PlainTextEditor";

/**
 * Central registry of tab content editor providers.
 *
 * Resolution follows descending `priority`:
 * - Specialized format editors register with higher priority (e.g. 100).
 * - `plain-text` registers with priority 0 and `isFallback: true` as the
 *   universal default text editor for any unmatched file format.
 */
export const EDITOR_PROVIDERS: readonly EditorProviderDefinition[] = [
  {
    id: "markdown",
    label: "Markdown",
    priority: 100,
    canOpen: (doc) => {
      const ext = getFileExtension(doc.name);
      return ext === "md" || ext === "markdown";
    },
    render: (ctx) => <MarkdownEditor ctx={ctx} />,
  },
  {
    id: "plain-text",
    label: "Plain text",
    priority: 0,
    isFallback: true,
    canOpen: () => true,
    render: (ctx) => <PlainTextEditor ctx={ctx} />,
  },
];
