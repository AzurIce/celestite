import type { WorkspaceChangeEvent } from "../../../shared/ipc";
import { buildWorkspaceFileUrl } from "../editors/media";
import { getLspClient, relPathToFileUri } from "../lsp/client";
import { isNotistVirtualUri } from "../lsp/virtualUri";
import { getTransport } from "../transport";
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

export { extractNotistLivePreviewCaps, WORKSPACE_ASSET_BASE_URL };

const NOTIST_SERVER_ID = "notist";

export interface ComponentRuntimeState {
  rev: number;
  activeTag: string;
  dirty: boolean;
  assetHash?: string;
}

interface InternalComponentState extends ComponentRuntimeState {
  comp: RequiredComponent;
  loaded: boolean;
}

export interface NotistClientOptions {
  importModule?: (
    url: string,
  ) => Promise<{ default?: CustomElementConstructor }>;
}

const defaultImportModule = (url: string) =>
  import(/* @vite-ignore */ url) as Promise<{
    default?: CustomElementConstructor;
  }>;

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
      const innerRel = extractPackageInnerPath(cleanCandidate);
      if (!innerRel) continue;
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
  private readonly importModule: (
    url: string,
  ) => Promise<{ default?: CustomElementConstructor }>;
  private workspaceEpoch = 0;
  private hotReloadVersion = 0;
  private componentsDir = "";
  private unsubscribeFs: (() => void) | null = null;
  private readonly changeListeners = new Set<() => void>();
  private readonly hotReloadListeners = new Set<() => void>();

  constructor(options: NotistClientOptions = {}) {
    this.importModule = options.importModule ?? defaultImportModule;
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
    for (const listener of this.hotReloadListeners) {
      listener();
    }
  }

  private markAllComponentsDirty(): void {
    for (const state of this.componentStates.values()) {
      state.dirty = true;
    }
  }

  private markComponentsDirtyForPaths(rawPaths: readonly string[]): void {
    if (this.componentStates.size === 0) return;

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

      let matchedAny = false;
      for (const state of this.componentStates.values()) {
        if (
          doesAssetPathMatchComponent(cleanPath, state.comp, this.componentsDir)
        ) {
          state.dirty = true;
          matchedAny = true;
        }
      }

      if (!matchedAny && isNotistBroadComponentAssetPath(cleanPath)) {
        this.markAllComponentsDirty();
      }
    }
  }

  /**
   * Processes a `WORKSPACE_CHANGED` event from the main process watcher,
   * dirtying only affected components while avoiding reloads on unrelated edits
   * such as regular Markdown notes.
   */
  handleWorkspaceChanged(event?: WorkspaceChangeEvent): void {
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
    return Boolean(caps?.editorDecor && caps?.evalWidgets);
  }

  supportsRenderDocument(): boolean {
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
    this.bumpHotReloadVersion();
  }

  rebindTransport(): void {
    this.unsubscribeFs?.();
    this.unsubscribeFs = null;
    this.resetWorkspace();
    if (this.changeListeners.size > 0 || this.hotReloadListeners.size > 0) {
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
   * Evaluates live-preview widgets via `notist/evalWidgets` on the external
   * `notist lsp` server, awaits Web Component registration/hot-reload, and
   * rewrites versioned custom element tags in returned widget HTML.
   */
  async evalWidgets(
    rootPath: string,
    relPath: string,
    content?: string,
  ): Promise<PreviewWidgetsOutput | null> {
    if (!rootPath || !relPath || typeof window === "undefined") return null;
    const status = getLspClient().getStatus(NOTIST_SERVER_ID);
    const caps = extractNotistLivePreviewCaps(status);
    if (!caps?.evalWidgets) return null;

    const uri = relPathToFileUri(rootPath, relPath);
    try {
      // Ensure `textDocument/didOpen` (and any pending `didChange`) has been
      // dispatched to `notist lsp` before requesting `notist/evalWidgets`.
      if (content === undefined) {
        await getLspClient().awaitDocumentSynced(NOTIST_SERVER_ID, uri);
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

      if (res.components?.length > 0) {
        const tagMap = await this.ensureComponentsRegistered(res.components);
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
      }

      return res;
    } catch {
      return null;
    }
  }

  /**
   * Registers any required Web Components for a `RenderDocumentResponse` and
   * rewrites custom element tags in `res.html` when versioned hot-reload tags
   * are active.
   */
  async prepareRenderedDocument(
    res: RenderDocumentResponse | null,
  ): Promise<RenderDocumentResponse | null> {
    if (!res) return null;
    if (res.components?.length > 0) {
      const tagMap = await this.ensureComponentsRegistered(res.components);
      if (tagMap.size > 0 && res.html) {
        return {
          ...res,
          html: rewriteCustomElementTags(res.html, tagMap),
        };
      }
    }
    return res;
  }

  /**
   * Renders a full Notist document via `notist/renderDocument` (or directly
   * via `transport.renderNotistDocument` in HTTP mode), awaits Web Component
   * registration/hot-reload, and rewrites versioned custom element tags in
   * the rendered HTML.
   */
  async renderDocument(
    rootPath: string,
    relPath: string,
    options: RenderDocumentOptions = {},
  ): Promise<RenderDocumentResponse | null> {
    if (!rootPath || !relPath || typeof window === "undefined") return null;
    const transport = getTransport();
    const status = getLspClient().getStatus(NOTIST_SERVER_ID);
    const caps = extractNotistLivePreviewCaps(status);

    // Prefer HTTP /api/notist/render in read-only web/mobile mode or when
    // bidirectional WS LSP is not ready yet; when full WS LSP is ready, go
    // through LSP so unsaved didChange buffers stay synchronized.
    if (
      transport.renderNotistDocument &&
      (!transport.capabilities.lspFull || !caps?.renderDocument)
    ) {
      try {
        const res = await transport.renderNotistDocument(relPath, options);
        return await this.prepareRenderedDocument(res);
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
      return await this.prepareRenderedDocument(res);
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

  private allocateFreeTag(
    logicalTag: string,
    startRev: number,
  ): { rev: number; tag: string } {
    let rev = startRev;
    let candidate = rev === 0 ? logicalTag : `${logicalTag}-r${rev}`;
    while (customElements.get(candidate)) {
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
      .then((loaded) => {
        if (
          loaded &&
          this.workspaceEpoch === epoch &&
          this.componentStates.get(comp.tag) === state &&
          state.rev === rev
        ) {
          state.activeTag = targetTag;
          state.loaded = true;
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
   * Returns a map of `logicalTag -> activeTag` for all rewritten components.
   */
  async ensureComponentsRegistered(
    components: readonly RequiredComponent[],
  ): Promise<Map<string, string>> {
    const tagMap = new Map<string, string>();
    if (typeof customElements === "undefined" || components.length === 0) {
      return tagMap;
    }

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
            } else if (!state.loaded && !customElements.get(state.activeTag)) {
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
          state.activeTag !== comp.tag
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
  ): Promise<boolean> {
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
          typeof mod?.default === "function" &&
          !customElements.get(targetTag)
        ) {
          customElements.define(targetTag, mod.default);
        }
        if (customElements.get(targetTag)) return true;
        lastError = new Error(
          `Module did not define custom element <${targetTag}>`,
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
    return false;
  }
}

let sharedClient: NotistClient | null = null;

export function getNotistClient(): NotistClient {
  if (!sharedClient) {
    sharedClient = new NotistClient();
  }
  return sharedClient;
}
