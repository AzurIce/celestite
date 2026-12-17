import { getFileExtension } from "../../../shared/languages";
import type { NoteDocument } from "../types";
import type {
  EditorProviderDefinition,
  EditorResolver,
  EditorRole,
} from "./types";

const ROLE_ORDER: Record<EditorRole, number> = {
  default: 0,
  option: 1,
  fallback: 2,
};

function matchesProvider(
  provider: EditorProviderDefinition,
  doc: NoteDocument,
): boolean {
  if (provider.canOpen) {
    return provider.canOpen(doc);
  }
  if (provider.extensions && provider.extensions.length > 0) {
    const ext = getFileExtension(doc.name);
    return provider.extensions.includes(ext);
  }
  return provider.role === "fallback";
}

/**
 * Simple, replaceable default EditorResolver:
 * - No numeric priority arms race; orders strictly by semantic role
 *   (`default` -> `option` -> `fallback`), preserving registration order within a role.
 * - Exposes every matching editor directly so any multi-view file can switch freely.
 */
export function createEditorResolver(
  providers: readonly EditorProviderDefinition[],
): EditorResolver {
  const byId = new Map<string, EditorProviderDefinition>();
  const ordered = [...providers].sort(
    (a, b) => ROLE_ORDER[a.role] - ROLE_ORDER[b.role],
  );

  for (const provider of ordered) {
    byId.set(provider.id, provider);
  }

  const getProvider = (editorId: string) => byId.get(editorId);

  const getAvailableEditors = (doc: NoteDocument): EditorProviderDefinition[] =>
    ordered.filter((provider) => matchesProvider(provider, doc));

  const resolveDefault = (
    doc: NoteDocument,
  ): EditorProviderDefinition | undefined => {
    const available = getAvailableEditors(doc);
    if (available.length > 0) return available[0];
    return ordered.find((p) => p.role === "fallback") ?? ordered[0];
  };

  const canOpenWith = (editorId: string, doc: NoteDocument): boolean => {
    const provider = byId.get(editorId);
    return provider ? matchesProvider(provider, doc) : false;
  };

  return {
    getProvider,
    getAvailableEditors,
    resolveDefault,
    canOpenWith,
  };
}
