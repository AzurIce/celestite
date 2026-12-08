/// <reference lib="webworker" />

import init, { NotistCelestiteSession } from "./wasm/notist_celestite";
import wasmUrl from "./wasm/notist_celestite_bg.wasm?url";

export type WorkerRequestPayload =
  | { op: "setFile"; path: string; content: string }
  | { op: "removeFile"; path: string }
  | { op: "listMissingImports"; path: string }
  | { op: "parseDecor"; path: string; content?: string }
  | { op: "evalWidgets"; path: string }
  | { op: "analyzeDoc"; path: string }
  | { op: "hover"; path: string; offset: number }
  | { op: "completions"; path: string; offset: number };

export type WorkerRequest = WorkerRequestPayload & { id: number };

export type WorkerResponse =
  | { id: number; ok: true; result: unknown }
  | { id: number; ok: false; error: string };

let sessionPromise: Promise<NotistCelestiteSession> | null = null;

function getSession(): Promise<NotistCelestiteSession> {
  if (!sessionPromise) {
    sessionPromise = init({ module_or_path: wasmUrl }).then(
      () => new NotistCelestiteSession(),
    );
  }
  return sessionPromise;
}

self.addEventListener("message", (event: MessageEvent<WorkerRequest>) => {
  const req = event.data;
  void handleRequest(req);
});

async function handleRequest(req: WorkerRequest): Promise<void> {
  try {
    const session = await getSession();
    let result: unknown;
    switch (req.op) {
      case "setFile":
        result = session.setFile(req.path, req.content);
        break;
      case "removeFile":
        result = session.removeFile(req.path);
        break;
      case "listMissingImports":
        result = session.listMissingImports(req.path);
        break;
      case "parseDecor":
        if (req.content !== undefined) {
          session.setFile(req.path, req.content);
        }
        result = session.parseEditorDecor(req.path);
        break;
      case "evalWidgets":
        result = session.evalPreviewWidgets(req.path);
        break;
      case "analyzeDoc":
        result = session.analyzeDoc(req.path);
        break;
      case "hover":
        result = session.hover(req.path, req.offset);
        break;
      case "completions":
        result = session.completions(req.path, req.offset);
        break;
    }
    const resp: WorkerResponse = { id: req.id, ok: true, result };
    self.postMessage(resp);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const resp: WorkerResponse = { id: req.id, ok: false, error: message };
    self.postMessage(resp);
  }
}
