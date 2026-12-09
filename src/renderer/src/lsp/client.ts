import { createSignal } from "solid-js";
import type { WorkspaceSettings } from "@shared/ipc";
import {
  findMatchingLspServer,
  getLspLanguageId,
  resolveLspServerConfigs,
  resolveLspTextSyncKind,
  type LspCompletionResult,
  type LspDefinitionResult,
  type LspDiagnostic,
  type LspDocumentSymbolResult,
  type LspHover,
  type LspLogEntry,
  type LspPosition,
  type LspPublishDiagnosticsParams,
  type LspRange,
  type LspServerConfig,
  type LspServerStatus,
} from "@shared/lsp";

export interface LspTextChange {
  range?: LspRange;
  text: string;
}

interface TrackedOpenDoc {
  serverId: string;
  uri: string;
  languageId: string;
  version: number;
  getText: () => string;
  refs: number;
  syncedReady: boolean;
  openPromise: Promise<void>;
  didOpenPromise: Promise<void>;
  lastChangePromise: Promise<void>;
}

type DiagnosticsListener = (diagnostics: LspDiagnostic[]) => void;

const MAX_RENDERER_LOGS = 600;

function normalizeFsRoot(rootPath: string): string {
  return rootPath.replace(/\\/g, "/").replace(/\/+$/, "");
}

/**
 * Converts a Vault root + relative POSIX path to an RFC 8089 `file://` URI
 * matching Node's `pathToFileURL` and Rust's `url::Url::from_file_path`.
 */
export function relPathToFileUri(rootPath: string, relPath: string): string {
  const normRoot = normalizeFsRoot(rootPath);
  const cleanRel = relPath.replace(/\\/g, "/").replace(/^\/+/, "");
  const full = cleanRel ? `${normRoot}/${cleanRel}` : normRoot;
  const segments = full.split("/").map((seg, idx) => {
    // Preserve Windows drive colon (e.g. "C:") in the first non-empty segment
    if (idx === 0 && /^[a-zA-Z]:$/.test(seg)) return seg;
    if (idx === 1 && full.startsWith("/") && /^[a-zA-Z]:$/.test(seg)) {
      return seg;
    }
    return encodeURIComponent(seg);
  });
  const encodedPath = segments.join("/");
  return encodedPath.startsWith("/")
    ? `file://${encodedPath}`
    : `file:///${encodedPath}`;
}

/**
 * Converts a `file://` URI back into a Vault-relative POSIX path.
 * Strictly enforces Vault isolation: returns `null` for non-file URIs or paths
 * outside the active Vault root.
 */
export function fileUriToRelPath(
  rootPath: string | null,
  uri: string,
): string | null {
  if (!rootPath || !uri.startsWith("file://")) return null;
  let pathname: string;
  try {
    const parsed = new URL(uri);
    if (parsed.protocol !== "file:") return null;
    pathname = decodeURIComponent(parsed.pathname);
  } catch {
    return null;
  }

  // Strip leading slash before Windows drive letter (e.g. "/C:/foo" -> "C:/foo")
  if (/^\/[a-zA-Z]:\//.test(pathname)) {
    pathname = pathname.slice(1);
  }

  const normPath = pathname.replace(/\\/g, "/").replace(/\/+$/, "");
  const normRoot = normalizeFsRoot(rootPath);
  const isWin = /^[a-zA-Z]:\//.test(normRoot);

  const cmpPath = isWin ? normPath.toLowerCase() : normPath;
  const cmpRoot = isWin ? normRoot.toLowerCase() : normRoot;

  if (cmpPath === cmpRoot) return "";
  if (!cmpPath.startsWith(`${cmpRoot}/`)) return null;
  return normPath.slice(normRoot.length + 1);
}

export class LspClient {
  private readonly statusesSignal = createSignal<
    Record<string, LspServerStatus>
  >({});
  private readonly diagnosticsSignal = createSignal<
    Record<string, LspDiagnostic[]>
  >({});
  private readonly logsSignal = createSignal<LspLogEntry[]>([]);

  private readonly openDocs = new Map<string, TrackedOpenDoc>();
  private readonly diagListeners = new Map<string, Set<DiagnosticsListener>>();
  private statusCache: Record<string, LspServerStatus> = {};
  private statusEpoch = 0;
  private initializedIpc = false;

  get statuses(): () => Record<string, LspServerStatus> {
    return this.statusesSignal[0];
  }

  get diagnosticsByUri(): () => Record<string, LspDiagnostic[]> {
    return this.diagnosticsSignal[0];
  }

  get logs(): () => LspLogEntry[] {
    return this.logsSignal[0];
  }

