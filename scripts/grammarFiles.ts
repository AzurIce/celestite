import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getWasmPath } from "tree-sitter-wasm";
import { grammarQueries, isPackageGrammar } from "./highlightQueries";
import type { GrammarId } from "../src/shared/languages";
import type { GrammarFiles } from "../src/shared/grammarFiles";

const localRoot = "src/renderer/src/highlighting";

// Used by the Vite packager and the Node-compatible Bun test runner only.
export function loadGrammarFiles(id: GrammarId): GrammarFiles {
  if (
    id === "notist" ||
    id === "notist_markdown" ||
    id === "notist_markdown_inline"
  ) {
    const root = join(localRoot, "notist", id.replaceAll("_", "-"));
    return {
      wasm: readFileSync(join(root, "parser.wasm")),
      queries: {
        highlights: readFileSync(join(root, "highlights.scm"), "utf8"),
        injections: readFileSync(join(root, "injections.scm"), "utf8"),
      },
    };
  }
  // The packaged XML scanner traps on <a/>. Its queries are still valid.
  const wasm =
    isPackageGrammar(id) && id !== "xml"
      ? getWasmPath(id)
      : join(localRoot, "vendor", id + ".wasm");
  return {
    wasm: readFileSync(wasm),
    queries: grammarQueries(id, join(localRoot, "queries")),
  };
}
