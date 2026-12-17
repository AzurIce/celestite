import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  getAvailableQueries,
  getQueryPath,
  type SupportedLanguage,
} from "tree-sitter-wasm";
import manifest from "tree-sitter-wasm/manifest.json" with { type: "json" };
import type { GrammarFiles } from "../src/shared/grammarFiles";
import { languageForInjection, type GrammarId } from "../src/shared/languages";

export function isPackageGrammar(
  id: GrammarId,
): id is GrammarId & SupportedLanguage {
  return Object.hasOwn(manifest, id);
}

function query(
  id: SupportedLanguage,
  name:
    | "highlights"
    | "injections"
    | "locals"
    | "highlights-params"
    | "highlights-jsx" = "highlights",
) {
  return readFileSync(getQueryPath(id, name), "utf8");
}

// These queries extend those of another grammar. Tree-sitter treats the
// "inherits" directive in the upstream .scm files as a comment.
const bases: Partial<Record<GrammarId, SupportedLanguage[]>> = {
  angular: ["html"],
  cpp: ["c"],
  cuda: ["c", "cpp"],
  glsl: ["c"],
  objc: ["c"],
  razor: ["c_sharp"],
  scss: ["css"],
  templ: ["go"],
  terraform: ["hcl"],
  typescript: ["javascript"],
  tsx: ["javascript"],
  vue: ["html"],
};

// Translate the subset of Lua patterns in the pinned Neovim queries. Unknown
// predicates in web-tree-sitter otherwise behave like unconditional matches.
function webPredicates(source: string) {
  return source
    .replace(/\(#set! @[^)]+\)/g, "")
    .replace(/\(#has-ancestor\? @[\w.]+ (\w+)\)/g, '(#set! ancestor "$1")')
    .replace(/[ \t]+@(?:no)?spell\b/g, "")
    .replace(
      /\(#lua-match\? (@[\w.]+) "([^"]*)"\)/g,
      (_, capture: string, pattern: string) => {
        const js = pattern
          .replaceAll("%u", "A-Z")
          .replaceAll("%d", "0-9")
          .replace(/%([Ss.])/g, "\\\\$1")
          .replaceAll("%-", "-")
          .replaceAll("%%", "%")
          .replaceAll("\\\\if", "\\\\\\\\if");
        return "(#match? " + capture + ' "' + js + '")';
      },
    );
}

// A few bundled queries refer to nodes from a different revision of their
// grammar. Keep the adaptations specific to the locked tree-sitter-wasm build.
function compatibleQuery(id: GrammarId, source: string) {
  switch (id) {
    case "gdscript":
      return source
        .replace("(tool_statement) @keyword", "")
        .replaceAll(
          "(class_definition\n  (body",
          "(class_definition\n  (class_body",
        );
    case "razor":
      return source.replace(
        /^\((?:ignored_directive|directive_\w+)\b.*$/gm,
        "",
      );
    case "haskell":
      return source
        .replace(
          /\(decl\s+\[\s+name:[^\]]+\]\)/,
          "(function name: (variable) @function)\n(signature name: (variable) @function)\n(signature names: (binding_list (variable) @function))",
        )
        .replace("(variable) @type", "(type/variable) @type")
        .replace(
          "((decl/signature) @function",
          "((decl/signature name: (variable) @function)",
        )
        .replaceAll("(decl\n    name:", "(bind\n    name:");
    default:
      return source;
  }
}

function injections(id: SupportedLanguage, root: string) {
  switch (id) {
    case "javascript":
    case "typescript":
    case "tsx":
      // Do not load the JSDoc grammar or parse a tree for every ordinary
      // line comment in a JavaScript or TypeScript file.
      return query("javascript", "injections").replace(
        '(#set! injection.language "jsdoc")',
        '(#match? @injection.content "^/[*][*]") (#set! injection.language "jsdoc")',
      );
    case "terraform":
      return query("hcl", "injections");
    case "html":
    case "angular":
    case "svelte":
    case "vue":
    case "astro": {
      const parts = [
        query("html", "injections"),
        readFileSync(join(root, "html-injections.scm"), "utf8"),
      ];
      if (id === "vue" || id === "astro") parts.push(query(id, "injections"));
      if (id === "svelte")
        parts.push(
          '((raw_text_expr) @injection.content (#set! injection.language "javascript"))',
        );
      return parts.join("\n");
    }
    case "markdown":
      return (
        query(id, "injections") +
        '\n((pipe_table_cell) @injection.content (#set! injection.language "markdown_inline"))'
      );
    case "php":
      return (
        query(id, "injections") +
        '\n((text) @injection.content (#set! injection.language "html"))'
      );
  }
  const path = getAvailableQueries(id).injections;
  if (!path) return;
  const source = readFileSync(path, "utf8");
  // Skip queries that only inject an unavailable grammar (typically "comment").
  const staticLanguages = source.matchAll(
    /#set! injection\.language "([^"]+)"/g,
  );
  if (
    !source.includes("@injection.language") &&
    !source.includes("injection.self") &&
    !Array.from(staticLanguages, (m) => languageForInjection(m[1])).some(
      Boolean,
    )
  )
    return;
  // The upstream predicates omit delimiters around e.g. shell commands in
  // quoted strings. These offsets apply only within the first and last lines.
  return webPredicates(source).replace(
    /\(#offset! @injection\.content 0 (\d+) 0 (-?\d+)\)/g,
    '(#set! injection.offset "$1 $2")',
  );
}

function locals(id: SupportedLanguage) {
  if (id === "javascript") return query(id, "locals");
  if (id === "typescript" || id === "tsx")
    return query("javascript", "locals") + "\n" + query(id, "locals");
}

export function grammarQueries(
  id: GrammarId,
  root: string,
): GrammarFiles["queries"] {
  const packaged = isPackageGrammar(id);
  const parts = (bases[id] ?? []).map((base) => query(base));
  if (packaged) parts.push(query(id));
  if (!packaged || id === "clojure")
    parts.push(readFileSync(join(root, id + ".scm"), "utf8"));
  if (id === "javascript") parts.push(query("javascript", "highlights-params"));
  if (id === "javascript" || id === "tsx")
    parts.push(query("javascript", "highlights-jsx"));
  return {
    highlights: webPredicates(compatibleQuery(id, parts.join("\n"))),
    injections: packaged ? injections(id, root) : undefined,
    locals: packaged ? locals(id) : undefined,
  };
}
