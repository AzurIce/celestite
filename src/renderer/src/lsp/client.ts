import { createSignal } from "solid-js";
import type { WorkspaceSettings } from "../../../shared/ipc";
import { getTransport } from "../transport";
import {
  findMatchingLspServer,
  getLspLanguageId,
  resolveLspServerConfigs,
  resolveLspTextSyncKind,
  type LspCodeActionOrCommand,
  type LspCompletionResult,
  type LspDefinitionResult,
  type LspDiagnostic,
  type LspDocumentSymbolResult,
  type LspHover,
  type LspLocation,
  type LspLogEntry,
  type LspPosition,
  type LspPrepareRenameResult,
  type LspProgressParams,
  type LspPublishDiagnosticsParams,
  type LspRange,
  type LspSemanticTokens,
  type LspServerConfig,
  type LspServerStatus,
  type LspSignatureHelp,
  type LspSymbolInformation,
  type LspWorkspaceEdit,
} from "../../../shared/lsp";

export interface LspTextChange {
  range?: LspRange;
  text: string;
}

export interface LspWorkProgress {
  serverId: string;
  token: string;
  title: string;
  message?: string;
  percentage?: number;
}

export interface WorkspaceDiagnosticGroup {
  uri: string;
  relPath: string;
  diagnostics: LspDiagnostic[];
  errors: number;
  warnings: number;
}

export interface PathDiagnosticSummary {
  errors: number;
  warnings: number;
}

export interface LspReferenceItem {
  uri: string;
  relPath: string;
  range: LspRange;
}

