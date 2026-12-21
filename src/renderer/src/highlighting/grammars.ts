import { Language, Parser, Query } from "web-tree-sitter";
import runtimeUrl from "web-tree-sitter/web-tree-sitter.wasm?url";
import { loadGrammarFiles } from "#grammar-files";
import {
  grammarForLanguage,
  type GrammarId,
  type LanguageId,
} from "../../../shared/languages";

export interface Grammar {
  id: GrammarId;
  parser: Parser;
  highlights: Query;
  injections?: Query;
  locals?: Query;
}

let initialized: Promise<void> | undefined;
const loaded = new Map<GrammarId, Promise<Grammar>>();

async function compile(id: GrammarId): Promise<Grammar> {
  const files = loadGrammarFiles(id);
  initialized ??= Parser.init({ locateFile: () => runtimeUrl }).catch(
    (error) => {
      initialized = undefined;
      throw error;
    },
  );
  const [
    {
      wasm,
      queries: { highlights, injections, locals },
    },
  ] = await Promise.all([files, initialized]);
  const language = await Language.load(wasm);
  return {
    id,
    highlights: new Query(language, highlights),
    injections: injections ? new Query(language, injections) : undefined,
    locals: locals ? new Query(language, locals) : undefined,
    parser: new Parser().setLanguage(language),
  };
}

// A parser can serve many documents. Only their trees carry document state.
export function loadGrammar(language: LanguageId): Promise<Grammar> {
  const id = grammarForLanguage(language);
  let promise = loaded.get(id);
  if (!promise) {
    promise = compile(id).catch((error) => {
      loaded.delete(id);
      throw error;
    });
    loaded.set(id, promise);
  }
  return promise;
}