  private applyServerStatus(status: LspServerStatus): void {
    const prevState = this.statusCache[status.serverId]?.state;
    this.statusEpoch += 1;
    this.statusCache = {
      ...this.statusCache,
      [status.serverId]: status,
    };
    this.statusesSignal[1](this.statusCache);

    // If a server just became ready, replay any open docs not yet synced
    if (status.state === "ready" && prevState !== "ready") {
      this.replayOpenDocsForServer(status.serverId);
    }

    // If a server stopped/errored, mark its open docs unsynced & clear stale diagnostics
    if (status.state !== "ready" && prevState === "ready") {
      const affectedUris: string[] = [];
      for (const doc of this.openDocs.values()) {
        if (doc.serverId === status.serverId) {
          doc.syncedReady = false;
          affectedUris.push(doc.uri);
        }
      }
      if (affectedUris.length > 0) {
        this.diagnosticsSignal[1]((prev) => {
          const next = { ...prev };
          for (const uri of affectedUris) {
            delete next[uri];
          }
          return next;
        });
        for (const uri of affectedUris) {
          this.notifyDiagListeners(uri, []);
        }
      }
    }
  }

  init(): void {
    if (this.initializedIpc) return;
    if (typeof window === "undefined" || !window.celestite?.lsp) return;
    this.initializedIpc = true;

    const [, setDiagnostics] = this.diagnosticsSignal;
    const [, setLogs] = this.logsSignal;

    window.celestite.lsp.onStatusChanged((status) => {
      this.applyServerStatus(status);
    });

    window.celestite.lsp.onNotification((event) => {
      if (event.method === "textDocument/publishDiagnostics") {
        const params = event.params as LspPublishDiagnosticsParams | undefined;
        if (!params || typeof params.uri !== "string") return;
        const list = Array.isArray(params.diagnostics)
          ? params.diagnostics
          : [];
        setDiagnostics((prev) => ({
          ...prev,
          [params.uri]: list,
        }));
        this.notifyDiagListeners(params.uri, list);
      }
    });

    window.celestite.lsp.onLog?.((entry) => {
      setLogs((prev) => {
        if (prev.length > 0 && prev[prev.length - 1].id >= entry.id) {
          return prev;
        }
        const next = [...prev, entry];
        return next.length > MAX_RENDERER_LOGS
          ? next.slice(next.length - MAX_RENDERER_LOGS)
          : next;
      });
    });

    void this.refreshStatuses();
    void this.loadLogs();
  }

  async loadLogs(): Promise<void> {
    if (!window.celestite?.lsp?.getLogs) return;
    try {
      const entries = await window.celestite.lsp.getLogs();
      this.logsSignal[1](entries);
    } catch {
      // Ignore if IPC not ready
    }
  }

  async clearLogs(serverId?: string): Promise<void> {
    if (!window.celestite?.lsp?.clearLogs) return;
    await window.celestite.lsp.clearLogs(serverId);
    if (!serverId) {
      this.logsSignal[1]([]);
    } else {
      this.logsSignal[1]((prev) =>
        prev.filter((entry) => entry.serverId !== serverId),
      );
    }
  }

  async refreshStatuses(): Promise<void> {
    if (!window.celestite?.lsp) return;
    const myEpoch = this.statusEpoch;
    try {
      const list = await window.celestite.lsp.listStatus();
      // Never overwrite newer live status events with an older listStatus snapshot
      if (this.statusEpoch !== myEpoch) return;
      const map: Record<string, LspServerStatus> = {};
      for (const item of list) {
        map[item.serverId] = item;
      }
      this.statusCache = map;
      this.statusesSignal[1](map);
    } catch {
      // Ignore if IPC not ready
    }
  }

  resetWorkspace(): void {
    this.openDocs.clear();
    this.diagnosticsSignal[1]({});
    for (const [uri] of this.diagListeners) {
      this.notifyDiagListeners(uri, []);
    }
    void this.refreshStatuses();
  }

  getStatus(serverId: string): LspServerStatus | undefined {
    return this.statusCache[serverId];
  }

  getServerForPath(
    relPath: string,
    settings: WorkspaceSettings,
  ): LspServerConfig | null {
    return findMatchingLspServer(relPath, settings.lspServers);
  }

  getAllServers(settings: WorkspaceSettings): LspServerConfig[] {
    return resolveLspServerConfigs(settings.lspServers);
  }

  getDiagnostics(uri: string): LspDiagnostic[] {
    return this.diagnosticsSignal[0]()[uri] ?? [];
  }

