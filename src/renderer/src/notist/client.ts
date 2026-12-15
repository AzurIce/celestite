import { buildWorkspaceFileUrl } from "../editors/media";
import { getLspClient, relPathToFileUri } from "../lsp/client";
import { isNotistVirtualUri } from "../lsp/virtualUri";
import {
  buildNotistComponentCandidates,
  extractNotistLivePreviewCaps,
  WORKSPACE_ASSET_BASE_URL,
} from "./protocol";
import type {
  EditorDocument,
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

/**
 * Thin live-preview & protocol adapter over the external `notist lsp` server.
 * Delegates `notist/editorDecor`, `notist/evalWidgets`, `notist/renderDocument`,
 * `notist/readPackageAsset`, and `notist/readVirtualDocument` over JSON-RPC stdio
 * and registers required Web Components on demand in the renderer.
 */
export class NotistClient {
  private readonly loadingComponents = new Map<string, Promise<void>>();
  private componentsDir = "";
  private unsubscribeFs: (() => void) | null = null;
  private readonly changeListeners = new Set<() => void>();

  private ensureWorkspaceListener(): void {
    if (
      this.unsubscribeFs ||
      typeof window === "undefined" ||
      !window.celestite
    ) {
      return;
    }
    this.unsubscribeFs = window.celestite.onWorkspaceChanged(() => {
      this.notifyDependencyChanged();
    });
  }

  private notifyDependencyChanged(): void {
    for (const listener of this.changeListeners) {
      listener();
    }
  }

  /**
   * Explicitly triggers live-preview widget re-evaluation when external disk
   * reconciliation discovers a change (e.g. on focus/tab switch fallback).
   */
  notifyExternalChange(): void {
    this.notifyDependencyChanged();
  }

  onDependencyChanged(listener: () => void): () => void {
    this.ensureWorkspaceListener();
    this.changeListeners.add(listener);
    return () => {
      this.changeListeners.delete(listener);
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
    this.notifyDependencyChanged();
  }

  /**
   * Clears cached component loaders when switching vaults so scripts stay
   * isolated per vault.
   */
  resetWorkspace(): void {
    this.loadingComponents.clear();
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
      const res = await window.celestite.lsp.request(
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
   * `notist lsp` server and registers any required Web Components on demand.
   */
  async evalWidgets(
    rootPath: string,
    relPath: string,
  ): Promise<PreviewWidgetsOutput | null> {
    if (!rootPath || !relPath || typeof window === "undefined") return null;
    const status = getLspClient().getStatus(NOTIST_SERVER_ID);
    const caps = extractNotistLivePreviewCaps(status);
    if (!caps?.evalWidgets) return null;

    const uri = relPathToFileUri(rootPath, relPath);
    try {
      // Ensure `textDocument/didOpen` (and any pending `didChange`) has been
      // dispatched to `notist lsp` before requesting `notist/evalWidgets`.
      await getLspClient().awaitDocumentSynced(NOTIST_SERVER_ID, uri);
      const res = (await window.celestite.lsp.request(
        NOTIST_SERVER_ID,
        "notist/evalWidgets",
        {
          uri,
          render: {
            assetBaseUrl: WORKSPACE_ASSET_BASE_URL,
            mathMode: "raw",
          },
        },
      )) as PreviewWidgetsOutput | null;
      if (!res) return null;

      if (res.components?.length > 0) {
        void this.ensureComponentsRegistered(res.components);
      }

      return res;
    } catch {
      return null;
    }
  }

  /**
   * Renders a full Notist document via `notist/renderDocument` and registers
   * any required Web Components (including `_notist/pkgs/<slug>/...` package
   * entries authorized by the document's `PublishPlan`).
   */
  async renderDocument(
    rootPath: string,
    relPath: string,
    options: RenderDocumentOptions = {},
  ): Promise<RenderDocumentResponse | null> {
    if (!rootPath || !relPath || typeof window === "undefined") return null;
    const status = getLspClient().getStatus(NOTIST_SERVER_ID);
    const caps = extractNotistLivePreviewCaps(status);
    if (!caps?.renderDocument) return null;

    const uri = relPathToFileUri(rootPath, relPath);
    try {
      if (options.text === undefined) {
        await getLspClient().awaitDocumentSynced(NOTIST_SERVER_ID, uri);
      }
      const res = (await window.celestite.lsp.request(
        NOTIST_SERVER_ID,
        "notist/renderDocument",
        {
          uri,
          ...(options.text !== undefined ? { text: options.text } : {}),
          render: {
            assetBaseUrl: WORKSPACE_ASSET_BASE_URL,
            mathMode: options.mathMode ?? "raw",
          },
          ...(options.sourceMap ? { sourceMap: true } : {}),
        },
      )) as RenderDocumentResponse | null;
      if (!res) return null;

      if (res.components?.length > 0) {
        void this.ensureComponentsRegistered(res.components);
      }

      return res;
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
      const res = await window.celestite.lsp.request(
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
      const res = await window.celestite.lsp.request(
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

  private async ensureComponentsRegistered(
    components: RequiredComponent[],
  ): Promise<void> {
    if (typeof customElements === "undefined") return;
    await Promise.all(
      components.map(async (comp) => {
        if (customElements.get(comp.tag)) return;
        const existing = this.loadingComponents.get(comp.tag);
        if (existing) return existing;
        const task = this.loadComponentScript(comp).finally(() => {
          this.loadingComponents.delete(comp.tag);
        });
        this.loadingComponents.set(comp.tag, task);
        return task;
      }),
    );
  }

  buildComponentCandidates(comp: RequiredComponent): string[] {
    return buildNotistComponentCandidates(comp, this.componentsDir);
  }

  private async loadComponentScript(comp: RequiredComponent): Promise<void> {
    for (const candidate of this.buildComponentCandidates(comp)) {
      try {
        const url = buildWorkspaceFileUrl(candidate);
        const mod = (await import(/* @vite-ignore */ url)) as {
          default?: CustomElementConstructor;
        };
        if (
          typeof mod?.default === "function" &&
          !customElements.get(comp.tag)
        ) {
          customElements.define(comp.tag, mod.default);
        }
        if (customElements.get(comp.tag)) return;
      } catch {
        // Try next candidate path
      }
    }
  }
}

let sharedClient: NotistClient | null = null;

export function getNotistClient(): NotistClient {
  if (!sharedClient) {
    sharedClient = new NotistClient();
  }
  return sharedClient;
}
