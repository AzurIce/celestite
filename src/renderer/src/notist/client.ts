import { buildWorkspaceFileUrl } from "../editors/media";
import type {
  WorkerRequest,
  WorkerRequestPayload,
  WorkerResponse,
} from "./notist.worker";
import type {
  CompletionOutput,
  DocAnalysisOutput,
  EditorDocument,
  HoverOutput,
  PreviewWidgetsOutput,
  RequiredComponent,
} from "./types";

type PendingCall = {
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
};

/**
 * Shared client managing Celestite's single Notist WASM Web Worker,
 * lazy workspace file syncing for `#import` / `read_json` / `read_text`,
 * and on-demand Web Component registration.
 */
export class NotistClient {
  private worker: Worker | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, PendingCall>();
  private readonly syncedDiskPaths = new Set<string>();
  private readonly attemptedMissing = new Set<string>();
  private readonly loadingComponents = new Map<string, Promise<void>>();
  private componentsDir = "";
  private unsubscribeFs: (() => void) | null = null;
  private readonly changeListeners = new Set<() => void>();

  private ensureWorker(): Worker {
    if (!this.worker) {
      const worker = new Worker(
        new URL("./notist.worker.ts", import.meta.url),
        {
          type: "module",
        },
      );
      worker.addEventListener(
        "message",
        (event: MessageEvent<WorkerResponse>) => {
          const msg = event.data;
          const entry = this.pending.get(msg.id);
          if (!entry) return;
          this.pending.delete(msg.id);
          if (msg.ok) entry.resolve(msg.result);
          else entry.reject(new Error(msg.error));
        },
      );
      worker.addEventListener("error", (event) => {
        const err = new Error(event.message || "Notist WASM worker error");
        for (const entry of this.pending.values()) {
          entry.reject(err);
        }
        this.pending.clear();
      });
      this.worker = worker;
      this.ensureWorkspaceListener();
    }
    return this.worker;
  }

  private ensureWorkspaceListener(): void {
    if (
      this.unsubscribeFs ||
      typeof window === "undefined" ||
      !window.celestite
    ) {
      return;
    }
    this.unsubscribeFs = window.celestite.onWorkspaceChanged(() => {
      void this.refreshSyncedDiskFiles();
    });
  }

  onDependencyChanged(listener: () => void): () => void {
    this.changeListeners.add(listener);
    return () => {
      this.changeListeners.delete(listener);
    };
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
    for (const listener of this.changeListeners) {
      listener();
    }
  }

  /**
   * Clears cached disk files and restarts the worker when switching vaults
   * so documents and `#import` modules stay strictly isolated per vault.
   */
  resetWorkspace(): void {
    this.syncedDiskPaths.clear();
    this.attemptedMissing.clear();
    this.loadingComponents.clear();
    if (this.worker) {
      this.worker.terminate();
      this.worker = null;
      const err = new Error("Vault switched");
      for (const entry of this.pending.values()) {
        entry.reject(err);
      }
      this.pending.clear();
    }
  }

  private call<T>(req: WorkerRequestPayload): Promise<T> {
    const worker = this.ensureWorker();
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
      });
      worker.postMessage({ ...req, id } as WorkerRequest);
    });
  }

  async setFile(path: string, content: string): Promise<boolean> {
    return this.call<boolean>({ op: "setFile", path, content });
  }

  async removeFile(path: string): Promise<boolean> {
    this.syncedDiskPaths.delete(path);
    return this.call<boolean>({ op: "removeFile", path });
  }

  async parseDecor(
    path: string,
    content?: string,
  ): Promise<EditorDocument | null> {
    return this.call<EditorDocument | null>({
      op: "parseDecor",
      path,
      content,
    });
  }

  /**
   * Evaluate live-preview widgets for `path`, automatically pulling any
   * missing `.not` imports or `read_json`/`read_text` data files from the
   * workspace and loading required Web Components.
   */
  async evalWidgets(path: string): Promise<PreviewWidgetsOutput | null> {
    await this.syncMissingImports(path);
    let out = await this.call<PreviewWidgetsOutput | null>({
      op: "evalWidgets",
      path,
    });
    if (!out) return null;

    if (out.missingData.length > 0) {
      const loadedAny = await this.loadWorkspaceFiles(out.missingData);
      if (loadedAny) {
        out = await this.call<PreviewWidgetsOutput | null>({
          op: "evalWidgets",
          path,
        });
        if (!out) return null;
      }
    }

    if (out.components.length > 0) {
      void this.ensureComponentsRegistered(out.components);
    }

    return out;
  }

  async analyzeDoc(path: string): Promise<DocAnalysisOutput> {
    await this.syncMissingImports(path);
    return this.call<DocAnalysisOutput>({ op: "analyzeDoc", path });
  }

  async hover(path: string, offset: number): Promise<HoverOutput | null> {
    return this.call<HoverOutput | null>({ op: "hover", path, offset });
  }

  async completions(path: string, offset: number): Promise<CompletionOutput[]> {
    return this.call<CompletionOutput[]>({ op: "completions", path, offset });
  }

  private async syncMissingImports(path: string): Promise<void> {
    for (let depth = 0; depth < 8; depth++) {
      const missing = await this.call<string[]>({
        op: "listMissingImports",
        path,
      });
      if (missing.length === 0) break;
      const loadedAny = await this.loadWorkspaceFiles(missing);
      if (!loadedAny) break;
    }
  }

  private async loadWorkspaceFiles(relPaths: string[]): Promise<boolean> {
    if (typeof window === "undefined" || !window.celestite) return false;
    let loadedAny = false;
    for (const rel of relPaths) {
      if (this.attemptedMissing.has(rel)) continue;
      try {
        const text = await window.celestite.readFile(rel);
        this.syncedDiskPaths.add(rel);
        await this.setFile(rel, text);
        loadedAny = true;
      } catch {
        this.attemptedMissing.add(rel);
      }
    }
    return loadedAny;
  }

  private async refreshSyncedDiskFiles(): Promise<void> {
    if (typeof window === "undefined" || !window.celestite) return;
    this.attemptedMissing.clear();
    let changed = false;
    for (const rel of [...this.syncedDiskPaths]) {
      try {
        const text = await window.celestite.readFile(rel);
        if (await this.setFile(rel, text)) {
          changed = true;
        }
      } catch {
        if (await this.removeFile(rel)) {
          changed = true;
        }
      }
    }
    if (changed) {
      for (const listener of this.changeListeners) {
        listener();
      }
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
    const push = (relPath: string) => {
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
