import { getFileExtension } from "../../../shared/languages";
import type { NoteDocument } from "../types";
import type {
  DynamicEditorProviderSource,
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

export interface EditorResolverOptions {
  dynamicSources?: readonly DynamicEditorProviderSource[];
}

/**
 * Simple, replaceable default EditorResolver:
 * - No numeric priority arms race; orders strictly by semantic role
 *   (`default` -> `option` -> `fallback`), preserving registration order within a role.
 * - Exposes every matching editor directly so any multi-view file can switch freely.
 * - Supports dynamic runtime provider sources (e.g. package-declared views).
 */
export function createEditorResolver(
  providers: readonly EditorProviderDefinition[],
  options: EditorResolverOptions = {},
): EditorResolver {
  const dynamicSources = options.dynamicSources ?? [];
  const byId = new Map<string, EditorProviderDefinition>();
  const ordered = [...providers].sort(
    (a, b) => ROLE_ORDER[a.role] - ROLE_ORDER[b.role],
  );

  for (const provider of ordered) {
    byId.set(provider.id, provider);
  }

  const getProvider = (
    editorId: string,
  ): EditorProviderDefinition | undefined => {
    const staticProvider = byId.get(editorId);
    if (staticProvider) return staticProvider;
    for (const source of dynamicSources) {
      const dynamicProvider = source.getProviderById(editorId);
      if (dynamicProvider) return dynamicProvider;
    }
    return undefined;
  };

  const getAvailableEditors = (
    doc: NoteDocument,
  ): EditorProviderDefinition[] => {
    const staticMatches = ordered.filter((provider) =>
      matchesProvider(provider, doc),
    );
    if (dynamicSources.length === 0) return staticMatches;

    const seenIds = new Set(staticMatches.map((p) => p.id));
    const dynamicMatches: EditorProviderDefinition[] = [];
    for (const source of dynamicSources) {
      for (const provider of source.getProvidersForDoc(doc)) {
        if (seenIds.has(provider.id)) continue;
        if (!matchesProvider(provider, doc)) continue;
        seenIds.add(provider.id);
        dynamicMatches.push(provider);
      }
    }

    if (dynamicMatches.length === 0) return staticMatches;

    return [...staticMatches, ...dynamicMatches].sort(
      (a, b) => ROLE_ORDER[a.role] - ROLE_ORDER[b.role],
    );
  };

  const resolveDefault = (
    doc: NoteDocument,
  ): EditorProviderDefinition | undefined => {
    const available = getAvailableEditors(doc);
    if (available.length > 0) return available[0];
    return ordered.find((p) => p.role === "fallback") ?? ordered[0];
  };

  const canOpenWith = (editorId: string, doc: NoteDocument): boolean => {
    const provider = getProvider(editorId);
    return provider ? matchesProvider(provider, doc) : false;
  };

  return {
    getProvider,
    getAvailableEditors,
    resolveDefault,
    canOpenWith,
  };
}
