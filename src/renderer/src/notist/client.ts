import { createSignal } from "solid-js";
import type { WorkspaceChangeEvent } from "../../../shared/ipc";
import { buildWorkspaceFileUrl } from "../editors/media";
import { getLspClient, relPathToFileUri } from "../lsp/client";
import { isNotistVirtualUri } from "../lsp/virtualUri";
import { getTransport } from "../transport";
import {
  buildPackageViewEditorId,
  buildPackageViewKey,
  DEFAULT_PACKAGE_VIEW_INSPECT_MAX_NODES,
  extractCelestiteViewForAnnotation,
  extractCelestiteViewsFromModule,
  extractDeclaredViewsFromEvaluate,
  extractDeclaredViewsFromInspect,
  shouldFallbackInspectMaxNodes,
  type CelestiteViewDefinition,
  type DeclaredViewAnnotation,
  type DiscoveredPackageView,
  type NotistComponentModule,
} from "./packageViews";
import {
  buildNotistComponentCandidates,
  buildNotistRevisionRelPath,
  extractNotistLivePreviewCaps,
  getWorkspaceAssetBaseUrl,
  isNotistBroadComponentAssetPath,
  isNotistComponentAssetPath,
  isNotistDependencyPath,
  isNotistManifestPath,
  isPackageMountPath,
  normalizeNotistRelPath,
  NOTIST_PKG_MOUNT_PREFIX,
  WORKSPACE_ASSET_BASE_URL,
} from "./protocol";
import type {
  EditorDocument,
  EvaluateDocumentOptions,
  EvaluateDocumentResponse,
  InspectDocumentOptions,
  InspectDocumentResponse,
  NotistLspLivePreviewCaps,
  PreviewWidgetsOutput,
  ReadPackageAssetResponse,
  ReadVirtualDocumentResponse,
  RenderDocumentOptions,
  RenderDocumentResponse,
  RequiredComponent,
} from "./types";
import {
  renderEvaluatedDocumentWithWasm,
  renderEvaluatedWidgetWithWasm,
} from "./wasmRenderer";

export { extractNotistLivePreviewCaps, WORKSPACE_ASSET_BASE_URL };

const NOTIST_SERVER_ID = "notist";
const EVAL_CACHE_MAX_ENTRIES = 16;
const EVAL_CACHE_TTL_MS = 2_500;

interface EvalCacheEntry {
  response: EvaluateDocumentResponse;
  storedAt: number;
}

