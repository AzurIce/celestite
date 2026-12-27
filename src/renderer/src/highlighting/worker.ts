import { ChangeSet, Text } from "@codemirror/state";
import { compareHighlights, highlightsFor } from "./captures";
import { resolveCodeBlockLanguage } from "./codeBlocks";
import { SyntaxDocument } from "./document";
import { loadGrammar } from "./grammars";
import { notistAnchorLine } from "./notistAnchors";
import type {
  CodeBlockHighlightInput,
  SyntaxRequest,
  SyntaxReply,
} from "./protocol";
import type { Highlight } from "./tokens";

async function highlightCodeBlockBatch(
  blocks: readonly CodeBlockHighlightInput[],
): Promise<Array<Highlight[] | null>> {
  const results: Array<Highlight[] | null> = [];
  for (const block of blocks) {
    const langId = resolveCodeBlockLanguage(block.lang);
    if (!langId || !block.text) {
      results.push(null);
      continue;
    }
    try {
      const grammar = await loadGrammar(langId);
      const tree = grammar.parser.parse(block.text);
      if (!tree) {
        grammar.parser.reset();
        results.push(null);
        continue;
      }
      try {
        const tokens = highlightsFor(tree, grammar, [], {
          from: 0,
          to: block.text.length,
        }).sort(compareHighlights);
        results.push(tokens);
      } finally {
        tree.delete();
      }
    } catch {
      results.push(null);
    }
  }
  return results;
}

const documents = new Map<number, SyntaxDocument>();

self.onmessage = async (event: MessageEvent<SyntaxRequest>) => {
  const request = event.data;
  const { id } = request;
  if (request.type === "close") {
    documents.get(id)?.dispose();
    documents.delete(id);
    return;
  }

  try {
    if (request.type === "anchor") {
      const line = await notistAnchorLine(request.content, request.anchor);
      self.postMessage({ id, line } satisfies SyntaxReply);
      return;
    }
    if (request.type === "highlightBlocks") {
      const results = await highlightCodeBlockBatch(request.blocks);
      self.postMessage({
        id,
        type: "highlightBlocks",
        results,
      } satisfies SyntaxReply);
      return;
    }
    if (request.type === "minimap") {
      const document = documents.get(id);
      if (!document) return;
      try {
        const tokens = await document.highlightMinimap(request.range);
        if (documents.has(id)) {
          self.postMessage({
            id,
            type: "minimap",
            seq: request.seq,
            range: request.range,
            tokens,
          } satisfies SyntaxReply);
        }
      } catch {
        // Minimap highlighting is best-effort; never tear down the main session.
      }
      return;
    }
    if (request.type === "open") {
      documents.set(
        id,
        new SyntaxDocument(request.language, Text.of(request.lines)),
      );
    }
    const document = documents.get(id);
    if (!document) throw new Error("Unknown highlighting session");
    if (request.type === "update" && request.changes)
      document.apply(ChangeSet.fromJSON(request.changes));
    const tokens = await document.highlight(request.viewports);
    if (documents.has(id))
      self.postMessage({ id, tokens } satisfies SyntaxReply);
  } catch (error) {
    documents.get(id)?.dispose();
    documents.delete(id);
    self.postMessage({ id, error: String(error) } satisfies SyntaxReply);
  }
};
