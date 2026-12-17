export interface GrammarFiles {
  wasm: Uint8Array;
  queries: { highlights: string; injections?: string; locals?: string };
}
