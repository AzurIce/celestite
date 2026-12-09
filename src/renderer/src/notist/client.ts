import type { LspServerStatus } from "@shared/lsp";
import { buildWorkspaceFileUrl } from "../editors/media";
import { getLspClient, relPathToFileUri } from "../lsp/client";
import type {
  EditorDocument,
  NotistLspLivePreviewCaps,
  PreviewWidgetsOutput,
  RequiredComponent,
} from "./types";

const NOTIST_SERVER_ID = "notist";
const WORKSPACE_ASSET_BASE_URL = "celestite-file://workspace/";

export function extractNotistLivePreviewCaps(
  status?: LspServerStatus,
): NotistLspLivePreviewCaps | null {
  if (!status || status.state !== "ready") return null;
  const raw = status.capabilities?.experimental?.notist;
  if (!raw || typeof raw !== "object") return null;
  const rec = raw as Record<string, unknown>;
  const editorDecor = Boolean(rec.editorDecor);
  const evalWidgets = Boolean(rec.evalWidgets);
  if (!editorDecor && !evalWidgets) return null;
  return {
    protocolVersion:
      typeof rec.protocolVersion === "number" ? rec.protocolVersion : 1,
    editorDecor,
    evalWidgets,
  };
}

/**
 * Thin live-preview adapter over the external `notist lsp` server.
 * Delegates `notist/editorDecor` and `notist/evalWidgets` over JSON-RPC stdio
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

  onDependencyChanged(listener: () => void): () => void {
    this.ensureWorkspaceListener();
    this.changeListeners.add(listener);
    return () => {
      this.changeListeners.delete(listener);
    };
  }

  /**
   * Reactive check for whether the external `notist` LSP server is ready
   * and advertises `notist/editorDecor` + `notist/evalWidgets`.
   */
  getLivePreviewCaps(): NotistLspLivePreviewCaps | null {
    const status = getLspClient().statuses()[NOTIST_SERVER_ID];
    return extractNotistLivePreviewCaps(status);
  }

  supportsLivePreview(): boolean {
    const caps = this.getLivePreviewCaps();
    return Boolean(caps?.editorDecor && caps?.evalWidgets);
  }

  /**
   * Configures the vault-relative directory checked first when resolving
   * Notist Web Component scripts.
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

  private buildComponentCandidates(comp: RequiredComponent): string[] {
    const candidates: string[] = [];
    const seen = new Set<string>();
    const push = (relPath: string | null | undefined) => {
      if (!relPath) return;
      const clean = relPath.replace(/^\/+/, "");
      if (!clean || seen.has(clean)) return;
      seen.add(clean);
      candidates.push(clean);
    };

    if (this.componentsDir) {
      const dir = this.componentsDir;
      const normModule = comp.modulePath
        .replace(/\\/g, "/")
        .replace(/\.not$/i, "")
        .replace(/\/lib$/i, "");
      const moduleName = normModule.split("/").filter(Boolean).pop() ?? "";

      if (moduleName) {
        push(`${dir}/${moduleName}/${comp.name}.js`);
        push(`${dir}/${moduleName}/${comp.name}/index.js`);
        push(`${dir}/${moduleName}/${comp.name}.mjs`);
      }
      push(`${dir}/${comp.tag}.js`);
      push(`${dir}/${comp.tag}.mjs`);
      push(`${dir}/${comp.name}.js`);
      push(`${dir}/${comp.name}.mjs`);
      push(`${dir}/${comp.name}/index.js`);
      for (const rel of comp.scriptCandidates) {
        push(`${dir}/${rel}`);
      }
      push(`${dir}/index.js`);
      push(`${dir}/index.mjs`);
    }

    // Prefer the entryPath already verified on disk by `notist lsp`
    push(comp.entryPath);

    for (const rel of comp.scriptCandidates) {
      push(rel);
    }

    return candidates;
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