export interface LspReferencesState {
  symbolLabel: string;
  sourceRelPath: string;
  loading: boolean;
  items: LspReferenceItem[];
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

const VIRTUAL_VAULT_URI_PREFIX = "vault:///";

function isRemoteTransportMode(): boolean {
  return getTransport().capabilities.mode !== "desktop-local";
}

function encodeRelPathToVaultUri(relPath: string): string {
  const clean = relPath.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (!clean) return VIRTUAL_VAULT_URI_PREFIX;
  const encoded = clean
    .split("/")
    .map((seg) => encodeURIComponent(seg))
    .join("/");
  return `${VIRTUAL_VAULT_URI_PREFIX}${encoded}`;
}

function decodeVaultUriToRelPath(uri: string): string | null {
  if (!uri.startsWith(VIRTUAL_VAULT_URI_PREFIX)) return null;
  const rawRel = uri.slice(VIRTUAL_VAULT_URI_PREFIX.length).replace(/\/+$/, "");
  if (!rawRel) return "";
  const segments = rawRel.split("/");
  const decoded: string[] = [];
  for (const seg of segments) {
    if (!seg) return null;
    let value: string;
    try {
      value = decodeURIComponent(seg);
    } catch {
      return null;
    }
    if (
      !value ||
      value === "." ||
      value === ".." ||
      value.includes("/") ||
      value.includes("\\") ||
      value.includes("\0")
    ) {
      return null;
    }
    decoded.push(value);
  }
  return decoded.join("/");
}

/**
 * Converts a Vault root + relative POSIX path to a document URI.
 * - Local Electron desktop: RFC 8089 `file://` URI matching Node's `pathToFileURL`
 *   and Rust's `url::Url::from_file_path`.
 * - Remote / Web mode: virtual `vault:///` URI rewritten by server `lspUriRewrite`.
 */
export function relPathToFileUri(rootPath: string, relPath: string): string {
  if (isRemoteTransportMode()) {
    return encodeRelPathToVaultUri(relPath);
  }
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
 * Converts a `vault:///` or `file://` URI back into a Vault-relative POSIX path.
 * Strictly enforces Vault isolation: returns `null` for unrecognized schemes or
 * paths outside the active Vault root.
 */
export function fileUriToRelPath(
  rootPath: string | null,
  uri: string,
): string | null {
  if (!rootPath) return null;
  if (uri.startsWith(VIRTUAL_VAULT_URI_PREFIX)) {
    return decodeVaultUriToRelPath(uri);
  }
  if (!uri.startsWith("file://")) return null;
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
  private readonly progressSignal = createSignal<
    Record<string, LspWorkProgress>
  >({});
  private readonly referencesSignal = createSignal<LspReferencesState | null>(
    null,
  );
  private readonly statusNoticeSignal = createSignal<string | null>(null);

  private readonly openDocs = new Map<string, TrackedOpenDoc>();
  private readonly semanticListeners = new Map<string, Set<() => void>>();
  private readonly diagListeners = new Map<string, Set<DiagnosticsListener>>();
  private readonly diagOwners = new Map<string, string>();
  private statusNoticeTimer: number | null = null;
  private statusCache: Record<string, LspServerStatus> = {};
  private statusEpoch = 0;
  private initializedIpc = false;
  private unsubStatus: (() => void) | null = null;
  private unsubNotif: (() => void) | null = null;
  private unsubLog: (() => void) | null = null;
  private unsubReconnected: (() => void) | null = null;

  get statuses(): () => Record<string, LspServerStatus> {
    return this.statusesSignal[0];
  }

  get diagnosticsByUri(): () => Record<string, LspDiagnostic[]> {
    return this.diagnosticsSignal[0];
  }

  get logs(): () => LspLogEntry[] {
    return this.logsSignal[0];
  }

  get activeProgress(): () => Record<string, LspWorkProgress> {
    return this.progressSignal[0];
  }

  get referencesState(): () => LspReferencesState | null {
    return this.referencesSignal[0];
  }

  get statusNotice(): () => string | null {
    return this.statusNoticeSignal[0];
  }

  flashStatusNotice(message: string, durationMs = 2600): void {
    if (this.statusNoticeTimer !== null) {
      window.clearTimeout(this.statusNoticeTimer);
    }
    this.statusNoticeSignal[1](message);
    this.statusNoticeTimer = window.setTimeout(() => {
      this.statusNoticeTimer = null;
      this.statusNoticeSignal[1](null);
    }, durationMs);
  }

  setReferencesState(state: LspReferencesState | null): void {
    this.referencesSignal[1](state);
  }

  private clearProgressForServer(serverId: string): void {
    this.progressSignal[1]((prev) => {
      let changed = false;
      const next: Record<string, LspWorkProgress> = {};
      for (const [k, item] of Object.entries(prev)) {
        if (item.serverId === serverId) {
          changed = true;
        } else {
          next[k] = item;
        }
      }
      return changed ? next : prev;
    });
  }

  private applyServerStatus(status: LspServerStatus): void {
    const prevState = this.statusCache[status.serverId]?.state;
    this.statusEpoch += 1;
    this.statusCache = {
      ...this.statusCache,
      [status.serverId]: status,
    };
    this.statusesSignal[1](this.statusCache);

    if (prevState !== status.state) this.refreshSemanticTokens(status.serverId);

    // If a server just became ready, replay any open docs not yet synced
    if (status.state === "ready" && prevState !== "ready") {
      this.replayOpenDocsForServer(status.serverId);
    }

    // If a server stopped/errored, mark its open docs unsynced & clear stale diagnostics/progress
    if (status.state !== "ready" && prevState === "ready") {
      this.clearProgressForServer(status.serverId);
      const affectedSet = new Set<string>();
      for (const doc of this.openDocs.values()) {
        if (doc.serverId === status.serverId) {
          doc.syncedReady = false;
          affectedSet.add(doc.uri);
        }
      }
      for (const [uri, owner] of Array.from(this.diagOwners.entries())) {
        if (owner === status.serverId) {
          affectedSet.add(uri);
          this.diagOwners.delete(uri);
        }
      }
      if (affectedSet.size > 0) {
        this.diagnosticsSignal[1]((prev) => {
          const next = { ...prev };
          for (const uri of affectedSet) {
            delete next[uri];
          }
          return next;
        });
        for (const uri of affectedSet) {
          this.notifyDiagListeners(uri, []);
        }
      }
    }
  }

  init(): void {
    if (this.initializedIpc) return;
    if (typeof window === "undefined") return;
    const transport = getTransport();
    const lsp = transport.lsp;
    if (!lsp) return;
    this.initializedIpc = true;

    const [, setDiagnostics] = this.diagnosticsSignal;
    const [, setLogs] = this.logsSignal;
    const [, setProgress] = this.progressSignal;

    this.unsubStatus = lsp.onStatusChanged((status) => {
      this.applyServerStatus(status);
    });

    this.unsubNotif = lsp.onNotification((event) => {
      if (event.method === "workspace/semanticTokens/refresh") {
        this.refreshSemanticTokens(event.serverId);
      } else if (event.method === "textDocument/publishDiagnostics") {
        const params = event.params as LspPublishDiagnosticsParams | undefined;
        if (!params || typeof params.uri !== "string") return;
        const list = Array.isArray(params.diagnostics)
          ? params.diagnostics
          : [];
        if (list.length > 0) {
          this.diagOwners.set(params.uri, event.serverId);
        } else {
          this.diagOwners.delete(params.uri);
        }
        setDiagnostics((prev) => {
          if (list.length === 0 && !(params.uri in prev)) return prev;
          const next = { ...prev };
          if (list.length === 0) {
            delete next[params.uri];
          } else {
            next[params.uri] = list;
          }
          return next;
        });
        this.notifyDiagListeners(params.uri, list);
      } else if (event.method === "$/progress") {
        const params = event.params as LspProgressParams | undefined;
        if (
          !params ||
          (typeof params.token !== "string" &&
            typeof params.token !== "number") ||
          !params.value
        ) {
          return;
        }
        const key = `${event.serverId}::${String(params.token)}`;
        const val = params.value;
        if (val.kind === "end") {
          setProgress((prev) => {
            if (!(key in prev)) return prev;
            const next = { ...prev };
            delete next[key];
            return next;
          });
        } else if (val.kind === "begin") {
          setProgress((prev) => ({
            ...prev,
            [key]: {
              serverId: event.serverId,
              token: String(params.token),
              title: val.title || event.serverId,
              message: val.message,
              percentage: val.percentage,
            },
          }));
        } else if (val.kind === "report") {
          setProgress((prev) => {
            const existing = prev[key];
            if (!existing) return prev;
            return {
              ...prev,
              [key]: {
                ...existing,
                message: val.message ?? existing.message,
                percentage: val.percentage ?? existing.percentage,
              },
            };
          });
        }
      }
    });

    this.unsubLog =
      lsp.onLog?.((entry) => {
        setLogs((prev) => {
          if (prev.length > 0 && prev[prev.length - 1].id >= entry.id) {
            return prev;
          }
          const next = [...prev, entry];
          return next.length > MAX_RENDERER_LOGS
            ? next.slice(next.length - MAX_RENDERER_LOGS)
            : next;
        });
      }) ?? null;

    this.unsubReconnected =
      transport.onReconnected?.(() => {
        this.handleTransportReconnected();
      }) ?? null;

    void this.refreshStatuses();
    void this.loadLogs();
  }

  private handleTransportReconnected(): void {
    const serverIds = new Set<string>();
    for (const doc of this.openDocs.values()) {
      doc.syncedReady = false;
      serverIds.add(doc.serverId);
    }
    void this.refreshStatuses().then(() => {
      for (const serverId of serverIds) {
        if (this.getStatus(serverId)?.state === "ready") {
          this.replayOpenDocsForServer(serverId);
        } else {
          void this.ensureStarted(serverId).then((st) => {
            if (st?.state === "ready") {
              this.replayOpenDocsForServer(serverId);
            }
          });
        }
      }
    });
  }

  rebindTransport(): void {
    this.unsubStatus?.();
    this.unsubStatus = null;
    this.unsubNotif?.();
    this.unsubNotif = null;
    this.unsubLog?.();
    this.unsubLog = null;
    this.unsubReconnected?.();
    this.unsubReconnected = null;
    this.initializedIpc = false;

    this.openDocs.clear();
    this.diagOwners.clear();
    this.statusEpoch += 1;
    this.statusCache = {};
    this.statusesSignal[1]({});
    this.diagnosticsSignal[1]({});
    this.logsSignal[1]([]);
    this.progressSignal[1]({});
    this.referencesSignal[1](null);
    for (const [uri] of this.diagListeners) {
      this.notifyDiagListeners(uri, []);
    }

    this.init();
  }

  async loadLogs(): Promise<void> {
    const lsp = getTransport().lsp;
    if (!lsp?.getLogs) return;
    try {
      const entries = await lsp.getLogs();
      this.logsSignal[1](entries);
    } catch {
      // Ignore if IPC not ready
    }
  }

  async clearLogs(serverId?: string): Promise<void> {
    const lsp = getTransport().lsp;
    if (!lsp?.clearLogs) return;
    await lsp.clearLogs(serverId);
    if (!serverId) {
      this.logsSignal[1]([]);
    } else {
      this.logsSignal[1]((prev) =>
        prev.filter((entry) => entry.serverId !== serverId),
      );
    }
  }

  async refreshStatuses(): Promise<void> {
    const lsp = getTransport().lsp;
    if (!lsp) return;
    const myEpoch = this.statusEpoch;
    try {
      const list = await lsp.listStatus();
      // Never overwrite newer live status events with an older listStatus snapshot
      if (this.statusEpoch !== myEpoch) return;
      const map: Record<string, LspServerStatus> = {};
      for (const item of list) {
        map[item.serverId] = item;
      }
      const previous = this.statusCache;
      this.statusCache = map;
      this.statusesSignal[1](map);
      for (const id of this.semanticListeners.keys()) {
        if (previous[id]?.state !== map[id]?.state)
          this.refreshSemanticTokens(id);
      }
    } catch {
      // Ignore if IPC not ready
    }
  }

  resetWorkspace(): void {
    this.openDocs.clear();
    this.diagOwners.clear();
    this.diagnosticsSignal[1]({});
    this.progressSignal[1]({});
    this.referencesSignal[1](null);
    for (const [uri] of this.diagListeners) {
      this.notifyDiagListeners(uri, []);
    }
    void this.refreshStatuses();
  }

  async ensureStarted(serverId: string): Promise<LspServerStatus | undefined> {
    this.init();
    const lsp = getTransport().lsp;
    if (!lsp) return undefined;
    try {
      const status = await lsp.ensureStarted(serverId);
      if (status) {
        this.applyServerStatus(status);
      }
      return status;
    } catch {
      return undefined;
    }
  }

  getWorkspaceDiagnostics(rootPath: string | null): WorkspaceDiagnosticGroup[] {
    if (!rootPath) return [];
    const byUri = this.diagnosticsSignal[0]();
    const groups: WorkspaceDiagnosticGroup[] = [];
    for (const [uri, diagnostics] of Object.entries(byUri)) {
      if (!diagnostics || diagnostics.length === 0) continue;
      const relPath = fileUriToRelPath(rootPath, uri);
      if (!relPath) continue;
      let errors = 0;
      let warnings = 0;
      for (const d of diagnostics) {
        const sev = d.severity ?? 1;
        if (sev === 1) errors += 1;
        else if (sev === 2) warnings += 1;
      }
      groups.push({
        uri,
        relPath,
        diagnostics: [...diagnostics].sort((a, b) => {
          const sa = a.severity ?? 1;
          const sb = b.severity ?? 1;
          if (sa !== sb) return sa - sb;
          if (a.range.start.line !== b.range.start.line) {
            return a.range.start.line - b.range.start.line;
          }
          return a.range.start.character - b.range.start.character;
        }),
        errors,
        warnings,
      });
    }
    groups.sort((a, b) => {
      if (a.errors > 0 !== b.errors > 0) return a.errors > 0 ? -1 : 1;
      if (a.warnings > 0 !== b.warnings > 0) return a.warnings > 0 ? -1 : 1;
      return a.relPath.localeCompare(b.relPath);
    });
    return groups;
  }

  getDiagnosticSummaryMap(
    rootPath: string | null,
  ): Map<string, PathDiagnosticSummary> {
    const map = new Map<string, PathDiagnosticSummary>();
    if (!rootPath) return map;
    const byUri = this.diagnosticsSignal[0]();

    const addCounts = (path: string, errors: number, warnings: number) => {
      if (errors === 0 && warnings === 0) return;
      const prev = map.get(path);
      if (prev) {
        prev.errors += errors;
        prev.warnings += warnings;
      } else {
        map.set(path, { errors, warnings });
      }
    };

    for (const [uri, list] of Object.entries(byUri)) {
      if (!list || list.length === 0) continue;
      const relPath = fileUriToRelPath(rootPath, uri);
      if (!relPath) continue;
      let errors = 0;
      let warnings = 0;
      for (const d of list) {
        const sev = d.severity ?? 1;
        if (sev === 1) errors += 1;
        else if (sev === 2) warnings += 1;
      }
      if (errors === 0 && warnings === 0) continue;
      addCounts(relPath, errors, warnings);

      // Propagate counts up to ancestor directories for FileTree badges
      const parts = relPath.split("/");
      let acc = "";
      for (let i = 0; i < parts.length - 1; i++) {
        acc = acc ? `${acc}/${parts[i]}` : parts[i];
        addCounts(acc, errors, warnings);
      }
    }
    return map;
  }

  getTotalDiagnosticCounts(rootPath: string | null): {
    errors: number;
    warnings: number;
    files: number;
  } {
    if (!rootPath) return { errors: 0, warnings: 0, files: 0 };
    const byUri = this.diagnosticsSignal[0]();
    let errors = 0;
    let warnings = 0;
    let files = 0;
    for (const [uri, list] of Object.entries(byUri)) {
      if (!list || list.length === 0) continue;
      if (!fileUriToRelPath(rootPath, uri)) continue;
      let fileHasIssue = false;
      for (const d of list) {
        const sev = d.severity ?? 1;
        if (sev === 1) {
          errors += 1;
          fileHasIssue = true;
        } else if (sev === 2) {
          warnings += 1;
          fileHasIssue = true;
        }
      }
      if (fileHasIssue) files += 1;
    }
    return { errors, warnings, files };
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

  private refreshSemanticTokens(serverId: string) {
    this.semanticListeners.get(serverId)?.forEach((listener) => listener());
  }

  subscribeSemanticRefresh(serverId: string, listener: () => void): () => void {
    const listeners =
      this.semanticListeners.get(serverId) ?? new Set<() => void>();
    this.semanticListeners.set(serverId, listeners);
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      if (!listeners.size) this.semanticListeners.delete(serverId);
    };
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
        getTransport().lsp.notify(serverId, "textDocument/didOpen", {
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
        status = await getTransport().lsp.ensureStarted(server.id);
        if (status) {
          this.applyServerStatus(status);
        }
      }
      if (status?.state === "ready" && this.openDocs.get(key) === tracked) {
        if (!tracked.syncedReady) {
          tracked.syncedReady = true;
          tracked.didOpenPromise =
            getTransport().lsp.notify(server.id, "textDocument/didOpen", {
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
   * Returns true if `(serverId, uri)` is currently tracked as an open LSP document.
   */
  isDocumentOpen(serverId: string, uri: string): boolean {
    return this.openDocs.has(this.docKey(serverId, uri));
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
      await getTransport().lsp.notify(serverId, "textDocument/didChange", {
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
    const tracked = this.openDocs.get(key);
    if (!tracked) return;

    const sync = status.capabilities?.textDocumentSync;
    const includeText =
      typeof sync === "object" &&
      typeof sync.save === "object" &&
      Boolean(sync.save.includeText);

    void (async () => {
      await tracked.openPromise;
      await tracked.didOpenPromise;
      await tracked.lastChangePromise;
      if (this.openDocs.get(key) !== tracked) return;
      await getTransport().lsp.notify(server.id, "textDocument/didSave", {
        textDocument: { uri },
        ...(includeText ? { text } : {}),
      });
    })();
  }

  /**
   * Synchronizes an external disk reload for an open LSP document by pushing a
   * full `textDocument/didChange` followed by `textDocument/didSave`.
   */
  syncExternalContent(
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

    if (this.getSyncKind(server.id) !== 0) {
      void this.changeDocument(server.id, uri, [{ text }]);
    }
    this.notifySaved(rootPath, relPath, text, settings);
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
      void getTransport().lsp.notify(serverId, "textDocument/didClose", {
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
      const res = await getTransport().lsp.request(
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
      const res = await getTransport().lsp.request(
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
      const res = await getTransport().lsp.request(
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
      const res = await getTransport().lsp.request(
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

  async references(
    serverId: string,
    uri: string,
    position: LspPosition,
    includeDeclaration = true,
  ): Promise<LspLocation[]> {
    const status = this.getStatus(serverId);
    if (status?.state !== "ready" || !status.capabilities?.referencesProvider) {
      return [];
    }
    try {
      const res = await getTransport().lsp.request(
        serverId,
        "textDocument/references",
        {
          textDocument: { uri },
          position,
          context: { includeDeclaration },
        },
      );
      return Array.isArray(res) ? (res as LspLocation[]) : [];
    } catch {
      return [];
    }
  }

  async workspaceSymbols(
    serverId: string,
    query: string,
  ): Promise<LspSymbolInformation[]> {
    const status = this.getStatus(serverId);
    if (
      status?.state !== "ready" ||
      !status.capabilities?.workspaceSymbolProvider
    ) {
      return [];
    }
    try {
      const res = await getTransport().lsp.request(
        serverId,
        "workspace/symbol",
        { query },
      );
      return Array.isArray(res) ? (res as LspSymbolInformation[]) : [];
    } catch {
      return [];
    }
  }

  async signatureHelp(
    serverId: string,
    uri: string,
    position: LspPosition,
    triggerCharacter?: string,
    isRetrigger = false,
  ): Promise<LspSignatureHelp | null> {
    const status = this.getStatus(serverId);
    if (
      status?.state !== "ready" ||
      !status.capabilities?.signatureHelpProvider
    ) {
      return null;
    }
    try {
      const res = await getTransport().lsp.request(
        serverId,
        "textDocument/signatureHelp",
        {
          textDocument: { uri },
          position,
          context: triggerCharacter
            ? { triggerKind: 2, triggerCharacter, isRetrigger }
            : { triggerKind: 1, isRetrigger },
        },
      );
      return (res as LspSignatureHelp | null) ?? null;
    } catch {
      return null;
    }
  }

  async semanticTokensFull(
    serverId: string,
    uri: string,
  ): Promise<LspSemanticTokens | null> {
    const status = this.getStatus(serverId);
    if (
      status?.state !== "ready" ||
      !status.capabilities?.semanticTokensProvider?.full
    ) {
      return null;
    }
    try {
      const res = await getTransport().lsp.request(
        serverId,
        "textDocument/semanticTokens/full",
        {
          textDocument: { uri },
        },
      );
      if (
        res &&
        typeof res === "object" &&
        Array.isArray((res as LspSemanticTokens).data)
      ) {
        return res as LspSemanticTokens;
      }
      return null;
    } catch {
      return null;
    }
  }

  async prepareRename(
    serverId: string,
    uri: string,
    position: LspPosition,
  ): Promise<LspPrepareRenameResult> {
    const status = this.getStatus(serverId);
    const renameCap = status?.capabilities?.renameProvider;
    const hasPrepare =
      typeof renameCap === "object" && Boolean(renameCap?.prepareProvider);
    if (status?.state !== "ready" || !hasPrepare) {
      return null;
    }
    try {
      const res = await getTransport().lsp.request(
        serverId,
        "textDocument/prepareRename",
        {
          textDocument: { uri },
          position,
        },
      );
      return (res as LspPrepareRenameResult) ?? null;
    } catch {
      return null;
    }
  }

  async rename(
    serverId: string,
    uri: string,
    position: LspPosition,
    newName: string,
  ): Promise<LspWorkspaceEdit | null> {
    const status = this.getStatus(serverId);
    if (status?.state !== "ready" || !status.capabilities?.renameProvider) {
      return null;
    }
    const res = await getTransport().lsp.request(
      serverId,
      "textDocument/rename",
      {
        textDocument: { uri },
        position,
        newName,
      },
    );
    return (res as LspWorkspaceEdit | null) ?? null;
  }

  async codeActions(
    serverId: string,
    uri: string,
    range: LspRange,
    diagnostics: LspDiagnostic[],
  ): Promise<LspCodeActionOrCommand[]> {
    const status = this.getStatus(serverId);
    if (status?.state !== "ready" || !status.capabilities?.codeActionProvider) {
      return [];
    }
    try {
      const res = await getTransport().lsp.request(
        serverId,
        "textDocument/codeAction",
        {
          textDocument: { uri },
          range,
          context: { diagnostics },
        },
      );
      return Array.isArray(res) ? (res as LspCodeActionOrCommand[]) : [];
    } catch {
      return [];
    }
  }

  async restartServer(serverId: string): Promise<LspServerStatus | undefined> {
    this.init();
    const status = await getTransport().lsp.restart(serverId);
    if (status) {
      this.applyServerStatus(status);
    }
    return status;
  }

  async stopServer(serverId: string): Promise<void> {
    this.init();
    await getTransport().lsp.stop(serverId);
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
