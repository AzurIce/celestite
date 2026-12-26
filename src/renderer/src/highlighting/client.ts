import type { LanguageId } from "../../../shared/languages";
import type {
  HighlightReply,
  MinimapHighlightReply,
  SyntaxRequest,
  SyntaxReply,
} from "./protocol";
import type { Span } from "./ranges";

let worker: Worker | undefined;
let idleTimer: number | undefined;
let nextId = 0;
const sessions = new Map<number, (reply: SyntaxReply) => void>();

function stopWorker() {
  worker?.terminate();
  worker = undefined;
}

function release(id: number) {
  sessions.delete(id);
  // Reuse compiled grammars while switching tabs, but release the WASM heap
  // after the last text editor has been closed for a while.
  if (!sessions.size && worker)
    idleTimer = globalThis.setTimeout(stopWorker, 30_000);
}

function send(request: SyntaxRequest) {
  if (request.type === "open" || request.type === "anchor")
    globalThis.clearTimeout(idleTimer);
  try {
    if (!worker) {
      worker = new Worker(new URL("./worker.ts", import.meta.url), {
        type: "module",
      });
      worker.onmessage = (event: MessageEvent<SyntaxReply>) => {
        const reply = event.data;
        sessions.get(reply.id)?.(reply);
      };
      worker.onerror = (event) => {
        stopWorker();
        for (const [id, receive] of sessions)
          receive({ id, error: event.message });
      };
    }
    worker.postMessage(request);
  } catch (error) {
    // Worker creation can fail during EditorView construction. Wait until
    // CodeMirror is ready for the transaction that clears stale decorations.
    const { id } = request;
    queueMicrotask(() => sessions.get(id)?.({ id, error: String(error) }));
  }
}

export function openHighlightSession(
  language: LanguageId,
  lines: string[],
  viewports: Span[],
  receive: (reply: HighlightReply) => void,
  receiveMinimap?: (reply: MinimapHighlightReply) => void,
) {
  const id = ++nextId;
  sessions.set(id, (reply) => {
    if ("line" in reply) return;
    if ("type" in reply && reply.type === "minimap") {
      receiveMinimap?.(reply);
      return;
    }
    if ("error" in reply) release(id);
    receive(reply);
  });
  send({ type: "open", id, language, lines, viewports });
  return {
    update(viewports: Span[], changes?: unknown) {
      send({ type: "update", id, changes, viewports });
    },
    requestMinimap(range: Span, seq: number) {
      send({ type: "minimap", id, range, seq });
    },
    close() {
      send({ type: "close", id });
      release(id);
    },
  };
}

// A one-shot lookup uses the same compiled grammars as the open editors.
export function lookupNotistAnchor(content: string, anchor: string) {
  return new Promise<number | null>((resolve) => {
    const id = ++nextId;
    sessions.set(id, (reply) => {
      release(id);
      if ("error" in reply)
        console.warn("Notist anchor lookup failed", reply.error);
      resolve("line" in reply ? reply.line : null);
    });
    send({ type: "anchor", id, content, anchor });
  });
}
