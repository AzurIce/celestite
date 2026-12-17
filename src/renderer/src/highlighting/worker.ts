import { ChangeSet, Text } from "@codemirror/state";
import { SyntaxDocument } from "./document";
import type { HighlightRequest, HighlightReply } from "./protocol";

const documents = new Map<number, SyntaxDocument>();

self.onmessage = async (event: MessageEvent<HighlightRequest>) => {
  const request = event.data;
  const { id } = request;
  if (request.type === "close") {
    documents.get(id)?.dispose();
    documents.delete(id);
    return;
  }

  try {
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
      self.postMessage({ id, tokens } satisfies HighlightReply);
  } catch (error) {
    documents.get(id)?.dispose();
    documents.delete(id);
    self.postMessage({ id, error: String(error) } satisfies HighlightReply);
  }
};