function hashEvalText(text: string | undefined): string {
  if (text === undefined) return "\x01live";
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193 ^ 0x9e3779b9;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= code ^ (i & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `${(h1 >>> 0).toString(16)}${(h2 >>> 0).toString(16)}-${text.length}`;
}

export interface ComponentRuntimeState {
  rev: number;
  activeTag: string;
  dirty: boolean;
  assetHash?: string;
}

interface InternalComponentState extends ComponentRuntimeState {
  comp: RequiredComponent;
  loaded: boolean;
  views: CelestiteViewDefinition[];
}

interface InternalViewEntryState {
  assetPath: string;
  rev: number;
  dirty: boolean;
  assetHash?: string;
  loaded: boolean;
  module: NotistComponentModule | null;
}

interface DocumentComponentRecord {
  fromRender: RequiredComponent[];
  fromWidgets: RequiredComponent[];
}

export interface NotistClientOptions {
  importModule?: (url: string) => Promise<NotistComponentModule>;
}

const defaultImportModule = (url: string) =>
  import(/* @vite-ignore */ url) as Promise<NotistComponentModule>;

function extractPackageInnerPath(pkgPath: string): string | null {
  const clean = normalizeNotistRelPath(pkgPath);
  if (!clean.startsWith(NOTIST_PKG_MOUNT_PREFIX)) return null;
  const rest = clean.slice(NOTIST_PKG_MOUNT_PREFIX.length);
  const slashIdx = rest.indexOf("/");
  if (slashIdx <= 0 || slashIdx >= rest.length - 1) return null;
  return rest.slice(slashIdx + 1);
}

function getDirName(relPath: string): string {
  const idx = relPath.lastIndexOf("/");
  return idx > 0 ? relPath.slice(0, idx) : "";
}

function doesAssetPathMatchEntryPath(
  changedPath: string,
  entryPath: string,
): boolean {
  const cleanEntry = normalizeNotistRelPath(entryPath);
  if (!cleanEntry) return false;

  if (isPackageMountPath(cleanEntry)) {
    const innerRel = extractPackageInnerPath(cleanEntry);
    if (!innerRel) return false;
    if (changedPath === innerRel || changedPath.endsWith(`/${innerRel}`)) {
      return true;
    }
    const innerDir = getDirName(innerRel);
    if (
      innerDir &&
      (changedPath.startsWith(`${innerDir}/`) ||
        changedPath.includes(`/${innerDir}/`))
    ) {
      return true;
    }
    return false;
  }

  if (changedPath === cleanEntry) {
    return true;
  }
  const entryDir = getDirName(cleanEntry);
  if (entryDir && changedPath.startsWith(`${entryDir}/`)) {
    return true;
  }
  return false;
}

function doesAssetPathMatchComponent(
  changedPath: string,
  comp: RequiredComponent,
  componentsDir: string,
): boolean {
  const candidates = buildNotistComponentCandidates(comp, componentsDir);
  for (const candidate of candidates) {
    const cleanCandidate = normalizeNotistRelPath(candidate);
    if (!cleanCandidate) continue;

    if (isPackageMountPath(cleanCandidate)) {
      if (doesAssetPathMatchEntryPath(changedPath, cleanCandidate)) {
        return true;
      }
    } else {
      if (changedPath === cleanCandidate) {
        return true;
      }
      const candidateDir = getDirName(cleanCandidate);
      if (
        candidateDir &&
        candidateDir !== componentsDir &&
        changedPath.startsWith(`${candidateDir}/`)
      ) {
        return true;
      }
    }
  }
  return false;
}

function rewriteCustomElementTagsFallback(
  html: string,
  normalizedMap: ReadonlyMap<string, string>,
): string {
  let out = "";
  let i = 0;
  const len = html.length;

  while (i < len) {
    const lt = html.indexOf("<", i);
    if (lt === -1) {
      out += html.slice(i);
      break;
    }
    out += html.slice(i, lt);

    // Preserve HTML comments verbatim
    if (html.startsWith("<!--", lt)) {
      const end = html.indexOf("-->", lt + 4);
      if (end === -1) {
        out += html.slice(lt);
        break;
      }
      out += html.slice(lt, end + 3);
      i = end + 3;
      continue;
    }

    // Parse opening or closing tag token
    let p = lt + 1;
    const isClosing = html[p] === "/";
    if (isClosing) p += 1;

    const nameStart = p;
    if (p < len && /[A-Za-z]/.test(html[p])) {
      p += 1;
      while (p < len && /[A-Za-z0-9-]/.test(html[p])) {
        p += 1;
      }
    }

    const tagName = html.slice(nameStart, p);
    const nextCh = html[p];
    if (
      !tagName ||
      (nextCh !== undefined &&
        nextCh !== ">" &&
        nextCh !== "/" &&
        !/\s/.test(nextCh))
    ) {
      out += "<";
      i = lt + 1;
      continue;
    }

    // Scan to closing `>` respecting quoted attribute values
    let q: '"' | "'" | null = null;
    let gt = p;
    while (gt < len) {
      const ch = html[gt];
      if (q) {
        if (ch === q) q = null;
      } else if (ch === '"' || ch === "'") {
        q = ch;
      } else if (ch === ">") {
        break;
      }
      gt += 1;
    }

    if (gt >= len) {
      out += html.slice(lt);
      break;
    }

    const lowerTag = tagName.toLowerCase();
    const replacement = normalizedMap.get(lowerTag);
    if (replacement) {
      out += `${isClosing ? "</" : "<"}${replacement}${html.slice(p, gt + 1)}`;
    } else {
      out += html.slice(lt, gt + 1);
    }
    i = gt + 1;

    // Skip raw text content inside <script> or <style>
    if (!isClosing && (lowerTag === "script" || lowerTag === "style")) {
      const closeRe = new RegExp(`</${lowerTag}\\s*>`, "i");
      const tail = html.slice(i);
      const closeMatch = closeRe.exec(tail);
      if (!closeMatch) {
        out += tail;
        break;
      }
      const closeEnd = i + closeMatch.index + closeMatch[0].length;
      out += html.slice(i, closeEnd);
      i = closeEnd;
    }
  }

  return out;
}

/**
 * Safely rewrites custom element tag names in an HTML fragment using an inert
 * `<template>` DOM traversal (preserving all attributes, text nodes, comments,
 * Light DOM, and nested slots without touching prose text).
 */
export function rewriteCustomElementTags(
  html: string,
  tagMap: ReadonlyMap<string, string>,
): string {
  if (!html || tagMap.size === 0) return html;

  const normalizedMap = new Map<string, string>();
  for (const [from, to] of tagMap) {
    const f = from.toLowerCase();
    const t = to.toLowerCase();
    if (f && t && f !== t) {
      normalizedMap.set(f, t);
    }
  }
  if (normalizedMap.size === 0) return html;

  if (
    typeof document !== "undefined" &&
    typeof document.createElement === "function"
  ) {
    const tpl = document.createElement("template");
    tpl.innerHTML = html;
    const ownerDoc = tpl.content.ownerDocument ?? document;

    const rewriteContainer = (root: DocumentFragment | Element): void => {
      const children = Array.from(root.childNodes);
      for (const child of children) {
        if (child.nodeType !== 1) continue;
        const el = child as Element;

        rewriteContainer(el);
        if (el.tagName.toLowerCase() === "template" && "content" in el) {
          rewriteContainer((el as HTMLTemplateElement).content);
        }

        const replacementTag = normalizedMap.get(el.tagName.toLowerCase());
        if (replacementTag) {
          const next = ownerDoc.createElement(replacementTag);
          for (const attr of Array.from(el.attributes)) {
            next.setAttribute(attr.name, attr.value);
          }
          while (el.firstChild) {
            next.appendChild(el.firstChild);
          }
          el.replaceWith(next);
        }
      }
    };

    rewriteContainer(tpl.content);
    return tpl.innerHTML;
  }

  return rewriteCustomElementTagsFallback(html, normalizedMap);
}

/**
 * Thin live-preview & protocol adapter over the external `notist lsp` server.
 * Delegates `notist/editorDecor`, `notist/evalWidgets`, `notist/renderDocument`,
 * `notist/readPackageAsset`, and `notist/readVirtualDocument` over JSON-RPC stdio
 * and registers required Web Components on demand in the renderer.
 */
export class NotistClient {
  private readonly componentStates = new Map<string, InternalComponentState>();
  private readonly loadingComponents = new Map<string, Promise<void>>();
  private readonly docComponents = new Map<string, DocumentComponentRecord>();
  private readonly viewEntryStates = new Map<string, InternalViewEntryState>();
  private readonly loadingViewEntries = new Map<string, Promise<void>>();
  private readonly docDeclaredViews = new Map<
    string,
    DeclaredViewAnnotation[]
  >();
  private readonly usedViewEntryRevs = new Map<string, number>();
  private readonly inflightProbes = new Map<
    string,
    { key: string; promise: Promise<DiscoveredPackageView[]> }
  >();
  private readonly evalCache = new Map<string, EvalCacheEntry>();
  private readonly inflightEvaluations = new Map<
    string,
    Promise<EvaluateDocumentResponse | null>
  >();
  private readonly importModule: (
    url: string,
  ) => Promise<NotistComponentModule>;
  private readonly hasCustomImporter: boolean;
  private readonly getPackageViewsVersion: () => number;
  private readonly setPackageViewsVersion: (
    updater: (prev: number) => number,
  ) => number;
  private workspaceEpoch = 0;
  private hotReloadVersion = 0;
  private componentsDir = "";
  private unsubscribeFs: (() => void) | null = null;
  private readonly changeListeners = new Set<() => void>();
  private readonly hotReloadListeners = new Set<() => void>();
  private readonly packageViewListeners = new Set<() => void>();

  constructor(options: NotistClientOptions = {}) {
    this.importModule = options.importModule ?? defaultImportModule;
    this.hasCustomImporter = Boolean(options.importModule);
    const [version, setVersion] = createSignal(0);
    this.getPackageViewsVersion = version;
    this.setPackageViewsVersion = setVersion;
  }

  private bumpPackageViewsVersion(): void {
    this.setPackageViewsVersion((v) => v + 1);
    for (const listener of this.packageViewListeners) {
      listener();
    }
  }

  private getMergedDocumentComponents(relPath: string): RequiredComponent[] {
    const norm = normalizeNotistRelPath(relPath);
    if (!norm) return [];
    const rec = this.docComponents.get(norm);
    if (!rec) return [];
    const merged: RequiredComponent[] = [];
    const seenTags = new Set<string>();
    for (const comp of rec.fromRender) {
      if (!comp.tag || seenTags.has(comp.tag)) continue;
      seenTags.add(comp.tag);
      merged.push(comp);
    }
    for (const comp of rec.fromWidgets) {
      if (!comp.tag || seenTags.has(comp.tag)) continue;
      seenTags.add(comp.tag);
      merged.push(comp);
    }
    return merged;
  }

  private static componentsSignature(
    comps: readonly RequiredComponent[],
  ): string {
    return comps
      .map((c) => `${c.tag}\0${c.modulePath}\0${c.name}\0${c.entryPath ?? ""}`)
      .join("\n");
  }

  private recordDocumentComponents(
    relPath: string | undefined,
    components: readonly RequiredComponent[],
    source: "render" | "widgets",
  ): void {
    if (!relPath) return;
    const norm = normalizeNotistRelPath(relPath);
    if (!norm) return;
    const prevMerged = this.getMergedDocumentComponents(norm);
    const prevSig = NotistClient.componentsSignature(prevMerged);

    const existing = this.docComponents.get(norm) ?? {
      fromRender: [],
      fromWidgets: [],
    };
    const nextList = components.filter((c) => Boolean(c?.tag));
    if (source === "render") {
      existing.fromRender = nextList;
      // Full document render is authoritative; clear stale widget-only entries.
      existing.fromWidgets = [];
    } else {
      existing.fromWidgets = nextList;
    }

    if (existing.fromRender.length === 0 && existing.fromWidgets.length === 0) {
      this.docComponents.delete(norm);
    } else {
      this.docComponents.set(norm, existing);
    }

    const nextSig = NotistClient.componentsSignature(
      this.getMergedDocumentComponents(norm),
    );
    if (nextSig !== prevSig) {
      this.bumpPackageViewsVersion();
    }
  }

  private static declaredViewsSignature(
    views: readonly DeclaredViewAnnotation[],
  ): string {
    return views
      .map(
        (v) =>
          `${v.viewKey}\0${v.id}\0${v.title}\0${v.assetPath}\0${v.assetHash ?? ""}\0${v.componentModulePath}`,
      )
      .join("\n");
  }

  private recordDocumentDeclaredViews(
    relPath: string | undefined,
    declared: readonly DeclaredViewAnnotation[],
  ): void {
    if (!relPath) return;
    const norm = normalizeNotistRelPath(relPath);
    if (!norm) return;
    const prev = this.docDeclaredViews.get(norm) ?? [];
    const prevSig = NotistClient.declaredViewsSignature(prev);
    const next = Array.from(declared);
    if (next.length === 0) {
      this.docDeclaredViews.delete(norm);
    } else {
      this.docDeclaredViews.set(norm, next);
    }
    const nextSig = NotistClient.declaredViewsSignature(next);
    if (nextSig !== prevSig) {
      this.bumpPackageViewsVersion();
    }
  }

  private ensureWorkspaceListener(): void {
    if (this.unsubscribeFs || typeof window === "undefined") {
      return;
    }
    const transport = getTransport();
    this.unsubscribeFs = transport.onWorkspaceChanged((event) => {
      this.handleWorkspaceChanged(event);
    });
  }

  private notifyDependencyChanged(): void {
    for (const listener of this.changeListeners) {
      listener();
    }
  }

  private bumpHotReloadVersion(): void {
    this.hotReloadVersion += 1;
    this.evalCache.clear();
    for (const listener of this.hotReloadListeners) {
      listener();
    }
  }

  private markAllComponentsDirty(): void {
    for (const state of this.componentStates.values()) {
      state.dirty = true;
    }
    for (const state of this.viewEntryStates.values()) {
      state.dirty = true;
    }
  }

  private markComponentsDirtyForPaths(rawPaths: readonly string[]): void {
    if (this.componentStates.size === 0 && this.viewEntryStates.size === 0) {
      return;
    }

    for (const raw of rawPaths) {
      const cleanPath = normalizeNotistRelPath(raw);
      if (!cleanPath) continue;

      if (isNotistManifestPath(cleanPath)) {
        this.markAllComponentsDirty();
        return;
      }

      if (!isNotistComponentAssetPath(cleanPath)) {
        continue;
      }

      if (this.componentStates.size > 0) {
        let matchedAnyComp = false;
        for (const state of this.componentStates.values()) {
          if (
            doesAssetPathMatchComponent(
              cleanPath,
              state.comp,
              this.componentsDir,
            )
          ) {
            state.dirty = true;
            matchedAnyComp = true;
          }
        }
        if (!matchedAnyComp && isNotistBroadComponentAssetPath(cleanPath)) {
          for (const state of this.componentStates.values()) {
            state.dirty = true;
          }
        }
      }

      if (this.viewEntryStates.size > 0) {
        let matchedAnyView = false;
        for (const state of this.viewEntryStates.values()) {
          if (doesAssetPathMatchEntryPath(cleanPath, state.assetPath)) {
            state.dirty = true;
            matchedAnyView = true;
          }
        }
        if (!matchedAnyView && isNotistBroadComponentAssetPath(cleanPath)) {
          for (const state of this.viewEntryStates.values()) {
            state.dirty = true;
          }
        }
      }
    }
  }

  /**
   * Processes a `WORKSPACE_CHANGED` event from the main process watcher,
   * dirtying only affected components while avoiding reloads on unrelated edits
   * such as regular Markdown notes.
   */
  handleWorkspaceChanged(event?: WorkspaceChangeEvent): void {
    this.evalCache.clear();
    if (!event || event.hasUnknownChanges) {
      this.markAllComponentsDirty();
      this.bumpHotReloadVersion();
      this.notifyDependencyChanged();
      return;
    }
    if (event.changes.length === 0) return;
    const paths = event.changes.map((c) => c.path);
    this.markComponentsDirtyForPaths(paths);
    if (paths.some((p) => isNotistDependencyPath(p))) {
      this.bumpHotReloadVersion();
    }
    this.notifyDependencyChanged();
  }

  /**
   * Notifies the client that specific workspace-relative Notist dependency or
   * component asset files were saved in-app (bypassing watcher self-write suppression).
   */
  notifyDependencyFilesChanged(relPaths: readonly string[]): void {
    const cleaned = relPaths
      .map((p) => normalizeNotistRelPath(p))
      .filter(Boolean);
    if (cleaned.length === 0) return;
    this.markComponentsDirtyForPaths(cleaned);
    if (cleaned.some((p) => isNotistDependencyPath(p))) {
      this.bumpHotReloadVersion();
    }
    this.notifyDependencyChanged();
  }

  /**
   * Explicitly triggers live-preview widget re-evaluation when external disk
   * reconciliation discovers a change (e.g. on focus/tab switch fallback).
   * Does not force-dirty loaded components; relies on `assetHash` when provided
   * by the LSP so unchanged components are not needlessly remounted.
   */
  notifyExternalChange(): void {
    this.evalCache.clear();
    this.notifyDependencyChanged();
  }

  getComponentState(logicalTag: string): ComponentRuntimeState | undefined {
    const state = this.componentStates.get(logicalTag);
    if (!state) return undefined;
    return {
      rev: state.rev,
      activeTag: state.activeTag,
      dirty: state.dirty,
      assetHash: state.assetHash,
    };
  }

  onDependencyChanged(listener: () => void): () => void {
    this.ensureWorkspaceListener();
    this.changeListeners.add(listener);
    return () => {
      this.changeListeners.delete(listener);
    };
  }

  /**
   * Monotonic counter incremented when Notist manifests, `.not` modules,
   * component assets, `componentsDir`, or active component revisions change.
   * Ordinary Markdown note edits do not increment this counter.
   */
  getHotReloadVersion(): number {
    return this.hotReloadVersion;
  }

  onHotReload(listener: () => void): () => void {
    this.ensureWorkspaceListener();
    this.hotReloadListeners.add(listener);
    return () => {
      this.hotReloadListeners.delete(listener);
    };
  }

  onPackageViewsChanged(listener: () => void): () => void {
    this.ensureWorkspaceListener();
    this.packageViewListeners.add(listener);
    return () => {
      this.packageViewListeners.delete(listener);
    };
  }

  /**
   * Reactively returns all discovered views for `relPath`, prioritizing
   * first-class `@!View` document annotations and falling back to legacy
   * `[[component]]` `celestiteView` exports (deduplicated by `viewKey` and
   * matching entry/module + id).
   */
  getDocumentPackageViews(relPath: string): DiscoveredPackageView[] {
    this.getPackageViewsVersion();
    const norm = normalizeNotistRelPath(relPath);
    if (!norm) return [];

    const discovered: DiscoveredPackageView[] = [];
    const seenKeys = new Set<string>();
    const seenEntryViewPairs = new Set<string>();

    const declaredViews = this.docDeclaredViews.get(norm) ?? [];
    for (const decl of declaredViews) {
      if (seenKeys.has(decl.viewKey)) continue;
      const entryState = this.viewEntryStates.get(decl.assetPath);
      if (!entryState || !entryState.loaded || !entryState.module) continue;
      const definition = extractCelestiteViewForAnnotation(entryState.module, {
        id: decl.id,
        title: decl.title,
      });
      if (!definition) continue;

      seenKeys.add(decl.viewKey);
      seenEntryViewPairs.add(`${decl.assetPath}\0${definition.id}`);
      if (decl.componentModulePath) {
        seenEntryViewPairs.add(`${decl.componentModulePath}\0${definition.id}`);
      }
      discovered.push({
        viewKey: decl.viewKey,
        editorId: buildPackageViewEditorId(decl.viewKey),
        componentTag: "",
        componentModulePath: decl.componentModulePath,
        componentName: decl.id,
        entryPath: decl.assetPath,
        source: "view-annotation",
        revision: entryState.rev,
        definition,
      });
    }

    const comps = this.getMergedDocumentComponents(norm);
    for (const comp of comps) {
      const state = this.componentStates.get(comp.tag);
      if (!state || state.views.length === 0) continue;
      const normEntry = normalizeNotistRelPath(comp.entryPath);
      for (const definition of state.views) {
        const viewKey = buildPackageViewKey(comp, definition.id);
        if (seenKeys.has(viewKey)) continue;
        if (
          (normEntry &&
            seenEntryViewPairs.has(`${normEntry}\0${definition.id}`)) ||
          (comp.modulePath &&
            seenEntryViewPairs.has(`${comp.modulePath}\0${definition.id}`))
        ) {
          continue;
        }
        seenKeys.add(viewKey);
        discovered.push({
          viewKey,
          editorId: buildPackageViewEditorId(viewKey),
          componentTag: comp.tag,
          componentModulePath: comp.modulePath,
          componentName: comp.name,
          ...(normEntry ? { entryPath: normEntry } : {}),
          source: "component",
          revision: state.rev,
          definition,
        });
      }
    }
    return discovered;
  }

  /**
   * Reactively returns all currently registered dynamic views across all
   * discovered `@!View` annotations and loaded legacy Notist components.
   */
  getAllRegisteredPackageViews(): DiscoveredPackageView[] {
    this.getPackageViewsVersion();
    const discovered: DiscoveredPackageView[] = [];
    const seenKeys = new Set<string>();
    const seenEntryViewPairs = new Set<string>();

    for (const declaredViews of this.docDeclaredViews.values()) {
      for (const decl of declaredViews) {
        if (seenKeys.has(decl.viewKey)) continue;
        const entryState = this.viewEntryStates.get(decl.assetPath);
        if (!entryState || !entryState.loaded || !entryState.module) continue;
        const definition = extractCelestiteViewForAnnotation(
          entryState.module,
          {
            id: decl.id,
            title: decl.title,
          },
        );
        if (!definition) continue;

        seenKeys.add(decl.viewKey);
        seenEntryViewPairs.add(`${decl.assetPath}\0${definition.id}`);
        if (decl.componentModulePath) {
          seenEntryViewPairs.add(
            `${decl.componentModulePath}\0${definition.id}`,
          );
        }
        discovered.push({
          viewKey: decl.viewKey,
          editorId: buildPackageViewEditorId(decl.viewKey),
          componentTag: "",
          componentModulePath: decl.componentModulePath,
          componentName: decl.id,
          entryPath: decl.assetPath,
          source: "view-annotation",
          revision: entryState.rev,
          definition,
        });
      }
    }

    for (const state of this.componentStates.values()) {
      if (state.views.length === 0) continue;
      const comp = state.comp;
      const normEntry = normalizeNotistRelPath(comp.entryPath);
      for (const definition of state.views) {
        const viewKey = buildPackageViewKey(comp, definition.id);
        if (seenKeys.has(viewKey)) continue;
        if (
          (normEntry &&
            seenEntryViewPairs.has(`${normEntry}\0${definition.id}`)) ||
          (comp.modulePath &&
            seenEntryViewPairs.has(`${comp.modulePath}\0${definition.id}`))
        ) {
          continue;
        }
        seenKeys.add(viewKey);
        discovered.push({
          viewKey,
          editorId: buildPackageViewEditorId(viewKey),
          componentTag: comp.tag,
          componentModulePath: comp.modulePath,
          componentName: comp.name,
          ...(normEntry ? { entryPath: normEntry } : {}),
          source: "component",
          revision: state.rev,
          definition,
        });
      }
    }
    return discovered;
  }

  /**
   * Looks up a discovered dynamic package view by its `editorId`
   * (`notist-pkg-view:<viewKey>`). When `relPath` is provided, checks that
   * document's discovered views first.
   */
  getPackageViewByEditorId(
    editorId: string,
    relPath?: string,
  ): DiscoveredPackageView | undefined {
    if (relPath) {
      const docMatch = this.getDocumentPackageViews(relPath).find(
        (v) => v.editorId === editorId,
      );
      if (docMatch) return docMatch;
    }
    return this.getAllRegisteredPackageViews().find(
      (v) => v.editorId === editorId,
    );
  }

  /**
   * Lightweight discovery probe that discovers first-class `@!View` document
   * annotations (both `notist/view::View` and legacy `celestite::View`) and
   * loads their ESM entries.
   *
   * Priority:
   * 1. `evaluateDocument` (single lossless Wire IR + RenderManifest roundtrip;
   *    works over both WS LSP and HTTP `/api/notist/evaluate`, zero extra `inspectDocument`).
   * 2. Legacy `inspectDocument({ stages: ["evaluated"], maxNodes: 0 })`.
   * 3. Legacy `renderDocument` fallback for `[[component]]` `celestiteView` exports.
   */
  async discoverDocumentViews(
    rootPath: string,
    relPath: string,
    content?: string,
    options: { forceReload?: boolean } = {},
  ): Promise<DiscoveredPackageView[]> {
    const norm = normalizeNotistRelPath(relPath);
    if (!rootPath || !norm) return [];

    const forceReload = Boolean(options.forceReload);
    const probeKey = `${this.workspaceEpoch}\0${this.hotReloadVersion}\0${forceReload ? "force" : "normal"}\0${rootPath}\0${norm}\0${content ?? "\x01disk"}`;
    const inflight = this.inflightProbes.get(norm);
    if (inflight && inflight.key === probeKey) {
      return inflight.promise;
    }

    const promise = (async () => {
      let declared: DeclaredViewAnnotation[] = [];

      if (this.supportsEvaluateDocument()) {
        if (forceReload) {
          this.evalCache.clear();
        }
        const evalRes = await this.evaluateDocument(
          rootPath,
          norm,
          content !== undefined ? { text: content } : {},
        );
        declared = extractDeclaredViewsFromEvaluate(evalRes);
        this.recordDocumentDeclaredViews(norm, declared);

        if (declared.length > 0) {
          await this.ensureViewEntriesLoaded(declared, forceReload);
          return this.getDocumentPackageViews(norm);
        }

        const comps = evalRes?.manifest?.components ?? [];
        if (comps.length > 0) {
          if (forceReload) {
            for (const comp of comps) {
              const st = this.componentStates.get(comp.tag);
              if (st) st.dirty = true;
            }
          }
          await this.ensureComponentsRegistered(comps);
          this.recordDocumentComponents(norm, comps, "render");
        }
        return this.getDocumentPackageViews(norm);
      }

      if (this.supportsInspectDocument()) {
        let inspectRes = await this.inspectDocument(rootPath, norm, {
          ...(content !== undefined ? { text: content } : {}),
          stages: ["evaluated"],
          maxNodes: 0,
        });
        if (shouldFallbackInspectMaxNodes(inspectRes)) {
          inspectRes = await this.inspectDocument(rootPath, norm, {
            ...(content !== undefined ? { text: content } : {}),
            stages: ["evaluated"],
            maxNodes: DEFAULT_PACKAGE_VIEW_INSPECT_MAX_NODES,
          });
        }

        declared = extractDeclaredViewsFromInspect(inspectRes);
        this.recordDocumentDeclaredViews(norm, declared);

        if (declared.length > 0) {
          await this.ensureViewEntriesLoaded(declared, forceReload);
          return this.getDocumentPackageViews(norm);
        }
      }

      if (this.supportsRenderDocument()) {
        if (forceReload) {
          for (const comp of this.getMergedDocumentComponents(norm)) {
            const st = this.componentStates.get(comp.tag);
            if (st) st.dirty = true;
          }
        }
        await this.renderDocument(
          rootPath,
          norm,
          content !== undefined ? { text: content } : {},
        );
      }
      return this.getDocumentPackageViews(norm);
    })().finally(() => {
      if (this.inflightProbes.get(norm)?.promise === promise) {
        this.inflightProbes.delete(norm);
      }
    });

    this.inflightProbes.set(norm, { key: probeKey, promise });
    return promise;
  }

  /**
   * Reactive check for whether the external `notist` LSP server is ready
   * and advertises Notist protocol capabilities.
   */
  getLivePreviewCaps(): NotistLspLivePreviewCaps | null {
    const status = getLspClient().statuses()[NOTIST_SERVER_ID];
    return extractNotistLivePreviewCaps(status);
  }

  supportsLivePreview(): boolean {
    const caps = this.getLivePreviewCaps();
    return Boolean(
      caps?.editorDecor && (caps?.evalWidgets || caps?.evalWidgetsIr),
    );
  }

  supportsEvaluateDocument(): boolean {
    const transport = getTransport();
    if (
      transport.capabilities.notistRender &&
      typeof transport.evaluateNotistDocument === "function"
    ) {
      return true;
    }
    return Boolean(this.getLivePreviewCaps()?.evaluateDocument);
  }

  supportsRenderDocument(): boolean {
    if (this.supportsEvaluateDocument()) {
      return true;
    }
    const transport = getTransport();
    if (
      transport.capabilities.notistRender &&
      typeof transport.renderNotistDocument === "function"
    ) {
      return true;
    }
    return Boolean(this.getLivePreviewCaps()?.renderDocument);
  }

  supportsInspectDocument(): boolean {
    return Boolean(this.getLivePreviewCaps()?.inspectDocument);
  }

  supportsViewDiscovery(): boolean {
    return (
      this.supportsEvaluateDocument() ||
      this.supportsInspectDocument() ||
      this.supportsRenderDocument()
    );
  }

  supportsVirtualDocuments(): boolean {
    const status = getLspClient().getStatus(NOTIST_SERVER_ID);
    return Boolean(extractNotistLivePreviewCaps(status)?.readVirtualDocument);
  }

  /**
   * Configures the vault-relative directory checked first when resolving
   * local workspace Notist Web Component scripts.
   */
  setComponentsDir(rawDir: string): void {
    const normalized = rawDir
      .trim()
      .replace(/\\/g, "/")
      .replace(/^\/+|\/+$/g, "");
    if (normalized === this.componentsDir) return;
    this.componentsDir = normalized;
    this.loadingComponents.clear();
    this.markAllComponentsDirty();
    this.bumpHotReloadVersion();
    this.notifyDependencyChanged();
  }

  /**
   * Clears cached component loaders and revision states when switching vaults
   * so scripts stay isolated per vault. Previously occupied global custom
   * element tags are avoided automatically on next registration.
   */
  resetWorkspace(): void {
    this.workspaceEpoch += 1;
    this.loadingComponents.clear();
    this.componentStates.clear();
    this.docComponents.clear();
    this.loadingViewEntries.clear();
    this.viewEntryStates.clear();
    this.docDeclaredViews.clear();
    this.inflightProbes.clear();
    this.evalCache.clear();
    this.inflightEvaluations.clear();
    this.bumpHotReloadVersion();
    this.bumpPackageViewsVersion();
  }

  rebindTransport(): void {
    this.unsubscribeFs?.();
    this.unsubscribeFs = null;
    this.resetWorkspace();
    if (
      this.changeListeners.size > 0 ||
      this.hotReloadListeners.size > 0 ||
      this.packageViewListeners.size > 0
    ) {
      this.ensureWorkspaceListener();
    }
  }

  async parseDecor(
    rootPath: string,
    relPath: string,
    content?: string,
  ): Promise<EditorDocument | null> {
    if (!rootPath || !relPath || typeof window === "undefined") return null;
    const status = getLspClient().getStatus(NOTIST_SERVER_ID);
    const caps = extractNotistLivePreviewCaps(status);
    if (!caps?.editorDecor) return null;

    const uri = relPathToFileUri(rootPath, relPath);
    try {
      const res = await getTransport().lsp.request(
        NOTIST_SERVER_ID,
        "notist/editorDecor",
        content !== undefined ? { uri, text: content } : { uri },
      );
      return (res as EditorDocument | null) ?? null;
    } catch {
      return null;
    }
  }

  /**
   * Evaluates live-preview widgets via `notist/evalWidgets`.
   * When the LSP server advertises `evalWidgetsIr`, requests lossless IR
   * (`format: "ir"`) + merged `RenderManifest` (including `wikilinkHrefs`)
   * and renders each widget locally via `@notist/html-wasm` with hot-reload
   * custom element tags injected directly via `hooks.webComponentTag`.
   * Falls back to legacy HTML widget responses for older `notist` builds.
   */
  async evalWidgets(
    rootPath: string,
    relPath: string,
    content?: string,
  ): Promise<PreviewWidgetsOutput | null> {
    if (!rootPath || !relPath || typeof window === "undefined") return null;
    const status = getLspClient().getStatus(NOTIST_SERVER_ID);
    const caps = extractNotistLivePreviewCaps(status);
    if (!caps?.evalWidgets && !caps?.evalWidgetsIr) return null;

    const uri = relPathToFileUri(rootPath, relPath);
    try {
      // Ensure `textDocument/didOpen` (and any pending `didChange`) has been
      // dispatched to `notist lsp` before requesting `notist/evalWidgets`.
      if (content === undefined) {
        await getLspClient().awaitDocumentSynced(NOTIST_SERVER_ID, uri);
      }

      if (caps.evalWidgetsIr) {
        const res = (await getTransport().lsp.request(
          NOTIST_SERVER_ID,
          "notist/evalWidgets",
          {
            uri,
            ...(content !== undefined ? { text: content } : {}),
            format: "ir",
          },
        )) as PreviewWidgetsOutput | null;
        // `notist/evalWidgets` narrows the LSP's per-document package asset
        // allowlist (`doc_authorized_assets`) to widget-only assets; drop any
        // cached full-document evaluation for this path so the next
        // `evaluateDocument()` call re-authorizes document-level package assets
        // (transitions, layout SVGs, declared views, etc.).
        this.invalidateEvalCacheForPath(relPath);
        if (!res) return null;

        const components = res.manifest?.components ?? res.components ?? [];
        const tagMap =
          components.length > 0
            ? await this.ensureComponentsRegistered(components)
            : new Map<string, string>();
        this.recordDocumentComponents(relPath, components, "widgets");

        const assetBaseUrl = getWorkspaceAssetBaseUrl();
        const renderedWidgets = await Promise.all(
          res.widgets.map(async (w) => {
            if (!w.ir) {
              if (w.html && tagMap.size > 0) {
                return {
                  ...w,
                  html: rewriteCustomElementTags(w.html, tagMap),
                };
              }
              return w;
            }
            try {
              const html = await renderEvaluatedWidgetWithWasm({
                ir: w.ir,
                manifest: res.manifest,
                docPath: relPath,
                assetBaseUrl,
                mathMode: "raw",
                preset: "preview",
                tagMap,
              });
              return { ...w, html };
            } catch (err) {
              return {
                ...w,
                html: null,
                error:
                  w.error ?? (err instanceof Error ? err.message : String(err)),
              };
            }
          }),
        );

        return {
          ...res,
          components,
          widgets: renderedWidgets,
        };
      }

      const res = (await getTransport().lsp.request(
        NOTIST_SERVER_ID,
        "notist/evalWidgets",
        {
          uri,
          ...(content !== undefined ? { text: content } : {}),
          render: {
            assetBaseUrl: getWorkspaceAssetBaseUrl(),
            mathMode: "raw",
          },
        },
      )) as PreviewWidgetsOutput | null;
      if (!res) return null;

      const components = res.components ?? [];
      if (components.length > 0) {
        const tagMap = await this.ensureComponentsRegistered(components);
        this.recordDocumentComponents(relPath, components, "widgets");
        if (tagMap.size > 0) {
          return {
            ...res,
            widgets: res.widgets.map((w) =>
              w.html
                ? { ...w, html: rewriteCustomElementTags(w.html, tagMap) }
                : w,
            ),
          };
        }
      } else {
        this.recordDocumentComponents(relPath, [], "widgets");
      }

      return res;
    } catch {
      return null;
    }
  }

  private invalidateEvalCacheForPath(relPath: string): void {
    const norm = normalizeNotistRelPath(relPath);
    if (!norm) return;
    const needle = `\0${norm}\0`;
    for (const key of this.evalCache.keys()) {
      if (key.includes(needle)) {
        this.evalCache.delete(key);
      }
    }
  }

  private getCachedEvaluation(
    cacheKey: string,
  ): EvaluateDocumentResponse | undefined {
    const hit = this.evalCache.get(cacheKey);
    if (!hit) return undefined;
    if (Date.now() - hit.storedAt > EVAL_CACHE_TTL_MS) {
      this.evalCache.delete(cacheKey);
      return undefined;
    }
    this.evalCache.delete(cacheKey);
    this.evalCache.set(cacheKey, hit);
    return hit.response;
  }

  private putCachedEvaluation(
    cacheKey: string,
    response: EvaluateDocumentResponse,
  ): void {
    if (this.evalCache.has(cacheKey)) {
      this.evalCache.delete(cacheKey);
    }
    this.evalCache.set(cacheKey, { response, storedAt: Date.now() });
    while (this.evalCache.size > EVAL_CACHE_MAX_ENTRIES) {
      const oldest = this.evalCache.keys().next().value;
      if (oldest === undefined) break;
      this.evalCache.delete(oldest);
    }
  }

  /**
   * Evaluates a Notist document into lossless Phase-2 Wire IR + `RenderManifest`
   * via `notist/evaluateDocument` (or `POST /api/notist/evaluate` in HTTP mode).
   * Uses a short-lived cache and in-flight deduplication so reader, view
   * discovery, and dynamic package views share a single evaluation roundtrip.
   */
  async evaluateDocument(
    rootPath: string,
    relPath: string,
    options: EvaluateDocumentOptions = {},
  ): Promise<EvaluateDocumentResponse | null> {
    if (!rootPath || !relPath || typeof window === "undefined") return null;
    const norm = normalizeNotistRelPath(relPath);
    if (!norm) return null;

    const transport = getTransport();
    const status = getLspClient().getStatus(NOTIST_SERVER_ID);
    const caps = extractNotistLivePreviewCaps(status);

    const useHttp =
      Boolean(transport.evaluateNotistDocument) &&
      (!transport.capabilities.lspFull || !caps?.evaluateDocument);
    if (!useHttp && !caps?.evaluateDocument) {
      return null;
    }

    const cacheKey = `${this.workspaceEpoch}\0${this.hotReloadVersion}\0${useHttp ? "http" : "lsp"}\0${rootPath}\0${norm}\0${hashEvalText(options.text)}`;
    const cached = this.getCachedEvaluation(cacheKey);
    if (cached) {
      return cached;
    }
    const inflight = this.inflightEvaluations.get(cacheKey);
    if (inflight) {
      return inflight;
    }

    const run = (async (): Promise<EvaluateDocumentResponse | null> => {
      try {
        let res: EvaluateDocumentResponse | null = null;
        if (useHttp && transport.evaluateNotistDocument) {
          res = await transport.evaluateNotistDocument(norm, options);
        } else {
          const uri = relPathToFileUri(rootPath, norm);
          if (options.text === undefined) {
            await getLspClient().awaitDocumentSynced(NOTIST_SERVER_ID, uri);
          }
          res = (await transport.lsp.request(
            NOTIST_SERVER_ID,
            "notist/evaluateDocument",
            {
              uri,
              ...(options.text !== undefined ? { text: options.text } : {}),
            },
          )) as EvaluateDocumentResponse | null;
        }
        if (res) {
          this.putCachedEvaluation(cacheKey, res);
          const declared = extractDeclaredViewsFromEvaluate(res);
          this.recordDocumentDeclaredViews(norm, declared);
          if (declared.length > 0) {
            void this.ensureViewEntriesLoaded(declared, false);
          }
        }
        return res;
      } catch (err) {
        if (
          err &&
          typeof err === "object" &&
          "status" in err &&
          (err as { status?: number }).status === 401
        ) {
          throw err;
        }
        return null;
      }
    })().finally(() => {
      if (this.inflightEvaluations.get(cacheKey) === run) {
        this.inflightEvaluations.delete(cacheKey);
      }
    });

    this.inflightEvaluations.set(cacheKey, run);
    return run;
  }

  /**
   * Renders a Notist document client-side by evaluating lossless Wire IR via
   * `evaluateDocument`, registering required Web Components (obtaining active
   * hot-reload tags), and emitting HTML via `@notist/html-wasm` (`hooks.webComponentTag`
   * rewrites tags directly in Rust without DOM `<template>` re-parsing).
   */
  async renderEvaluatedDocument(
    rootPath: string,
    relPath: string,
    options: RenderDocumentOptions = {},
  ): Promise<RenderDocumentResponse | null> {
    const evalRes = await this.evaluateDocument(
      rootPath,
      relPath,
      options.text !== undefined ? { text: options.text } : {},
    );
    if (!evalRes) return null;

    const manifest = evalRes.manifest ?? {};
    const components = manifest.components ?? [];
    if (evalRes.error || !evalRes.ir) {
      this.recordDocumentComponents(relPath, components, "render");
      return {
        version: evalRes.version,
        html: null,
        title: evalRes.title,
        headings: [],
        components,
        error: evalRes.error,
        diagnostics: evalRes.diagnostics,
        missingImports: evalRes.missingImports ?? [],
        missingData: evalRes.missingData ?? [],
        missingAssets: manifest.missingAssets ?? [],
        packageAssets: manifest.packageAssets ?? [],
      };
    }

    const tagMap =
      components.length > 0
        ? await this.ensureComponentsRegistered(components)
        : new Map<string, string>();
    this.recordDocumentComponents(relPath, components, "render");

    const rendered = await renderEvaluatedDocumentWithWasm({
      ir: evalRes.ir,
      manifest,
      docPath: normalizeNotistRelPath(relPath),
      assetBaseUrl: getWorkspaceAssetBaseUrl(),
      source: options.text ?? options.source,
      sourceMap: Boolean(options.sourceMap),
      mathMode: options.mathMode ?? "raw",
      preset: "preview",
      tagMap,
    });

    return {
      version: evalRes.version,
      html: rendered.html,
      title: evalRes.title,
      headings: rendered.headings,
      components,
      error: null,
      diagnostics: evalRes.diagnostics,
      missingImports: evalRes.missingImports ?? [],
      missingData: evalRes.missingData ?? [],
      missingAssets: manifest.missingAssets ?? [],
      packageAssets: manifest.packageAssets ?? [],
    };
  }

  /**
   * Registers any required Web Components for a `RenderDocumentResponse` and
   * rewrites custom element tags in `res.html` when versioned hot-reload tags
   * are active.
   */
  async prepareRenderedDocument(
    res: RenderDocumentResponse | null,
    relPath?: string,
  ): Promise<RenderDocumentResponse | null> {
    if (!res) return null;
    const components = res.components ?? [];
    if (components.length > 0) {
      const tagMap = await this.ensureComponentsRegistered(components);
      this.recordDocumentComponents(relPath, components, "render");
      if (tagMap.size > 0 && res.html) {
        return {
          ...res,
          html: rewriteCustomElementTags(res.html, tagMap),
        };
      }
    } else {
      this.recordDocumentComponents(relPath, [], "render");
    }
    return res;
  }

  /**
   * Renders a full Notist document, preferring `evaluateDocument` + `@notist/html-wasm`
   * when supported and falling back to legacy `notist/renderDocument` (or HTTP
   * `/api/notist/render`) for older `notist` servers.
   */
  async renderDocument(
    rootPath: string,
    relPath: string,
    options: RenderDocumentOptions = {},
  ): Promise<RenderDocumentResponse | null> {
    if (!rootPath || !relPath || typeof window === "undefined") return null;

    if (this.supportsEvaluateDocument()) {
      const evaluated = await this.renderEvaluatedDocument(
        rootPath,
        relPath,
        options,
      );
      if (evaluated) {
        return evaluated;
      }
    }

    const transport = getTransport();
    const status = getLspClient().getStatus(NOTIST_SERVER_ID);
    const caps = extractNotistLivePreviewCaps(status);

    // Legacy fallback: HTTP /api/notist/render or LSP notist/renderDocument
    if (
      transport.renderNotistDocument &&
      (!transport.capabilities.lspFull || !caps?.renderDocument)
    ) {
      try {
        const res = await transport.renderNotistDocument(relPath, options);
        return await this.prepareRenderedDocument(res, relPath);
      } catch {
        return null;
      }
    }
    if (!caps?.renderDocument) return null;

    const uri = relPathToFileUri(rootPath, relPath);
    try {
      if (options.text === undefined) {
        await getLspClient().awaitDocumentSynced(NOTIST_SERVER_ID, uri);
      }
      const res = (await transport.lsp.request(
        NOTIST_SERVER_ID,
        "notist/renderDocument",
        {
          uri,
          ...(options.text !== undefined ? { text: options.text } : {}),
          render: {
            assetBaseUrl: getWorkspaceAssetBaseUrl(),
            mathMode: options.mathMode ?? "raw",
          },
          ...(options.sourceMap ? { sourceMap: true } : {}),
        },
      )) as RenderDocumentResponse | null;
      return await this.prepareRenderedDocument(res, relPath);
    } catch {
      return null;
    }
  }

  /**
   * Inspects AST, lowered IR, and/or evaluated Content IR via `notist/inspectDocument`.
   * - When `opts.text` is omitted and the document is open in `notist lsp`, awaits
   *   pending LSP sync (`awaitDocumentSynced`) so Layer 2 reads the live unsaved buffer.
   * - When `opts.text` is provided (e.g. unopened or transient buffer), passes it
   *   directly to Layer 3 without mutating the shared project session.
   */
  async inspectDocument(
    rootPath: string,
    relPath: string,
    opts: InspectDocumentOptions = {},
  ): Promise<InspectDocumentResponse | null> {
    if (!rootPath || !relPath || typeof window === "undefined") return null;
    const lsp = getLspClient();
    const status = lsp.getStatus(NOTIST_SERVER_ID);
    const caps = extractNotistLivePreviewCaps(status);
    if (!caps?.inspectDocument) return null;

    const uri = relPathToFileUri(rootPath, relPath);
    try {
      if (
        opts.text === undefined &&
        lsp.isDocumentOpen(NOTIST_SERVER_ID, uri)
      ) {
        await lsp.awaitDocumentSynced(NOTIST_SERVER_ID, uri);
      }
      const params: Record<string, unknown> = { uri };
      if (opts.text !== undefined) {
        params.text = opts.text;
      }
      if (opts.stages && opts.stages.length > 0) {
        params.stages = opts.stages;
      }
      if (
        opts.lineRange &&
        (opts.lineRange.startLine !== undefined ||
          opts.lineRange.endLine !== undefined)
      ) {
        params.lineRange = {
          ...(opts.lineRange.startLine !== undefined
            ? { startLine: opts.lineRange.startLine }
            : {}),
          ...(opts.lineRange.endLine !== undefined
            ? { endLine: opts.lineRange.endLine }
            : {}),
        };
      }
      if (opts.selector !== undefined && opts.selector.trim().length > 0) {
        params.selector = opts.selector.trim();
      }
      if (opts.maxNodes !== undefined) {
        params.maxNodes = opts.maxNodes;
      }

      const res = (await getTransport().lsp.request(
        NOTIST_SERVER_ID,
        "notist/inspectDocument",
        params,
      )) as InspectDocumentResponse | null;
      return res ?? null;
    } catch {
      return null;
    }
  }

  /**
   * Reads a `PublishPlan`-authorized package asset (`_notist/pkgs/<slug>/...`)
   * via `notist/readPackageAsset`.
   */
  async readPackageAsset(
    assetPath: string,
    docUri?: string,
  ): Promise<ReadPackageAssetResponse | null> {
    if (!assetPath || typeof window === "undefined") return null;
    const status = getLspClient().getStatus(NOTIST_SERVER_ID);
    const caps = extractNotistLivePreviewCaps(status);
    if (!caps?.readPackageAsset) return null;

    try {
      const res = await getTransport().lsp.request(
        NOTIST_SERVER_ID,
        "notist/readPackageAsset",
        docUri ? { uri: docUri, assetPath } : { assetPath },
      );
      if (!res || typeof res !== "object") return null;
      const rec = res as Partial<ReadPackageAssetResponse>;
      if (typeof rec.content !== "string" || typeof rec.mimeType !== "string") {
        return null;
      }
      return rec as ReadPackageAssetResponse;
    } catch {
      return null;
    }
  }

  /**
   * Reads read-only source text for a `notist-builtin:///` or `notist-git:///`
   * virtual URI via `notist/readVirtualDocument`.
   */
  async readVirtualDocument(
    uri: string,
  ): Promise<ReadVirtualDocumentResponse | null> {
    if (!isNotistVirtualUri(uri) || typeof window === "undefined") return null;
    const status = getLspClient().getStatus(NOTIST_SERVER_ID);
    const caps = extractNotistLivePreviewCaps(status);
    if (!caps?.readVirtualDocument) return null;

    try {
      const res = await getTransport().lsp.request(
        NOTIST_SERVER_ID,
        "notist/readVirtualDocument",
        { uri },
      );
      if (!res || typeof res !== "object") return null;
      const rec = res as Partial<ReadVirtualDocumentResponse>;
      if (typeof rec.text !== "string") return null;
      return {
        uri: typeof rec.uri === "string" && rec.uri ? rec.uri : uri,
        text: rec.text,
        readOnly: rec.readOnly !== false,
      };
    } catch {
      return null;
    }
  }

  private allocateViewEntryRev(assetPath: string): number {
    const prev = this.usedViewEntryRevs.get(assetPath);
    const next = prev === undefined ? 0 : prev + 1;
    this.usedViewEntryRevs.set(assetPath, next);
    return next;
  }

  private startViewEntryLoad(
    state: InternalViewEntryState,
    rev: number,
    epoch: number,
  ): Promise<void> {
    const url = buildWorkspaceFileUrl(
      buildNotistRevisionRelPath(state.assetPath, rev),
    );
    const task = this.importModule(url)
      .then((mod) => {
        if (
          this.workspaceEpoch === epoch &&
          this.viewEntryStates.get(state.assetPath) === state &&
          state.rev === rev
        ) {
          state.loaded = true;
          state.module = mod ?? null;
          this.bumpPackageViewsVersion();
        }
      })
      .catch((err) => {
        const reason =
          err instanceof Error
            ? err.message
            : err !== undefined
              ? String(err)
              : "unknown error";
        console.warn(
          `[Notist] Failed to load @View entry "${state.assetPath}" (${url}): ${reason}`,
        );
      })
      .finally(() => {
        if (this.loadingViewEntries.get(state.assetPath) === task) {
          this.loadingViewEntries.delete(state.assetPath);
        }
      });
    this.loadingViewEntries.set(state.assetPath, task);
    return task;
  }

  private async ensureViewEntriesLoaded(
    declaredViews: readonly DeclaredViewAnnotation[],
    forceReload = false,
  ): Promise<void> {
    if (declaredViews.length === 0) return;
    this.ensureWorkspaceListener();

    const uniqueByAsset = new Map<string, DeclaredViewAnnotation>();
    for (const decl of declaredViews) {
      if (decl.assetPath && !uniqueByAsset.has(decl.assetPath)) {
        uniqueByAsset.set(decl.assetPath, decl);
      }
    }

    const epoch = this.workspaceEpoch;
    let reloadedWithoutLocalDirty = false;

    await Promise.all(
      Array.from(uniqueByAsset.values()).map(async (decl) => {
        const incomingHash =
          typeof decl.assetHash === "string" && decl.assetHash.length > 0
            ? decl.assetHash
            : undefined;
        let state = this.viewEntryStates.get(decl.assetPath);

        if (!state) {
          const rev = this.allocateViewEntryRev(decl.assetPath);
          state = {
            assetPath: decl.assetPath,
            rev,
            dirty: false,
            assetHash: incomingHash,
            loaded: false,
            module: null,
          };
          this.viewEntryStates.set(decl.assetPath, state);
          await this.startViewEntryLoad(state, rev, epoch);
          return;
        }

        const wasDirty = state.dirty;
        let shouldReload = false;
        if (forceReload) {
          shouldReload = true;
          state.dirty = false;
        } else if (
          incomingHash !== undefined &&
          state.assetHash !== undefined
        ) {
          shouldReload = incomingHash !== state.assetHash;
          state.dirty = false;
        } else {
          shouldReload = state.dirty;
        }

        if (incomingHash !== undefined) {
          state.assetHash = incomingHash;
        }

        if (shouldReload) {
          state.dirty = false;
          if (!wasDirty && !forceReload) {
            reloadedWithoutLocalDirty = true;
          }
          const nextRev = this.allocateViewEntryRev(decl.assetPath);
          state.rev = nextRev;
          await this.startViewEntryLoad(state, nextRev, epoch);
        } else {
          const inflight = this.loadingViewEntries.get(decl.assetPath);
          if (inflight) {
            await inflight;
          } else if (!state.loaded) {
            await this.startViewEntryLoad(state, state.rev, epoch);
          }
        }
      }),
    );

    if (this.workspaceEpoch === epoch && reloadedWithoutLocalDirty) {
      this.bumpHotReloadVersion();
    }
  }

  private allocateFreeTag(
    logicalTag: string,
    startRev: number,
  ): { rev: number; tag: string } {
    const hasCustomElements = typeof customElements !== "undefined";
    let rev = startRev;
    let candidate = rev === 0 ? logicalTag : `${logicalTag}-r${rev}`;
    while (hasCustomElements && customElements.get(candidate)) {
      rev += 1;
      candidate = `${logicalTag}-r${rev}`;
    }
    return { rev, tag: candidate };
  }

  private startComponentLoad(
    comp: RequiredComponent,
    state: InternalComponentState,
    targetTag: string,
    rev: number,
    epoch: number,
  ): Promise<void> {
    const task = this.loadComponentScript(comp, targetTag, rev)
      .then((result) => {
        if (
          result.loaded &&
          this.workspaceEpoch === epoch &&
          this.componentStates.get(comp.tag) === state &&
          state.rev === rev
        ) {
          const hadViews = state.views.length > 0;
          const hasViews = result.views.length > 0;
          state.activeTag = targetTag;
          state.loaded = true;
          state.views = result.views;
          if (hadViews || hasViews) {
            this.bumpPackageViewsVersion();
          }
        }
      })
      .finally(() => {
        if (this.loadingComponents.get(comp.tag) === task) {
          this.loadingComponents.delete(comp.tag);
        }
      });
    this.loadingComponents.set(comp.tag, task);
    return task;
  }

  /**
   * Ensures every required component is registered (loading a fresh revisioned
   * module and custom element tag when its `assetHash` changes, its files were
   * dirtied, or the original tag is already occupied by a prior vault).
   * Also extracts any `celestiteView` / `celestiteViews` exports from the loaded
   * module for dynamic EditorProvider registration & hot-reloading.
   * Returns a map of `logicalTag -> activeTag` for all rewritten custom elements.
   */
  async ensureComponentsRegistered(
    components: readonly RequiredComponent[],
  ): Promise<Map<string, string>> {
    const tagMap = new Map<string, string>();
    const hasCustomElements = typeof customElements !== "undefined";
    if (
      (!hasCustomElements && !this.hasCustomImporter) ||
      components.length === 0
    ) {
      return tagMap;
    }
    this.ensureWorkspaceListener();

    const uniqueByTag = new Map<string, RequiredComponent>();
    for (const comp of components) {
      if (comp.tag) uniqueByTag.set(comp.tag, comp);
    }

    const epoch = this.workspaceEpoch;
    let reloadedWithoutLocalDirty = false;

    await Promise.all(
      Array.from(uniqueByTag.values()).map(async (comp) => {
        const incomingHash =
          typeof comp.assetHash === "string" && comp.assetHash.length > 0
            ? comp.assetHash
            : undefined;
        let state = this.componentStates.get(comp.tag);

        if (!state) {
          const allocated = this.allocateFreeTag(comp.tag, 0);
          state = {
            rev: allocated.rev,
            activeTag: allocated.tag,
            dirty: false,
            assetHash: incomingHash,
            comp,
            loaded: false,
            views: [],
          };
          this.componentStates.set(comp.tag, state);
          await this.startComponentLoad(
            comp,
            state,
            allocated.tag,
            allocated.rev,
            epoch,
          );
        } else {
          const prevEntryPath = state.comp.entryPath;
          const wasDirty = state.dirty;
          state.comp = comp;

          let shouldReload = false;
          if (incomingHash !== undefined && state.assetHash !== undefined) {
            shouldReload = incomingHash !== state.assetHash;
            state.dirty = false;
          } else {
            shouldReload =
              state.dirty ||
              (Boolean(comp.entryPath) &&
                Boolean(prevEntryPath) &&
                comp.entryPath !== prevEntryPath);
          }

          if (incomingHash !== undefined) {
            state.assetHash = incomingHash;
          }

          if (shouldReload) {
            state.dirty = false;
            if (!wasDirty) {
              reloadedWithoutLocalDirty = true;
            }
            const allocated = this.allocateFreeTag(comp.tag, state.rev + 1);
            state.rev = allocated.rev;
            await this.startComponentLoad(
              comp,
              state,
              allocated.tag,
              allocated.rev,
              epoch,
            );
          } else {
            const inflight = this.loadingComponents.get(comp.tag);
            if (inflight) {
              await inflight;
            } else if (
              !state.loaded &&
              !(hasCustomElements && customElements.get(state.activeTag))
            ) {
              // Retry component registration if an earlier load failed transiently
              await this.startComponentLoad(
                comp,
                state,
                state.activeTag,
                state.rev,
                epoch,
              );
            }
          }
        }

        if (
          this.workspaceEpoch === epoch &&
          state.activeTag &&
          state.activeTag !== comp.tag &&
          hasCustomElements &&
          Boolean(customElements.get(state.activeTag))
        ) {
          tagMap.set(comp.tag, state.activeTag);
        }
      }),
    );

    if (this.workspaceEpoch === epoch && reloadedWithoutLocalDirty) {
      this.bumpHotReloadVersion();
    }

    return tagMap;
  }

  buildComponentCandidates(comp: RequiredComponent): string[] {
    return buildNotistComponentCandidates(comp, this.componentsDir);
  }

  private async loadComponentScript(
    comp: RequiredComponent,
    targetTag: string,
    rev: number,
  ): Promise<{ loaded: boolean; views: CelestiteViewDefinition[] }> {
    const hasCustomElements = typeof customElements !== "undefined";
    const attemptedUrls: string[] = [];
    let lastError: unknown;

    for (const candidate of this.buildComponentCandidates(comp)) {
      const url = buildWorkspaceFileUrl(
        buildNotistRevisionRelPath(candidate, rev),
      );
      attemptedUrls.push(url);
      try {
        const mod = await this.importModule(url);
        if (
          hasCustomElements &&
          typeof mod?.default === "function" &&
          !customElements.get(targetTag)
        ) {
          customElements.define(
            targetTag,
            mod.default as CustomElementConstructor,
          );
        }
        const views = extractCelestiteViewsFromModule(mod);
        const hasElement =
          hasCustomElements && Boolean(customElements.get(targetTag));
        if (hasElement || views.length > 0) {
          return { loaded: true, views };
        }
        lastError = new Error(
          `Module did not define custom element <${targetTag}> or celestiteView`,
        );
      } catch (err) {
        lastError = err;
      }
    }

    if (attemptedUrls.length > 0 || comp.entryPath) {
      const reason =
        lastError instanceof Error
          ? lastError.message
          : lastError !== undefined
            ? String(lastError)
            : "no candidate URLs";
      console.warn(
        `[Notist] Failed to load component <${comp.tag}> (tried: ${attemptedUrls.join(", ") || "none"}): ${reason}`,
      );
    }
    return { loaded: false, views: [] };
  }
}

let sharedClient: NotistClient | null = null;

export function getNotistClient(): NotistClient {
  if (!sharedClient) {
    sharedClient = new NotistClient();
  }
  return sharedClient;
}