  getDiagnosticsForPath(
    rootPath: string | null,
    relPath: string | null,
  ): LspDiagnostic[] {
    if (!rootPath || !relPath) return [];
    return this.getDiagnostics(relPathToFileUri(rootPath, relPath));
  }

  getDiagnosticCounts(
    rootPath: string | null,
    relPath: string | null,
  ): { errors: number; warnings: number } {
    const list = this.getDiagnosticsForPath(rootPath, relPath);
    let errors = 0;
    let warnings = 0;
    for (const d of list) {
      const sev = d.severity ?? 1;
      if (sev === 1) errors += 1;
      else if (sev === 2) warnings += 1;
    }
    return { errors, warnings };
  }

  subscribeDiagnostics(uri: string, listener: DiagnosticsListener): () => void {
    let set = this.diagListeners.get(uri);
    if (!set) {
      set = new Set();
      this.diagListeners.set(uri, set);
    }
    set.add(listener);
    listener(this.getDiagnostics(uri));
    return () => {
      const current = this.diagListeners.get(uri);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) {
        this.diagListeners.delete(uri);
      }
    };
  }

  private notifyDiagListeners(uri: string, diagnostics: LspDiagnostic[]): void {
    const set = this.diagListeners.get(uri);
    if (!set) return;
    for (const listener of set) {
      listener(diagnostics);
    }
  }

  private docKey(serverId: string, uri: string): string {
    return `${serverId}::${uri}`;
  }

  private replayOpenDocsForServer(serverId: string): void {
    for (const doc of this.openDocs.values()) {
      if (doc.serverId !== serverId || doc.syncedReady) continue;
      doc.syncedReady = true;
      doc.version += 1;
      doc.didOpenPromise =
        window.celestite?.lsp.notify(serverId, "textDocument/didOpen", {
          textDocument: {
            uri: doc.uri,
            languageId: doc.languageId,
            version: doc.version,
            text: doc.getText(),
          },
        }) ?? Promise.resolve();
    }
  }

  async openDocument(
    server: LspServerConfig,
    rootPath: string,
    relPath: string,
    getText: () => string,
  ): Promise<string> {
    this.init();
    const uri = relPathToFileUri(rootPath, relPath);
    const key = this.docKey(server.id, uri);
    const existing = this.openDocs.get(key);
    if (existing) {
      existing.refs += 1;
      existing.getText = getText;
      await existing.openPromise;
      await existing.didOpenPromise;
      return uri;
    }

    const languageId = getLspLanguageId(relPath, server);
    const tracked: TrackedOpenDoc = {
      serverId: server.id,
      uri,
      languageId,
      version: 1,
      getText,
      refs: 1,
      syncedReady: false,
      openPromise: Promise.resolve(),
      didOpenPromise: Promise.resolve(),
      lastChangePromise: Promise.resolve(),
    };
    this.openDocs.set(key, tracked);

    const syncTask = (async () => {
      let status = this.getStatus(server.id);
      if (status?.state !== "ready") {
        status = await window.celestite?.lsp.ensureStarted(server.id);
        if (status) {
          this.applyServerStatus(status);
        }
      }
      if (status?.state === "ready" && this.openDocs.get(key) === tracked) {
        if (!tracked.syncedReady) {
          tracked.syncedReady = true;
          tracked.didOpenPromise =
            window.celestite?.lsp.notify(server.id, "textDocument/didOpen", {
              textDocument: {
                uri,
                languageId,
                version: tracked.version,
                text: getText(),
              },
            }) ?? Promise.resolve();
        }
        await tracked.didOpenPromise;
      }
    })();

    tracked.openPromise = syncTask;
    await syncTask;
    return uri;
  }

  /**
   * Waits until `textDocument/didOpen` (and any in-flight `didChange`) has been
   * dispatched to the main-process LSP stdio stream for `(serverId, uri)`.
   */
  async awaitDocumentSynced(serverId: string, uri: string): Promise<void> {
    const tracked = this.openDocs.get(this.docKey(serverId, uri));
    if (!tracked) return;
    await tracked.openPromise;
    await tracked.didOpenPromise;
    await tracked.lastChangePromise;
  }

  getSyncKind(serverId: string): 0 | 1 | 2 {
    return resolveLspTextSyncKind(this.getStatus(serverId)?.capabilities);
  }

  changeDocument(
    serverId: string,
    uri: string,
    changes: LspTextChange[],
  ): Promise<void> {
    const key = this.docKey(serverId, uri);
    const tracked = this.openDocs.get(key);
    if (!tracked) return Promise.resolve();
    tracked.version += 1;
    const targetVersion = tracked.version;

    const status = this.getStatus(serverId);
    if (status?.state !== "ready") return Promise.resolve();

    const prevChange = tracked.lastChangePromise;
    const task = (async () => {
      await tracked.openPromise;
      await tracked.didOpenPromise;
      await prevChange;
      if (this.openDocs.get(key) !== tracked) return;
      await window.celestite?.lsp.notify(serverId, "textDocument/didChange", {
        textDocument: {
          uri,
          version: targetVersion,
        },
        contentChanges: changes,
      });
    })();
    tracked.lastChangePromise = task;
    return task;
  }

  notifySaved(
    rootPath: string | null,
    relPath: string,
    text: string,
    settings: WorkspaceSettings,
  ): void {
    if (!rootPath) return;
    const server = this.getServerForPath(relPath, settings);
    if (!server) return;
    const status = this.getStatus(server.id);
    if (status?.state !== "ready") return;

    const uri = relPathToFileUri(rootPath, relPath);
    const key = this.docKey(server.id, uri);
    if (!this.openDocs.has(key)) return;

    const sync = status.capabilities?.textDocumentSync;
    const includeText =
      typeof sync === "object" &&
      typeof sync.save === "object" &&
      Boolean(sync.save.includeText);

    void window.celestite?.lsp.notify(server.id, "textDocument/didSave", {
      textDocument: { uri },
      ...(includeText ? { text } : {}),
    });
  }

  closeDocument(serverId: string, uri: string): void {
    const key = this.docKey(serverId, uri);
    const tracked = this.openDocs.get(key);
    if (!tracked) return;
    tracked.refs -= 1;
    if (tracked.refs > 0) return;

    this.openDocs.delete(key);
    const status = this.getStatus(serverId);
    if (status?.state === "ready" && tracked.syncedReady) {
      void window.celestite?.lsp.notify(serverId, "textDocument/didClose", {
        textDocument: { uri },
      });
    }
  }

  async hover(
    serverId: string,
    uri: string,
    position: LspPosition,
  ): Promise<LspHover | null> {
    const status = this.getStatus(serverId);
    if (status?.state !== "ready" || !status.capabilities?.hoverProvider) {
      return null;
    }
    try {
      const res = await window.celestite?.lsp.request(
        serverId,
        "textDocument/hover",
        {
          textDocument: { uri },
          position,
        },
      );
      return (res as LspHover | null) ?? null;
    } catch {
      return null;
    }
  }

  async completion(
    serverId: string,
    uri: string,
    position: LspPosition,
    triggerCharacter?: string,
  ): Promise<LspCompletionResult> {
    const status = this.getStatus(serverId);
    if (status?.state !== "ready" || !status.capabilities?.completionProvider) {
      return null;
    }
    try {
      const res = await window.celestite?.lsp.request(
        serverId,
        "textDocument/completion",
        {
          textDocument: { uri },
          position,
          context: triggerCharacter
            ? { triggerKind: 2, triggerCharacter }
            : { triggerKind: 1 },
        },
      );
      return (res as LspCompletionResult) ?? null;
    } catch {
      return null;
    }
  }

  async definition(
    serverId: string,
    uri: string,
    position: LspPosition,
  ): Promise<LspDefinitionResult> {
    const status = this.getStatus(serverId);
    if (status?.state !== "ready" || !status.capabilities?.definitionProvider) {
      return null;
    }
    try {
      const res = await window.celestite?.lsp.request(
        serverId,
        "textDocument/definition",
        {
          textDocument: { uri },
          position,
        },
      );
      return (res as LspDefinitionResult) ?? null;
    } catch {
      return null;
    }
  }

  async documentSymbols(
    serverId: string,
    uri: string,
  ): Promise<LspDocumentSymbolResult> {
    const status = this.getStatus(serverId);
    if (
      status?.state !== "ready" ||
      !status.capabilities?.documentSymbolProvider
    ) {
      return null;
    }
    try {
      const res = await window.celestite?.lsp.request(
        serverId,
        "textDocument/documentSymbol",
        {
          textDocument: { uri },
        },
      );
      return (res as LspDocumentSymbolResult) ?? null;
    } catch {
      return null;
    }
  }

  async restartServer(serverId: string): Promise<LspServerStatus | undefined> {
    this.init();
    const status = await window.celestite?.lsp.restart(serverId);
    if (status) {
      this.applyServerStatus(status);
    }
    return status;
  }

  async stopServer(serverId: string): Promise<void> {
    this.init();
    await window.celestite?.lsp.stop(serverId);
  }
}

let singleton: LspClient | null = null;

export function getLspClient(): LspClient {
  if (!singleton) {
    singleton = new LspClient();
    singleton.init();
  }
  return singleton;
}
