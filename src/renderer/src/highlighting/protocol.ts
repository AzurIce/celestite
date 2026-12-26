import type { LanguageId } from "../../../shared/languages";
import type { Span } from "./ranges";
import type { Highlight } from "./tokens";

// Each mounted CodeMirror view owns a distinct session, including split panes.
// Allow one outstanding request per session. Updates use ChangeSet.toJSON().
export type HighlightRequest =
  | {
      id: number;
      type: "open";
      language: LanguageId;
      lines: string[];
      viewports: Span[];
    }
  | { id: number; type: "update"; changes?: unknown; viewports: Span[] }
  | { id: number; type: "minimap"; range: Span; seq: number }
  | { id: number; type: "close" };

export type MinimapHighlightReply = {
  id: number;
  type: "minimap";
  seq: number;
  range: Span;
  tokens: Highlight[];
};

export type HighlightReply =
  { id: number; tokens: Highlight[] } | { id: number; error: string };

export type SyntaxRequest =
  | HighlightRequest
  | { id: number; type: "anchor"; content: string; anchor: string };

export type SyntaxReply =
  HighlightReply | MinimapHighlightReply | { id: number; line: number | null };
