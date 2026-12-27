import type { LanguageId } from "../../../shared/languages";
import {
  codeHighlightCache,
  CodeHighlightLruCache,
  highlightsToHtml,
  makeCodeHighlightKey,
  resolveCodeBlockLanguage,
} from "./codeBlocks";
import type {
  CodeBlockHighlightInput,
  HighlightReply,
  MinimapHighlightReply,
  SyntaxRequest,
  SyntaxReply,
} from "./protocol";
import type { Span } from "./ranges";
import type { Highlight } from "./tokens";

export {
  codeHighlightCache,
  CodeHighlightLruCache,
  highlightsToHtml,
  makeCodeHighlightKey,
  resolveCodeBlockLanguage,
};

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
  if (
    request.type === "open" ||
    request.type === "anchor" ||
    request.type === "highlightBlocks"
  )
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
    if ("type" in reply && reply.type === "highlightBlocks") return;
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

function requestWorkerHighlightBlocks(
  blocks: CodeBlockHighlightInput[],
): Promise<Array<Highlight[] | null>> {
  if (blocks.length === 0 || typeof Worker === "undefined") {
    return Promise.resolve(blocks.map(() => null));
  }
  return new Promise<Array<Highlight[] | null>>((resolve) => {
    const id = ++nextId;
    sessions.set(id, (reply) => {
      release(id);
      if ("type" in reply && reply.type === "highlightBlocks") {
        resolve(reply.results);
      } else {
        resolve(blocks.map(() => null));
      }
    });
    send({ type: "highlightBlocks", id, blocks });
  });
}

/**
 * Highlights a batch of fenced code blocks using Celestite's shared
 * `web-tree-sitter` Worker and populates `codeHighlightCache` (500-entry LRU).
 * Returns a map keyed by `makeCodeHighlightKey(lang, text)` (`${lang}\0${text}`).
 */
export async function highlightCodeBlocks(
  blocks: ReadonlyArray<CodeBlockHighlightInput>,
  options: {
    cache?: CodeHighlightLruCache;
    workerBatch?: (
      pending: CodeBlockHighlightInput[],
    ) => Promise<Array<Highlight[] | null>>;
  } = {},
): Promise<Record<string, string>> {
  const cache = options.cache ?? codeHighlightCache;
  const runBatch = options.workerBatch ?? requestWorkerHighlightBlocks;
  const out: Record<string, string> = {};
  const pending: CodeBlockHighlightInput[] = [];
  const pendingKeys: string[] = [];
  const seenPending = new Set<string>();

  for (const block of blocks) {
    const lang = (block.lang ?? "").trim();
    const text = block.text ?? "";
    if (!lang || !text) continue;
    const key = makeCodeHighlightKey(lang, text);
    const cached = cache.get(key);
    if (cached !== undefined) {
      out[key] = cached;
      continue;
    }
    if (!resolveCodeBlockLanguage(lang) || seenPending.has(key)) {
      continue;
    }
    seenPending.add(key);
    pending.push({ lang, text });
    pendingKeys.push(key);
  }

  if (pending.length === 0) {
    return out;
  }

  const results = await runBatch(pending);
  for (let i = 0; i < pending.length; i += 1) {
    const tokens = results[i];
    if (!tokens || tokens.length === 0) continue;
    const html = highlightsToHtml(pending[i]!.text, tokens);
    cache.set(pendingKeys[i]!, html);
    out[pendingKeys[i]!] = html;
  }

  return out;
}
