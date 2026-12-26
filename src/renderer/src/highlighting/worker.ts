import { ChangeSet, Text } from "@codemirror/state";
import { SyntaxDocument } from "./document";
import { notistAnchorLine } from "./notistAnchors";
import type { SyntaxRequest, SyntaxReply } from "./protocol";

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
