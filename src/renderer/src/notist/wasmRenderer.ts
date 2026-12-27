import type {
  BlockWire,
  CodeBlockRef,
  InlineWire,
  JsRenderHooks,
  MathMode,
  RenderDocumentOptions as WasmRenderDocumentOptions,
  RenderDocumentResult as WasmRenderDocumentResult,
  RenderManifest,
  RenderOptions as WasmRenderOptions,
  RenderPreset,
} from "@notist/html-wasm";
import { codeHighlightCache } from "../highlighting/codeBlocks";
import { getTransport } from "../transport";
import type { WidgetIrPayload } from "./types";

export type NotistHtmlWasmModule = typeof import("@notist/html-wasm");

let loadedModule: NotistHtmlWasmModule | null = null;
let loadPromise: Promise<NotistHtmlWasmModule> | null = null;

/**
 * Lazily loads and initializes the singleton `@notist/html-wasm` instance.
 * - Never imported eagerly on app startup (keeps first paint unblocked).
 * - Shared across reader, live preview, Orca cards, and all dynamic package views.
 * - Uses `celestite-file://notist-wasm/...` in Electron / desktop-remote and
 *   `/notist-wasm/...` in headless web/mobile; falls back to Bun's file loader in tests.
 */
export async function getNotistHtmlWasm(
  explicitInput?:
    RequestInfo | URL | Response | BufferSource | WebAssembly.Module,
): Promise<NotistHtmlWasmModule> {
  if (loadedModule) {
    return loadedModule;
  }
  if (!loadPromise) {
    loadPromise = (async () => {
      const mod = await import("@notist/html-wasm");
      let input = explicitInput;
      const isBunRuntime = "Bun" in globalThis;
      if (
        input === undefined &&
        typeof window !== "undefined" &&
        !isBunRuntime
      ) {
        input = getTransport().assets.notistHtmlWasmUrl();
      }
      await mod.initNotistHtml(input);
      loadedModule = mod;
      return mod;
    })().catch((err) => {
      loadPromise = null;
      throw err;
    });
  }
  return loadPromise;
}

export function getNotistHtmlWasmSync(): NotistHtmlWasmModule | null {
  return loadedModule;
}

/**
 * Builds a `webComponentTag` hook that rewrites hot-reloaded logical custom
 * element tags (e.g. `notist-foo` -> `notist-foo-r2`) directly inside Rust
 * HTML emission, avoiding DOM `<template>` re-parsing.
 */
export function buildTagOverrideHook(
  manifest: RenderManifest | undefined,
  tagMap: ReadonlyMap<string, string> | undefined,
  userHook?: JsRenderHooks["webComponentTag"],
): JsRenderHooks["webComponentTag"] | undefined {
  const hasTagMap = Boolean(tagMap && tagMap.size > 0);
  if (!hasTagMap && !userHook) return undefined;

  return (module: string, name: string) => {
    if (userHook) {
      const custom = userHook(module, name);
      if (custom !== undefined && custom !== null) {
        return custom;
      }
    }
    if (!hasTagMap || !tagMap) return null;

    const key = `${module}::${name}`;
    let logicalTag = manifest?.componentTags?.[key];
    if (!logicalTag && manifest?.components) {
      const matched = manifest.components.find(
        (c) =>
          c.name === name &&
          (c.modulePath === module ||
            c.modulePath.endsWith(`/${module}`) ||
            module.endsWith(`/${c.modulePath}`)),
      );
      logicalTag = matched?.tag;
    }
    if (!logicalTag) return null;
    return tagMap.get(logicalTag) ?? null;
  };
}

export function mergeRenderHooksWithDefaults(options: {
  manifest?: RenderManifest;
  tagMap?: ReadonlyMap<string, string>;
  hooks?: JsRenderHooks;
  useHighlightCache?: boolean;
}): JsRenderHooks | undefined {
  const { manifest, tagMap, hooks, useHighlightCache = true } = options;
  const webComponentTag = buildTagOverrideHook(
    manifest,
    tagMap,
    hooks?.webComponentTag,
  );
  const highlightCode =
    hooks?.highlightCode ??
    (useHighlightCache
      ? (lang: string, text: string) =>
          codeHighlightCache.getByLangText(lang, text) ?? null
      : undefined);

  const merged: JsRenderHooks = {
    ...(hooks ?? {}),
    ...(webComponentTag ? { webComponentTag } : {}),
    ...(highlightCode ? { highlightCode } : {}),
  };

  return Object.keys(merged).length > 0 ? merged : undefined;
}

