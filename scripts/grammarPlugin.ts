import { gzipSync } from "node:zlib";
import type { Plugin } from "vite";
import {
  languageIds,
  grammarForLanguage,
  type GrammarId,
} from "../src/shared/languages";
import { loadGrammarFiles } from "./grammarFiles";

const ids = [...new Set(languageIds.map(grammarForLanguage))];

// Only registered ids have files. No user-provided paths reach the filesystem.
function assets(id: GrammarId) {
  const { wasm, queries } = loadGrammarFiles(id);
  return { "wasm.gz": gzipSync(wasm), json: JSON.stringify(queries) };
}

export function grammarPlugin(): Plugin {
  return {
    name: "celestite-grammars",
    generateBundle() {
      for (const id of ids) {
        for (const [ext, source] of Object.entries(assets(id))) {
          this.emitFile({
            type: "asset",
            fileName: "grammars/" + id + "." + ext,
            source,
          });
        }
      }
    },
    configureServer(server) {
      const cached = new Map<GrammarId, ReturnType<typeof assets>>();
      server.middlewares.use((req, res, next) => {
        const match = /^\/grammars\/(\w+)\.(json|wasm\.gz)$/.exec(
          req.url ?? "",
        );
        const id = match && ids.find((name) => name === match[1]);
        if (!match || !id) return next();
        const bundle = cached.get(id) ?? assets(id);
        cached.set(id, bundle);
        const json = match[2] === "json";
        res.setHeader(
          "Content-Type",
          json ? "application/json" : "application/octet-stream",
        );
        res.end(json ? bundle.json : bundle["wasm.gz"]);
      });
    },
  };
}
