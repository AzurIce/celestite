import type { GrammarId } from "../../../shared/languages";
import type { GrammarFiles } from "../../../shared/grammarFiles";

// In production the module worker is under renderer/assets, next to grammars.
// The development server exposes the same assets at its root.
const root = new URL(
  import.meta.env.DEV ? "/grammars/" : "../grammars/",
  self.location.href,
);

async function get(path: string) {
  const response = await fetch(new URL(path, root));
  if (!response.ok)
    throw new Error(
      "Could not load grammar asset " + path + " (" + response.status + ")",
    );
  return response;
}

async function parserBytes(id: GrammarId) {
  const response = await get(id + ".wasm.gz");
  if (!response.body) throw new Error("Empty grammar: " + id);
  const decoded = response.body.pipeThrough(new DecompressionStream("gzip"));
  return new Uint8Array(await new Response(decoded).arrayBuffer());
}

export async function loadGrammarFiles(id: GrammarId): Promise<GrammarFiles> {
  const [wasm, queries] = await Promise.all([
    parserBytes(id),
    get(id + ".json").then((r) => r.json()),
  ]);
  return { wasm, queries };
}