export interface RenderEvaluatedDocumentParams {
  ir: BlockWire;
  manifest?: RenderManifest;
  docPath?: string;
  assetBaseUrl?: string | null;
  source?: string;
  sourceMap?: boolean;
  mathMode?: MathMode;
  preset?: RenderPreset;
  sectionize?: boolean;
  collectCodeBlocks?: boolean;
  enableLayoutAnnotations?: boolean;
  prehighlighted?: Record<string, string>;
  tagMap?: ReadonlyMap<string, string>;
  hooks?: JsRenderHooks;
  useHighlightCache?: boolean;
}

export async function renderEvaluatedDocumentWithWasm(
  params: RenderEvaluatedDocumentParams,
): Promise<WasmRenderDocumentResult> {
  const wasm = await getNotistHtmlWasm();
  const hooks = mergeRenderHooksWithDefaults({
    manifest: params.manifest,
    tagMap: params.tagMap,
    hooks: params.hooks,
    useHighlightCache: params.useHighlightCache ?? !params.prehighlighted,
  });

  const renderOpts: WasmRenderDocumentOptions = {
    manifest: params.manifest,
    preset: params.preset ?? "preview",
    ...(params.docPath !== undefined ? { docPath: params.docPath } : {}),
    ...(params.assetBaseUrl !== undefined
      ? { assetBaseUrl: params.assetBaseUrl }
      : {}),
    ...(params.source !== undefined ? { source: params.source } : {}),
    ...(params.sourceMap !== undefined ? { sourceMap: params.sourceMap } : {}),
    mathMode: params.mathMode ?? "raw",
    ...(params.sectionize !== undefined
      ? { sectionize: params.sectionize }
      : {}),
    ...(params.collectCodeBlocks !== undefined
      ? { collectCodeBlocks: params.collectCodeBlocks }
      : {}),
    ...(params.enableLayoutAnnotations !== undefined
      ? { enableLayoutAnnotations: params.enableLayoutAnnotations }
      : {}),
    ...(params.prehighlighted ? { prehighlighted: params.prehighlighted } : {}),
    ...(hooks ? { hooks } : {}),
  };

  return wasm.renderDocument(params.ir, renderOpts);
}

export interface RenderEvaluatedWidgetParams {
  ir: WidgetIrPayload;
  manifest?: RenderManifest;
  docPath?: string;
  assetBaseUrl?: string | null;
  mathMode?: MathMode;
  preset?: RenderPreset;
  tagMap?: ReadonlyMap<string, string>;
  hooks?: JsRenderHooks;
  useHighlightCache?: boolean;
}

export async function renderEvaluatedWidgetWithWasm(
  params: RenderEvaluatedWidgetParams,
): Promise<string> {
  const wasm = await getNotistHtmlWasm();
  const hooks = mergeRenderHooksWithDefaults({
    manifest: params.manifest,
    tagMap: params.tagMap,
    hooks: params.hooks,
    useHighlightCache: params.useHighlightCache ?? true,
  });

  const renderOpts: WasmRenderOptions = {
    manifest: params.manifest,
    preset: params.preset ?? "preview",
    ...(params.docPath !== undefined ? { docPath: params.docPath } : {}),
    ...(params.assetBaseUrl !== undefined
      ? { assetBaseUrl: params.assetBaseUrl }
      : {}),
    mathMode: params.mathMode ?? "raw",
    ...(hooks ? { hooks } : {}),
  };

  if (params.ir.level === "inline") {
    return wasm.renderInline(params.ir.value as InlineWire, renderOpts);
  }
  return wasm.renderBlock(params.ir.value as BlockWire, renderOpts);
}

export async function collectCodeBlocksWithWasm(
  ir: BlockWire,
): Promise<CodeBlockRef[]> {
  const wasm = await getNotistHtmlWasm();
  return wasm.collectCodeBlocks(ir);
}
