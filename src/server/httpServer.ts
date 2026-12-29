import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { existsSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";
import { LspManager } from "../core/lsp";
import {
  rewriteClientToHostLspPayload,
  rewriteHostToClientLspPayload,
} from "../core/lspUriRewrite";
import {
  DEFAULT_HTTP_ATTACHMENT_URL_PREFIX,
  OrcaBridgeError,
  OrcaBridgeService,
  resolveOrcaAttachmentExtension,
  resolveSafeOrcaAttachmentPath,
} from "../core/orcaBridge";
import { isValidCardId, OrcaCardStore } from "../core/orcaCardStore";
import { findPtyHostBinary, TerminalManager } from "../core/terminal";
import { isAbortError } from "../core/search";
import {
  EMPTY_GIT_STATUS,
  FileConflictError,
  ForbiddenPathError,
  getMimeType,
  handleWorkspaceAssetRequest,
  ReadOnlyWorkspaceError,
  streamLocalFileResponse,
  WorkspaceCore,
} from "../core/workspaceCore";
import {
  createWebCapabilities,
  type TransportCapabilities,
} from "../shared/capabilities";
import { extractHeadingsFromWireIr } from "../shared/notistWireHeadings";
import {
  EMPTY_WORKSPACE_SESSION_STATE,
  MAX_EXTERNAL_MEMORY_FILE_BYTES,
  MAX_EXTERNAL_MEMORY_TOTAL_BYTES,
  type ExternalMemoryFileInput,
  type WorkspaceInitResult,
  type WorkspaceSettings,
  type WorkspaceSnapshot,
} from "../shared/ipc";
import type { LspServerStatus } from "../shared/lsp";
import {
  MAX_ORCA_ATTACHMENT_BYTES,
  type OrcaChatMessage,
  type OrcaNotistCardRecord,
  type OrcaReadSessionResult,
  type OrcaSessionRecord,
  type OrcaTurnUpdateEvent,
  type OrcaVaultPinsState,
} from "../shared/orca";
import { pastedImageExtension } from "../shared/pastedImage";
import {
  renderLoginPageHtml,
  ServerAuthManager,
  type AuthConfig,
} from "./auth";
import { SseHub } from "./sseHub";
import { READ_ONLY_WS_LSP_METHODS, WsHub } from "./wsHub";

const VIRTUAL_VAULT_ROOT = "/vault";
const MAX_JSON_BODY_BYTES = 1 * 1024 * 1024;
const MAX_FS_WRITE_BODY_BYTES = 20 * 1024 * 1024;
const MAX_PASTED_IMAGE_BYTES = 20 * 1024 * 1024;
const MAX_PASTED_IMAGE_JSON_BYTES = Math.ceil(MAX_PASTED_IMAGE_BYTES * 1.4);
const MAX_IMPORT_JSON_BODY_BYTES = Math.ceil(
  MAX_EXTERNAL_MEMORY_TOTAL_BYTES * 1.4,
);
const MAX_JSON_ATTACHMENT_BODY_BYTES = Math.ceil(
  MAX_ORCA_ATTACHMENT_BYTES * 1.4,
);

class PayloadTooLargeError extends Error {
  readonly statusCode = 413;
  constructor(message = "Request body too large") {
    super(message);
    this.name = "PayloadTooLargeError";
  }
}

const READ_ONLY_LSP_METHODS = READ_ONLY_WS_LSP_METHODS;

export interface CelestiteServerOptions {
  vaultPath: string;
  host?: string;
  port?: number;
  readOnly?: boolean;
  enableGit?: boolean;
  enableOrca?: boolean;
  enableTerminal?: boolean;
  /** Optional explicit celestite-pty-host binary path (used when enableTerminal is true) */
  ptyHostBin?: string;
  disableDirenv?: boolean;
  notistBin?: string;
  allowedLspServers?: readonly string[];
  prewarmNotist?: boolean;
  webRoot?: string;
  dataDir?: string;
  /** Optional injected OrcaBridgeService (used in tests when enableOrca is true) */
  orcaBridge?: OrcaBridgeService;
  /** Optional injected OrcaCardStore (used in tests when enableOrca is true) */
  orcaCardStore?: OrcaCardStore;
  auth: AuthConfig;
}

export interface RunningCelestiteServer {
  server: Server;
  host: string;
  port: number;
  baseUrl: string;
  auth: ServerAuthManager;
  capabilities: TransportCapabilities;
  workspace: WorkspaceCore;
  lspManager: LspManager;
  sseHub: SseHub;
  wsHub: WsHub;
  terminalManager?: TerminalManager;
  orcaBridge?: OrcaBridgeService;
  orcaCardStore?: OrcaCardStore;
  close: () => Promise<void>;
}

const SECURITY_HEADERS: Record<string, string> = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
};

const WEB_CSP_HEADER =
  "default-src 'self'; script-src 'self' https: 'unsafe-eval' 'wasm-unsafe-eval' 'unsafe-inline'; style-src 'self' https: 'unsafe-inline'; font-src 'self' https: data:; img-src 'self' https: http: data: blob:; media-src 'self' https: http: blob:; connect-src 'self' http: https: ws: wss: data: blob:; worker-src 'self' blob:; frame-src 'self' blob:";

function setSecurityHeaders(res: ServerResponse, isHtml = false): void {
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) {
    res.setHeader(k, v);
  }
  if (isHtml) {
    res.setHeader("Content-Security-Policy", WEB_CSP_HEADER);
  }
}

function sendJson(
  res: ServerResponse,
  statusCode: number,
  body: unknown,
  extraHeaders?: Record<string, string>,
): void {
  setSecurityHeaders(res, false);
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": String(Buffer.byteLength(payload)),
    "Cache-Control": "no-store",
    ...extraHeaders,
  });
  res.end(payload);
}

function sendText(
  res: ServerResponse,
  statusCode: number,
  text: string,
  contentType = "text/plain; charset=utf-8",
  extraHeaders?: Record<string, string>,
): void {
  setSecurityHeaders(res, contentType.startsWith("text/html"));
  res.writeHead(statusCode, {
    "Content-Type": contentType,
    "Content-Length": String(Buffer.byteLength(text)),
    "Cache-Control": "no-store",
    ...extraHeaders,
  });
  res.end(text);
}

async function readRawBody(
  req: IncomingMessage,
  maxBytes: number,
): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf =
      typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer);
    total += buf.length;
    if (total > maxBytes) {
      throw new PayloadTooLargeError("Request body too large");
    }
    chunks.push(buf);
  }
  return total === 0 ? Buffer.alloc(0) : Buffer.concat(chunks);
}

async function readJsonBody(
  req: IncomingMessage,
  maxBytes = MAX_JSON_BODY_BYTES,
): Promise<Record<string, unknown>> {
  const buf = await readRawBody(req, maxBytes);
  if (buf.length === 0) return {};
  const raw = buf.toString("utf8");
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Expected JSON object");
  }
  return parsed as Record<string, unknown>;
}

function rewriteVirtualVaultInOutgoingPrompt(
  text: string,
  rootRealPath: string,
): string {
  if (!/^\[Celestite Context\]\r?\n/.test(text)) return text;
  return text.replace(
    /^(\[Celestite Context\]\r?\nvault:\s+)\/vault(?=\s|$)/,
    `$1${rootRealPath}`,
  );
}

function sanitizeOrcaMessageForHttp(
  msg: OrcaChatMessage,
  rootRealPath: string,
): OrcaChatMessage {
  if (msg.role !== "user" || !/^\[Celestite Context\]\r?\n/.test(msg.text)) {
    return msg;
  }
  const normRoot = rootRealPath.replace(/\/+$/, "");
  const escapedRoot = normRoot.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const rewritten = msg.text.replace(
    new RegExp(
      `^(\\[Celestite Context\\]\\r?\\nvault:\\s+)${escapedRoot}(?=\\s|$)`,
    ),
    `$1${VIRTUAL_VAULT_ROOT}`,
  );
  return rewritten === msg.text ? msg : { ...msg, text: rewritten };
}

function sanitizeOrcaReadResultForHttp(
  snapshot: OrcaReadSessionResult,
  rootRealPath: string,
): OrcaReadSessionResult {
  return {
    ...snapshot,
    messages: snapshot.messages.map((m) =>
      sanitizeOrcaMessageForHttp(m, rootRealPath),
    ),
  };
}

function sanitizeOrcaTurnUpdateForHttp(
  event: OrcaTurnUpdateEvent,
  rootRealPath: string,
): OrcaTurnUpdateEvent {
  if (!event.messages) return event;
  return {
    ...event,
    messages: event.messages.map((m) =>
      sanitizeOrcaMessageForHttp(m, rootRealPath),
    ),
  };
}

async function pipeWebResponse(
  webRes: Response,
  res: ServerResponse,
): Promise<void> {
  setSecurityHeaders(res, false);
  const headers: Record<string, string> = {};
  webRes.headers.forEach((v, k) => {
    headers[k] = v;
  });
  res.writeHead(webRes.status, headers);
  if (!webRes.body) {
    res.end();
    return;
  }
  const nodeStream = Readable.fromWeb(
    webRes.body as unknown as Parameters<typeof Readable.fromWeb>[0],
  );
  await new Promise<void>((resolveStream, rejectStream) => {
    nodeStream.on("error", rejectStream);
    res.on("close", resolveStream);
    res.on("finish", resolveStream);
    nodeStream.pipe(res);
  }).catch(() => {
    try {
      res.end();
    } catch {
      // ignore
    }
  });
}

function wantsHtml(req: IncomingMessage, pathname: string): boolean {
  if (pathname.startsWith("/api/")) return false;
  const accept = req.headers.accept ?? "";
  return accept.includes("text/html");
}

function sanitizeLspStatusForHttp(status: LspServerStatus): LspServerStatus {
  return {
    serverId: status.serverId,
    name: status.name,
    state: status.state,
    command: status.serverId,
    ...(status.serverInfo ? { serverInfo: status.serverInfo } : {}),
    ...(status.positionEncoding
      ? { positionEncoding: status.positionEncoding }
      : {}),
    ...(status.positionEncodingExplicit !== undefined
      ? { positionEncodingExplicit: status.positionEncodingExplicit }
      : {}),
    ...(status.initDurationMs !== undefined
      ? { initDurationMs: status.initDurationMs }
      : {}),
    ...(status.capabilities ? { capabilities: status.capabilities } : {}),
    ...(status.message ? { message: status.message } : {}),
  };
}

/**
 * Recursively scrubs any host absolute paths and `file://<realRoot>/...` URIs
 * from JSON payloads returned by LSP/Notist, rewriting them to vault-relative
 * paths (`relPath`) or virtual URIs (`file:///vault/...`).
 */
export function scrubHostPathsFromPayload(
  value: unknown,
  rootRealPath: string,
  uriMode: "relPath" | "virtualUri" = "relPath",
): unknown {
  const rootUriPrefix = pathToFileURL(rootRealPath).href.replace(/\/+$/, "");
  const normRoot = rootRealPath.replace(/\/+$/, "");

  const rewriteString = (str: string): string => {
    if (str.startsWith(`${rootUriPrefix}/`) || str === rootUriPrefix) {
      const suffix = str.slice(rootUriPrefix.length).replace(/^\/+/, "");
      let decoded = suffix;
      try {
        decoded = suffix
          .split("/")
          .map((seg) => decodeURIComponent(seg))
          .join("/");
      } catch {
        // keep suffix
      }
      if (uriMode === "relPath") {
        return decoded;
      }
      const encoded = decoded
        .split("/")
        .map((seg) => encodeURIComponent(seg))
        .join("/");
      return `file://${VIRTUAL_VAULT_ROOT}/${encoded}`;
    }
    if (str.startsWith(`${normRoot}${sep}`) || str === normRoot) {
      const rel = relative(normRoot, str).split(sep).join("/");
      return uriMode === "relPath" ? rel : `${VIRTUAL_VAULT_ROOT}/${rel}`;
    }
    if (str.includes(rootUriPrefix)) {
      const replacement =
        uriMode === "relPath" ? "" : `file://${VIRTUAL_VAULT_ROOT}`;
      return str.split(rootUriPrefix).join(replacement);
    }
    if (str.includes(normRoot)) {
      return str
        .split(normRoot)
        .join(uriMode === "relPath" ? "" : VIRTUAL_VAULT_ROOT);
    }
    return str;
  };

  if (typeof value === "string") return rewriteString(value);
  if (Array.isArray(value)) {
    return value.map((item) =>
      scrubHostPathsFromPayload(item, rootRealPath, uriMode),
    );
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = scrubHostPathsFromPayload(v, rootRealPath, uriMode);
    }
    return out;
  }
  return value;
}

function sanitizeIncomingAssetBaseUrls(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeIncomingAssetBaseUrls(item));
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (k === "assetBaseUrl" && typeof v === "string") {
        const trimmed = v.trim();
        out[k] =
          trimmed.startsWith("/") ||
          trimmed.startsWith("http://") ||
          trimmed.startsWith("https://")
            ? trimmed
            : "/api/files/";
      } else {
        out[k] = sanitizeIncomingAssetBaseUrls(v);
      }
    }
    return out;
  }
  return value;
}

function resolveDefaultWebRoot(): string | null {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(here, "../web"),
    resolve(here, "../../out/web"),
    resolve(process.cwd(), "out/web"),
  ];
  for (const dir of candidates) {
    if (existsSync(join(dir, "index.html"))) {
      return dir;
    }
  }
  return null;
}

function isWriteMethod(method: string): boolean {
  const m = method.toUpperCase();
  return m === "POST" || m === "PUT" || m === "PATCH" || m === "DELETE";
}

function isWriteFsRoute(pathname: string, method: string): boolean {
  const upper = method.toUpperCase();
  if (
    pathname === "/api/fs/write" ||
    pathname === "/api/fs/create" ||
    pathname === "/api/fs/create-file" ||
    pathname === "/api/fs/create-folder" ||
    pathname === "/api/fs/mkdir" ||
    pathname === "/api/fs/rename" ||
    pathname === "/api/fs/delete" ||
    pathname === "/api/fs/import" ||
    pathname === "/api/fs/import-files" ||
    pathname === "/api/fs/paste-image" ||
    pathname === "/api/workspace/settings"
  ) {
    return true;
  }
  if (pathname.startsWith("/api/fs/") && isWriteMethod(upper)) {
    return true;
  }
  if (pathname.startsWith("/api/files/") && isWriteMethod(upper)) {
    return true;
  }
  return false;
}

export async function startCelestiteServer(
  options: CelestiteServerOptions,
): Promise<RunningCelestiteServer> {
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? 4711;
  const readOnly = options.readOnly ?? true;
  const enableGit = options.enableGit ?? !readOnly;
  const enableOrca = options.enableOrca ?? false;
  const enableTerminalRequested = options.enableTerminal ?? false;
  const webRoot = options.webRoot ?? resolveDefaultWebRoot();
  const effectiveDataDir =
    options.dataDir ?? join(homedir(), ".local", "share", "celestite-server");

  const auth = new ServerAuthManager({
    ...options.auth,
    host,
  });

  const allowedServerIds =
    options.allowedLspServers ?? (readOnly ? ["notist"] : undefined);

  let wsHub: WsHub | null = null;

  const sseHub = new SseHub({
    onMergedWatchedDirsChanged: async (mergedDirs) => {
      await workspace.setWatchedDirs(mergedDirs);
    },
  });

  const lspManager = new LspManager(
    {
      onStatusChanged: (status) => {
        const sanitized = sanitizeLspStatusForHttp(status);
        sseHub.broadcastLspStatus(sanitized);
        wsHub?.broadcastLspStatus(sanitized);
      },
      onNotification: (event) => {
        const root = workspace.getRootPath();
        const safeParams = root
          ? rewriteHostToClientLspPayload(event.params, root)
          : event.params;
        const safeEvent = {
          serverId: event.serverId,
          method: event.method,
          params: safeParams,
        };
        sseHub.broadcastLspNotification(safeEvent);
        wsHub?.broadcastLspNotification(event);
      },
      onLog: (entry) => {
        wsHub?.broadcastLspLog(entry);
      },
    },
    {
      disableDirenv: options.disableDirenv ?? false,
      notistBin: options.notistBin,
      allowedServerIds,
    },
  );

  const MAX_TRACKED_FILE_FINGERPRINTS = 2048;
  const fileDiskFingerprints = new Map<string, string>();
  const recordOrNotifyDiskFingerprint = (
    absPath: string,
    mtimeMs: number,
    size: number,
  ): boolean => {
    const fp = `${mtimeMs}:${size}`;
    const prev = fileDiskFingerprints.get(absPath);
    if (prev === fp) return false;
    if (fileDiskFingerprints.size >= MAX_TRACKED_FILE_FINGERPRINTS) {
      const oldestKey = fileDiskFingerprints.keys().next().value;
      if (oldestKey !== undefined) fileDiskFingerprints.delete(oldestKey);
    }
    fileDiskFingerprints.set(absPath, fp);
    if (prev !== undefined) {
      lspManager.notifyWatchedFilesChanged([
        { uri: pathToFileURL(absPath).href, type: 2 },
      ]);
      return true;
    }
    return false;
  };
  const syncDiskFingerprintForPath = async (absPath: string): Promise<void> => {
    try {
      const info = await stat(absPath);
      if (info.isFile()) {
        recordOrNotifyDiskFingerprint(absPath, info.mtimeMs, info.size);
      }
    } catch {
      fileDiskFingerprints.delete(absPath);
    }
  };

  const workspace = new WorkspaceCore({
    lspManager,
    dataDir: options.dataDir,
    readOnly,
    enableGit,
    blockSensitivePaths: true,
    emitter: {
      onWorkspaceChanged: (event) => {
        // WorkspaceCore already forwards workspace/didChangeWatchedFiles to
        // lspManager before emitting onWorkspaceChanged; keep our unwatched
        // disk fingerprint cache synchronized to avoid stale or duplicate
        // invalidations.
        if (event.hasUnknownChanges) {
          fileDiskFingerprints.clear();
        } else {
          const root = workspace.getRootPath();
          if (root) {
            for (const change of event.changes) {
              const abs = resolve(root, change.path);
              fileDiskFingerprints.delete(abs);
            }
          }
        }
        sseHub.broadcastWorkspaceChanged(event);
        wsHub?.broadcastWorkspaceChanged(event);
      },
      onGitChanged: () => {
        sseHub.broadcastGitChanged();
        wsHub?.broadcastGitChanged();
      },
    },
  });

  const initialSnapshot = await workspace.openWorkspace(options.vaultPath);
  if (!initialSnapshot) {
    workspace.dispose();
    lspManager.dispose();
    sseHub.dispose();
    throw new Error(`Vault directory not found: ${options.vaultPath}`);
  }

  const rootRealPath = workspace.getRootPath()!;

  const resolvedPtyHostBin = enableTerminalRequested
    ? options.ptyHostBin !== undefined
      ? options.ptyHostBin && existsSync(options.ptyHostBin)
        ? options.ptyHostBin
        : null
      : findPtyHostBinary()
    : null;
  const terminalEnabled = Boolean(
    enableTerminalRequested && resolvedPtyHostBin,
  );
  const terminalManager = terminalEnabled
    ? new TerminalManager(() => workspace.getRootPath(), {
        ptyHostBin: resolvedPtyHostBin!,
      })
    : undefined;

  const sanitizeSessionForHttp = (
    rec: OrcaSessionRecord,
  ): OrcaSessionRecord => ({
    ...rec,
    vaultRoot:
      rec.vaultRoot === rootRealPath ? VIRTUAL_VAULT_ROOT : rec.vaultRoot,
  });

  const sanitizeVaultPinsForHttp = (
    state: OrcaVaultPinsState,
  ): OrcaVaultPinsState => ({
    ...state,
    vaultRoot:
      state.vaultRoot === rootRealPath ? VIRTUAL_VAULT_ROOT : state.vaultRoot,
  });

  const sanitizeCardForHttp = (
    card: OrcaNotistCardRecord,
  ): OrcaNotistCardRecord => ({
    ...card,
    vaultRoot:
      card.vaultRoot === rootRealPath ? VIRTUAL_VAULT_ROOT : card.vaultRoot,
  });

  const resolveVaultRootParam = (raw: string | null | undefined): string => {
    const trimmed = raw?.trim() ?? "";
    if (!trimmed || trimmed === VIRTUAL_VAULT_ROOT) {
      return rootRealPath;
    }
    return trimmed;
  };

  let orcaBridge: OrcaBridgeService | undefined;
  let orcaCardStore: OrcaCardStore | undefined;
  if (enableOrca) {
    orcaBridge =
      options.orcaBridge ??
      new OrcaBridgeService({
        dataDir: effectiveDataDir,
        attachmentUrlPrefix: DEFAULT_HTTP_ATTACHMENT_URL_PREFIX,
      });
    orcaBridge.setTurnUpdateEmitter((event) => {
      const sanitized = sanitizeOrcaTurnUpdateForHttp(event, rootRealPath);
      sseHub.broadcastOrcaTurnUpdate(sanitized);
      wsHub?.broadcastOrcaTurnUpdate(sanitized);
    });

    orcaCardStore =
      options.orcaCardStore ??
      new OrcaCardStore(join(effectiveDataDir, "orca-cards"));
    orcaCardStore.setCardCreatedListener((card) => {
      const sanitized = sanitizeCardForHttp(card);
      sseHub.broadcastOrcaCardCreated(sanitized);
      wsHub?.broadcastOrcaCardCreated(sanitized);
    });
  }

  const capabilities = createWebCapabilities({
    readOnly,
    git: enableGit,
    notistRender: true,
    lspFull: !readOnly,
    search: true,
    terminal: terminalEnabled,
    orca: enableOrca,
  });

  const activeWsHub = new WsHub({
    auth,
    rootRealPath,
    readOnly,
    capabilities,
    lspManager,
    terminalManager,
    setClientWatchedDirs: (clientId, dirs) =>
      sseHub.setClientWatchedDirs(clientId, dirs),
    removeClientWatchedDirs: (clientId) =>
      sseHub.removeClientWatchedDirs(clientId),
  });
  wsHub = activeWsHub;

  if (options.prewarmNotist !== false) {
    void lspManager.ensureStarted("notist").catch(() => undefined);
  }

  const buildSanitizedWorkspaceInit =
    async (): Promise<WorkspaceInitResult> => {
      const [entries, git] = await Promise.all([
        workspace.listDir(""),
        enableGit
          ? workspace.getGitStatus()
          : Promise.resolve(EMPTY_GIT_STATUS),
      ]);
      const sanitized: WorkspaceSnapshot = {
        rootPath: VIRTUAL_VAULT_ROOT,
        name: initialSnapshot.name,
        displayPath: initialSnapshot.name,
        entries,
        git,
        settings: workspace.getSettings(),
        sessionState: { ...EMPTY_WORKSPACE_SESSION_STATE },
        recent: [],
        railItems: [],
      };
      return {
        workspace: sanitized,
        recent: [],
        railItems: [],
      };
    };

  const serveStaticFile = async (
    req: IncomingMessage,
    res: ServerResponse,
    pathname: string,
  ): Promise<void> => {
    if (!webRoot) {
      sendText(
        res,
        404,
        "Web UI bundle not found. Run `bun run build:web` first.",
      );
      return;
    }

    const cleanPath = pathname.replace(/^\/+/, "");
    const segments = cleanPath ? cleanPath.split("/") : [];
    if (
      segments.some(
        (seg) => !seg || seg === "." || seg === ".." || seg.includes("\\"),
      )
    ) {
      sendText(res, 400, "Bad Request");
      return;
    }

    const resolvedRoot = resolve(webRoot);
    let candidate =
      segments.length > 0
        ? resolve(resolvedRoot, ...segments)
        : join(resolvedRoot, "index.html");

    if (
      candidate !== resolvedRoot &&
      !candidate.startsWith(resolvedRoot + sep)
    ) {
      sendText(res, 403, "Forbidden");
      return;
    }

    let fileStat;
    try {
      fileStat = await stat(candidate);
      if (fileStat.isDirectory()) {
        candidate = join(candidate, "index.html");
        fileStat = await stat(candidate);
      }
    } catch {
      // SPA fallback for client routes (only if not asking for an asset extension)
      if (!cleanPath.includes(".") || cleanPath === "index.html") {
        candidate = join(resolvedRoot, "index.html");
        try {
          fileStat = await stat(candidate);
        } catch {
          sendText(res, 404, "Not Found");
          return;
        }
      } else {
        sendText(res, 404, "Not Found");
        return;
      }
    }

    const contentType = getMimeType(candidate);
    const isHtml = contentType.startsWith("text/html");
    setSecurityHeaders(res, isHtml);
    const isServiceWorker = cleanPath === "sw.js";
    const cacheControl = isServiceWorker
      ? "no-cache"
      : cleanPath.startsWith("assets/") ||
          cleanPath.startsWith("pdfjs/") ||
          cleanPath.startsWith("ooxml/") ||
          cleanPath.startsWith("notist-wasm/") ||
          cleanPath.startsWith("grammars/")
        ? "public, max-age=31536000, immutable"
        : cleanPath.startsWith("icons/")
          ? "public, max-age=86400"
          : "no-cache";

    const extraHeaders: Record<string, string> = isServiceWorker
      ? { "Service-Worker-Allowed": "/" }
      : {};

    if (req.method?.toUpperCase() === "HEAD") {
      res.writeHead(200, {
        "Content-Type": contentType,
        "Content-Length": String(fileStat.size),
        "Cache-Control": cacheControl,
        ...extraHeaders,
      });
      res.end();
      return;
    }

    const bytes = await readFile(candidate);
    res.writeHead(200, {
      "Content-Type": contentType,
      "Content-Length": String(bytes.length),
      "Cache-Control": cacheControl,
      ...extraHeaders,
    });
    res.end(bytes);
  };

  const handleRequest = async (
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> => {
    const method = (req.method ?? "GET").toUpperCase();
    const url = new URL(
      req.url ?? "/",
      `http://${req.headers.host ?? "localhost"}`,
    );
    const pathname = url.pathname;

    // 1. Public health & auth endpoints
    if (pathname === "/api/health" && method === "GET") {
      sendJson(res, 200, {
        ok: true,
        mode: "headless",
        readOnly,
        authMode: auth.mode,
        runtime: "bun",
        bun: process.versions.bun ?? null,
        platform: process.platform,
      });
      return;
    }

    if (pathname === "/api/auth/status" && method === "GET") {
      const check = await auth.authenticate(req);
      sendJson(res, 200, {
        authenticated: check.authenticated,
        mode: auth.mode,
        ...(check.principal ? { user: check.principal } : {}),
        ...(auth.authPortalUrl ? { authPortalUrl: auth.authPortalUrl } : {}),
      });
      return;
    }

    if (pathname === "/api/auth/login" && method === "POST") {
      let body: Record<string, unknown>;
      try {
        body = await readJsonBody(req);
      } catch {
        sendJson(res, 400, { error: "Invalid JSON body" });
        return;
      }
      const submittedToken =
        typeof body.token === "string" ? body.token.trim() : "";

      if (auth.mode === "token") {
        if (!submittedToken || !auth.verifyRawToken(submittedToken)) {
          sendJson(res, 401, { error: "Invalid access token" });
          return;
        }
        const principal = { mode: "token" as const, subject: "token-user" };
        auth.setSessionCookie(req, res, principal);
        sendJson(res, 200, { ok: true, mode: "token", user: principal });
        return;
      }

      if (auth.mode === "jwks") {
        if (!submittedToken) {
          sendJson(res, 401, { error: "Missing JWT token" });
          return;
        }
        try {
          const principal = await auth.verifyEd25519Jwt(submittedToken);
          auth.setSessionCookie(req, res, principal);
          sendJson(res, 200, { ok: true, mode: "jwks", user: principal });
          return;
        } catch (err) {
          sendJson(res, 401, {
            error: err instanceof Error ? err.message : "Invalid JWT",
          });
          return;
        }
      }

      if (auth.mode === "none") {
        sendJson(res, 200, { ok: true, mode: "none" });
        return;
      }

      sendJson(res, 400, {
        error: `Interactive login is not used in --auth=${auth.mode} mode`,
      });
      return;
    }

    if (pathname === "/api/auth/logout" && method === "POST") {
      auth.clearSessionCookie(req, res);
      sendJson(res, 200, { ok: true });
      return;
    }

    if (pathname === "/auth/exchange" && method === "GET") {
      if (auth.mode !== "token") {
        sendText(res, 404, "Not Found");
        return;
      }
      const code = url.searchParams.get("code") ?? "";
      if (!auth.consumeExchangeCode(code)) {
        sendText(
          res,
          401,
          renderLoginPageHtml({
            mode: auth.mode,
            error: "Login link has expired or already been used.",
          }),
          "text/html; charset=utf-8",
        );
        return;
      }
      auth.setSessionCookie(req, res, { mode: "token", subject: "token-user" });
      setSecurityHeaders(res, false);
      res.writeHead(302, {
        Location: "/",
        "Cache-Control": "no-store",
      });
      res.end();
      return;
    }

    // 2. Enforce authentication on all remaining routes
    const authCheck = await auth.authenticate(req);
    if (!authCheck.authenticated) {
      const statusCode = authCheck.statusCode ?? 401;
      if (wantsHtml(req, pathname)) {
        if (auth.mode === "jwks" && auth.authPortalUrl) {
          setSecurityHeaders(res, false);
          res.writeHead(302, {
            Location: auth.authPortalUrl,
            "Cache-Control": "no-store",
          });
          res.end();
          return;
        }
        sendText(
          res,
          statusCode,
          renderLoginPageHtml({
            mode: auth.mode,
            authPortalUrl: auth.authPortalUrl,
          }),
          "text/html; charset=utf-8",
        );
        return;
      }
      sendJson(res, statusCode, { error: authCheck.error ?? "Unauthorized" });
      return;
    }

    // 3. Hard read-only route interception
    if (readOnly && isWriteFsRoute(pathname, method)) {
      sendJson(res, 403, { error: "Server is running in read-only mode" });
      return;
    }

    // Authenticated OPTIONS preflight on /api/* (e.g. Electron desktop remote client;
    // server intentionally emits no Access-Control-Allow-Origin headers so arbitrary
    // browser origins remain blocked).
    if (pathname.startsWith("/api/") && method === "OPTIONS") {
      setSecurityHeaders(res, false);
      res.writeHead(204, { "Cache-Control": "no-store" });
      res.end();
      return;
    }

    // 4. API routes
    try {
      if (pathname === "/api/capabilities" && method === "GET") {
        sendJson(res, 200, capabilities);
        return;
      }

      if (pathname === "/api/workspace" && method === "GET") {
        const snapshot = await buildSanitizedWorkspaceInit();
        sendJson(res, 200, snapshot);
        return;
      }

      if (pathname === "/api/git/status" && method === "GET") {
        const git = enableGit
          ? await workspace.getGitStatus()
          : EMPTY_GIT_STATUS;
        sendJson(res, 200, git);
        return;
      }

      if (pathname === "/api/fs/list" && method === "GET") {
        const relFolder = url.searchParams.get("path") ?? "";
        const entries = await workspace.listDir(relFolder);
        sendJson(res, 200, entries);
        return;
      }

      if (pathname === "/api/fs/stat" && method === "GET") {
        const relPath = url.searchParams.get("path") ?? "";
        if (!relPath) {
          sendJson(res, 400, { error: "Missing path parameter" });
          return;
        }
        const info = await workspace.statFile(relPath);
        sendJson(res, 200, info);
        return;
      }

      if (pathname === "/api/fs/read" && method === "GET") {
        const relPath = url.searchParams.get("path") ?? "";
        if (!relPath) {
          sendJson(res, 400, { error: "Missing path parameter" });
          return;
        }
        const absPath = await workspace.resolveWorkspaceFile(relPath);
        const file = await workspace.readFileWithMeta(relPath);
        recordOrNotifyDiskFingerprint(absPath, file.mtimeMs, file.size);
        const metaHeaders = {
          "X-Celestite-Sha256": file.sha256,
          "X-Celestite-Mtime-Ms": String(file.mtimeMs),
          "X-Celestite-Size": String(file.size),
          ETag: `"${file.sha256}"`,
        };
        const accept = req.headers.accept ?? "";
        const wantsJson =
          url.searchParams.get("format") === "json" ||
          (accept.includes("application/json") &&
            !accept.includes("*/*") &&
            !accept.includes("text/plain"));
        if (wantsJson) {
          sendJson(
            res,
            200,
            {
              path: relPath,
              content: file.content,
              mtimeMs: file.mtimeMs,
              sha256: file.sha256,
              size: file.size,
            },
            metaHeaders,
          );
          return;
        }
        sendText(
          res,
          200,
          file.content,
          "text/plain; charset=utf-8",
          metaHeaders,
        );
        return;
      }

      if (pathname === "/api/fs/write" && method === "POST") {
        const body = await readJsonBody(req, MAX_FS_WRITE_BODY_BYTES);
        const relPath =
          typeof body.path === "string"
            ? body.path
            : typeof body.relPath === "string"
              ? body.relPath
              : "";
        if (!relPath || typeof body.content !== "string") {
          sendJson(res, 400, { error: "Missing path or content" });
          return;
        }
        const expectedMtimeMs =
          typeof body.expectedMtimeMs === "number" &&
          Number.isFinite(body.expectedMtimeMs)
            ? body.expectedMtimeMs
            : undefined;
        const expectedSha256 =
          typeof body.expectedSha256 === "string" && body.expectedSha256.trim()
            ? body.expectedSha256.trim()
            : undefined;
        const written = await workspace.writeFileWithLock(
          relPath,
          body.content,
          { expectedMtimeMs, expectedSha256 },
        );
        sendJson(res, 200, written);
        return;
      }

      if (pathname === "/api/fs/create-file" && method === "POST") {
        const body = await readJsonBody(req);
        const relPath =
          typeof body.path === "string"
            ? body.path
            : typeof body.relPath === "string"
              ? body.relPath
              : "";
        if (!relPath) {
          sendJson(res, 400, { error: "Missing path" });
          return;
        }
        await workspace.createEmptyFile(relPath);
        sendJson(res, 200, { ok: true, path: relPath });
        return;
      }

      if (pathname === "/api/fs/create-folder" && method === "POST") {
        const body = await readJsonBody(req);
        const relPath =
          typeof body.path === "string"
            ? body.path
            : typeof body.relPath === "string"
              ? body.relPath
              : "";
        if (!relPath) {
          sendJson(res, 400, { error: "Missing path" });
          return;
        }
        await workspace.createDirectory(relPath);
        sendJson(res, 200, { ok: true, path: relPath });
        return;
      }

      if (pathname === "/api/fs/rename" && method === "POST") {
        const body = await readJsonBody(req);
        const oldPath =
          typeof body.oldPath === "string"
            ? body.oldPath
            : typeof body.oldRelPath === "string"
              ? body.oldRelPath
              : "";
        const newPath =
          typeof body.newPath === "string"
            ? body.newPath
            : typeof body.newRelPath === "string"
              ? body.newRelPath
              : "";
        if (!oldPath || !newPath) {
          sendJson(res, 400, { error: "Missing oldPath or newPath" });
          return;
        }
        await workspace.renameOrMoveEntry(oldPath, newPath);
        sendJson(res, 200, { ok: true, oldPath, newPath });
        return;
      }

      if (pathname === "/api/fs/delete" && method === "POST") {
        const body = await readJsonBody(req);
        const relPath =
          typeof body.path === "string"
            ? body.path
            : typeof body.relPath === "string"
              ? body.relPath
              : "";
        if (!relPath) {
          sendJson(res, 400, { error: "Missing path" });
          return;
        }
        await workspace.deleteEntry(relPath);
        sendJson(res, 200, { ok: true, path: relPath });
        return;
      }

      if (pathname === "/api/fs/paste-image" && method === "POST") {
        const contentType = (req.headers["content-type"] ?? "").toLowerCase();
        let folder = "";
        let mime = "";
        let bytes: Uint8Array;

        if (contentType.startsWith("application/json")) {
          const body = await readJsonBody(req, MAX_PASTED_IMAGE_JSON_BYTES);
          folder = typeof body.folder === "string" ? body.folder : "";
          mime = typeof body.mime === "string" ? body.mime.trim() : "";
          const b64 = typeof body.base64 === "string" ? body.base64 : "";
          if (!b64) {
            sendJson(res, 400, { error: "Missing image payload" });
            return;
          }
          const buf = Buffer.from(b64, "base64");
          if (buf.byteLength > MAX_PASTED_IMAGE_BYTES) {
            sendJson(res, 413, {
              error: `Pasted image exceeds ${Math.round(MAX_PASTED_IMAGE_BYTES / (1024 * 1024))}MB limit`,
            });
            return;
          }
          bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
        } else {
          mime = contentType.split(";")[0]?.trim() ?? "";
          const rawFolder =
            typeof req.headers["x-folder"] === "string"
              ? req.headers["x-folder"]
              : (url.searchParams.get("folder") ?? "");
          try {
            folder = rawFolder ? decodeURIComponent(rawFolder) : "";
          } catch {
            folder = rawFolder;
          }
          const buf = await readRawBody(req, MAX_PASTED_IMAGE_BYTES);
          bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
        }

        if (bytes.byteLength === 0) {
          sendJson(res, 400, { error: "Image payload is empty" });
          return;
        }
        if (!pastedImageExtension(mime)) {
          sendJson(res, 400, {
            error:
              "Unsupported image MIME type (supported: PNG, JPEG, WebP, GIF, BMP, AVIF)",
          });
          return;
        }
        const savedRelPath = await workspace.savePastedImage(
          rootRealPath,
          folder,
          mime,
          bytes,
        );
        sendJson(res, 200, { path: savedRelPath });
        return;
      }

      if (pathname === "/api/fs/import-files" && method === "POST") {
        const body = await readJsonBody(req, MAX_IMPORT_JSON_BODY_BYTES);
        const targetFolder =
          typeof body.targetFolder === "string" ? body.targetFolder : "";
        if (!Array.isArray(body.files) || body.files.length === 0) {
          sendJson(res, 400, { error: "Missing files array" });
          return;
        }
        const memoryFiles: ExternalMemoryFileInput[] = [];
        let totalBytes = 0;
        for (const entry of body.files) {
          if (!entry || typeof entry !== "object") {
            sendJson(res, 400, { error: "Invalid file entry" });
            return;
          }
          const rec = entry as Record<string, unknown>;
          const name = typeof rec.name === "string" ? rec.name : "";
          const b64 = typeof rec.base64 === "string" ? rec.base64 : "";
          if (!name) {
            sendJson(res, 400, { error: "File entry missing name" });
            return;
          }
          const buf = Buffer.from(b64, "base64");
          if (buf.byteLength > MAX_EXTERNAL_MEMORY_FILE_BYTES) {
            sendJson(res, 413, {
              error: `File "${name}" exceeds ${Math.round(MAX_EXTERNAL_MEMORY_FILE_BYTES / (1024 * 1024))}MB limit`,
            });
            return;
          }
          totalBytes += buf.byteLength;
          if (totalBytes > MAX_EXTERNAL_MEMORY_TOTAL_BYTES) {
            sendJson(res, 413, {
              error: `Total upload exceeds ${Math.round(MAX_EXTERNAL_MEMORY_TOTAL_BYTES / (1024 * 1024))}MB limit`,
            });
            return;
          }
          memoryFiles.push({
            name,
            bytes: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength),
          });
        }
        const result = await workspace.importExternalFiles(
          rootRealPath,
          targetFolder,
          memoryFiles,
        );
        sendJson(res, 200, result);
        return;
      }

      if (pathname === "/api/workspace/settings" && method === "POST") {
        const body = await readJsonBody(req);
        const rawSettings =
          body.settings &&
          typeof body.settings === "object" &&
          !Array.isArray(body.settings)
            ? (body.settings as WorkspaceSettings)
            : (body as unknown as WorkspaceSettings);
        await workspace.saveSettings(rawSettings);
        sendJson(res, 200, { ok: true, settings: workspace.getSettings() });
        return;
      }

      if (pathname === "/api/fs/index" && method === "GET") {
        const scope = url.searchParams.get("scope") ?? undefined;
        const includeHidden =
          url.searchParams.get("includeHidden") === "1" ||
          url.searchParams.get("includeHidden") === "true";
        const respectGitignoreParam = url.searchParams.get("respectGitignore");
        const respectGitignore =
          respectGitignoreParam === "0" || respectGitignoreParam === "false"
            ? false
            : true;
        const ac = new AbortController();
        const onClose = () => {
          if (!res.writableEnded) ac.abort();
        };
        req.on("close", onClose);
        try {
          const files = await workspace.listAllFiles({
            scope,
            includeHidden,
            respectGitignore,
            signal: ac.signal,
          });
          if (!res.writableEnded) {
            sendJson(res, 200, files);
          }
        } catch (err) {
          if (isAbortError(err) || res.writableEnded) return;
          throw err;
        } finally {
          req.off("close", onClose);
        }
        return;
      }

      if (pathname === "/api/search" && method === "GET") {
        const q = url.searchParams.get("q") ?? "";
        const scope = url.searchParams.get("scope") ?? undefined;
        const caseSensitive =
          url.searchParams.get("caseSensitive") === "1" ||
          url.searchParams.get("caseSensitive") === "true";
        const wholeWord =
          url.searchParams.get("wholeWord") === "1" ||
          url.searchParams.get("wholeWord") === "true";
        const regex =
          url.searchParams.get("regex") === "1" ||
          url.searchParams.get("regex") === "true";
        const includeHidden =
          url.searchParams.get("includeHidden") === "1" ||
          url.searchParams.get("includeHidden") === "true";
        const respectGitignoreParam = url.searchParams.get("respectGitignore");
        const respectGitignore =
          respectGitignoreParam === "0" || respectGitignoreParam === "false"
            ? false
            : true;
        const includeGlobs = url.searchParams
          .getAll("include")
          .flatMap((v) => v.split(","))
          .map((s) => s.trim())
          .filter(Boolean);
        const excludeGlobs = url.searchParams
          .getAll("exclude")
          .flatMap((v) => v.split(","))
          .map((s) => s.trim())
          .filter(Boolean);
        const queryId = url.searchParams.get("queryId") ?? undefined;
        const maxResultsRaw = url.searchParams.get("maxResults");
        const maxMatchesRaw = url.searchParams.get("maxMatchesPerFile");
        const maxResults = maxResultsRaw
          ? Number.parseInt(maxResultsRaw, 10)
          : undefined;
        const maxMatchesPerFile = maxMatchesRaw
          ? Number.parseInt(maxMatchesRaw, 10)
          : undefined;

        const ac = new AbortController();
        const onClose = () => {
          if (!res.writableEnded) ac.abort();
        };
        req.on("close", onClose);
        try {
          const result = await workspace.searchVault(q, {
            scope,
            caseSensitive,
            wholeWord,
            regex,
            includeHidden,
            respectGitignore,
            ...(includeGlobs.length > 0 ? { includeGlobs } : {}),
            ...(excludeGlobs.length > 0 ? { excludeGlobs } : {}),
            ...(queryId ? { queryId } : {}),
            ...(maxResults && Number.isFinite(maxResults)
              ? { maxResults }
              : {}),
            ...(maxMatchesPerFile && Number.isFinite(maxMatchesPerFile)
              ? { maxMatchesPerFile }
              : {}),
            signal: ac.signal,
          });
          if (!res.writableEnded) {
            sendJson(res, 200, result);
          }
        } catch (err) {
          if (isAbortError(err) || res.writableEnded) return;
          throw err;
        } finally {
          req.off("close", onClose);
        }
        return;
      }

      if (pathname.startsWith("/api/files/")) {
        const rawAssetPath = pathname.slice("/api/files/".length);
        const rangeHeader =
          typeof req.headers.range === "string" ? req.headers.range : null;
        const webRes = await handleWorkspaceAssetRequest(
          workspace,
          rawAssetPath,
          method,
          rangeHeader,
        );
        await pipeWebResponse(webRes, res);
        return;
      }

      if (pathname === "/api/watch/dirs" && method === "POST") {
        const body = await readJsonBody(req);
        const clientId =
          typeof body.clientId === "string" ? body.clientId : "default";
        const dirs = Array.isArray(body.dirs)
          ? body.dirs.filter((d): d is string => typeof d === "string")
          : [];
        const merged = await sseHub.setClientWatchedDirs(clientId, dirs);
        sendJson(res, 200, { ok: true, count: merged.length });
        return;
      }

      if (pathname === "/api/events" && method === "GET") {
        const clientId =
          url.searchParams.get("clientId") ?? `web-${Date.now()}`;
        setSecurityHeaders(res, false);
        sseHub.handleConnection(req, res, clientId);
        return;
      }

      if (pathname === "/api/lsp/status" && method === "GET") {
        const statuses = lspManager.listStatus().map(sanitizeLspStatusForHttp);
        sendJson(res, 200, statuses);
        return;
      }

      if (pathname === "/api/notist/evaluate" && method === "POST") {
        const body = await readJsonBody(req);
        const relPath =
          typeof body.relPath === "string" ? body.relPath.trim() : "";
        if (!relPath) {
          sendJson(res, 400, { error: "Missing relPath" });
          return;
        }
        const absPath = await workspace.resolveWorkspaceFile(relPath);
        const status = await lspManager.ensureStarted("notist");
        if (status.state !== "ready") {
          sendJson(res, 503, {
            error: status.message || "Notist LSP is not available",
          });
          return;
        }
        const text = typeof body.text === "string" ? body.text : undefined;
        if (text === undefined) {
          await syncDiskFingerprintForPath(absPath);
        }
        const uri = pathToFileURL(absPath).href;

        const evaluated = await lspManager.request(
          "notist",
          "notist/evaluateDocument",
          {
            uri,
            ...(text !== undefined ? { text } : {}),
          },
        );
        const scrubbed = scrubHostPathsFromPayload(
          evaluated,
          rootRealPath,
          "relPath",
        );
        sendJson(res, 200, scrubbed);
        return;
      }

      if (pathname === "/api/outline" && method === "GET") {
        const relPath = url.searchParams.get("path")?.trim() ?? "";
        if (!relPath) {
          sendJson(res, 400, { error: "Missing path parameter" });
          return;
        }
        const absPath = await workspace.resolveWorkspaceFile(relPath);
        const uri = pathToFileURL(absPath).href;
        const serverCfg = lspManager.getServerConfigForPath(relPath);
        if (!serverCfg) {
          sendJson(res, 200, { relPath, headings: [], symbols: [] });
          return;
        }
        const status = await lspManager.ensureStarted(serverCfg.id);
        if (status.state !== "ready") {
          sendJson(res, 200, { relPath, headings: [], symbols: [] });
          return;
        }
        await syncDiskFingerprintForPath(absPath);
        if (serverCfg.id === "notist") {
          const notistCaps =
            (
              status.capabilities?.experimental as
                { notist?: Record<string, unknown> } | undefined
            )?.notist ?? {};
          if (notistCaps.evaluateDocument) {
            try {
              const [evaluated, sourceText] = await Promise.all([
                lspManager.request("notist", "notist/evaluateDocument", {
                  uri,
                }) as Promise<{ ir?: unknown } | null>,
                readFile(absPath, "utf8").catch(() => undefined),
              ]);
              if (evaluated?.ir) {
                const headings = extractHeadingsFromWireIr(
                  evaluated.ir,
                  sourceText,
                );
                sendJson(res, 200, { relPath, headings, symbols: [] });
                return;
              }
            } catch {
              // Fall through to documentSymbol
            }
          }
        }
        try {
          const symbols = await lspManager.request(
            serverCfg.id,
            "textDocument/documentSymbol",
            { textDocument: { uri } },
          );
          sendJson(res, 200, {
            relPath,
            headings: [],
            symbols: scrubHostPathsFromPayload(
              symbols ?? [],
              rootRealPath,
              "relPath",
            ),
          });
        } catch {
          sendJson(res, 200, { relPath, headings: [], symbols: [] });
        }
        return;
      }

      if (pathname === "/api/lsp/request" && method === "POST") {
        const body = await readJsonBody(req);
        const serverId =
          typeof body.serverId === "string" ? body.serverId.trim() : "";
        const lspMethod =
          typeof body.method === "string" ? body.method.trim() : "";
        if (!serverId || !lspMethod) {
          sendJson(res, 400, { error: "Missing serverId or method" });
          return;
        }
        if (readOnly && !READ_ONLY_LSP_METHODS.has(lspMethod)) {
          sendJson(res, 403, {
            error: `LSP method "${lspMethod}" is not permitted in read-only mode`,
          });
          return;
        }
        const status = await lspManager.ensureStarted(serverId);
        if (status.state !== "ready") {
          sendJson(res, 503, {
            error: status.message || `LSP server "${serverId}" is not ready`,
          });
          return;
        }
        const safeParams = rewriteClientToHostLspPayload(
          sanitizeIncomingAssetBaseUrls(body.params),
          rootRealPath,
          { blockSensitivePaths: true },
        );
        if (
          serverId === "notist" &&
          safeParams &&
          typeof safeParams === "object" &&
          !Array.isArray(safeParams)
        ) {
          const rec = safeParams as Record<string, unknown>;
          if (
            typeof rec.uri === "string" &&
            rec.uri.startsWith("file://") &&
            rec.text === undefined
          ) {
            try {
              await syncDiskFingerprintForPath(fileURLToPath(rec.uri));
            } catch {
              // ignore invalid URI
            }
          }
        }
        const result = await lspManager.request(
          serverId,
          lspMethod,
          safeParams,
        );
        const scrubbed = rewriteHostToClientLspPayload(result, rootRealPath);
        sendJson(res, 200, scrubbed ?? null);
        return;
      }

      if (pathname === "/api/orca" || pathname.startsWith("/api/orca/")) {
        if (!enableOrca || !orcaBridge || !orcaCardStore) {
          sendJson(res, 403, {
            error:
              "Orca integration is disabled on this server (start with --enable-orca)",
          });
          return;
        }

        if (pathname === "/api/orca/status" && method === "GET") {
          const status = await orcaBridge.getStatus();
          sendJson(res, 200, status);
          return;
        }

        if (pathname === "/api/orca/bot" && method === "GET") {
          const botName =
            url.searchParams.get("name") ??
            url.searchParams.get("bot") ??
            "Life";
          const resolved = await orcaBridge.resolveBot(botName);
          sendJson(res, 200, resolved);
          return;
        }

        if (pathname === "/api/orca/bot-chats" && method === "GET") {
          const botName =
            url.searchParams.get("bot") ??
            url.searchParams.get("name") ??
            "Life";
          const chats = await orcaBridge.listBotChats(botName);
          sendJson(res, 200, chats);
          return;
        }

        if (pathname === "/api/orca/all-bot-chats" && method === "GET") {
          const chats = await orcaBridge.listAllBotChats();
          sendJson(res, 200, chats);
          return;
        }

        if (pathname === "/api/orca/work" && method === "GET") {
          const botName =
            url.searchParams.get("bot") ??
            url.searchParams.get("name") ??
            "Life";
          const items = await orcaBridge.listBotWork(botName);
          sendJson(res, 200, items);
          return;
        }

        if (pathname === "/api/orca/pinned-chats" && method === "GET") {
          const vRoot = resolveVaultRootParam(
            url.searchParams.get("vaultRoot"),
          );
          const state = await orcaBridge.listPinnedChats(vRoot);
          sendJson(res, 200, sanitizeVaultPinsForHttp(state));
          return;
        }

        if (pathname === "/api/orca/pinned-chats" && method === "POST") {
          const body = await readJsonBody(req);
          const vRoot = resolveVaultRootParam(
            typeof body.vaultRoot === "string" ? body.vaultRoot : undefined,
          );
          const botName =
            typeof body.botName === "string" && body.botName.trim()
              ? body.botName.trim()
              : "Life";
          const sessionId =
            typeof body.sessionId === "string" ? body.sessionId.trim() : "";
          if (!sessionId) {
            sendJson(res, 400, { error: "sessionId is required" });
            return;
          }
          const title =
            typeof body.title === "string" && body.title.trim()
              ? body.title.trim()
              : undefined;
          const activate =
            typeof body.activate === "boolean" ? body.activate : undefined;
          const state = await orcaBridge.addPinnedChat(vRoot, {
            botName,
            sessionId,
            ...(title ? { title } : {}),
            ...(activate !== undefined ? { activate } : {}),
          });
          sendJson(res, 200, sanitizeVaultPinsForHttp(state));
          return;
        }

        if (pathname === "/api/orca/pinned-chats" && method === "DELETE") {
          const vRoot = resolveVaultRootParam(
            url.searchParams.get("vaultRoot"),
          );
          const botName =
            url.searchParams.get("bot") ??
            url.searchParams.get("botName") ??
            "Life";
          const sessionId = url.searchParams.get("sessionId")?.trim() ?? "";
          if (!sessionId) {
            sendJson(res, 400, { error: "sessionId is required" });
            return;
          }
          const state = await orcaBridge.removePinnedChat(
            vRoot,
            botName,
            sessionId,
          );
          sendJson(res, 200, sanitizeVaultPinsForHttp(state));
          return;
        }

        if (
          pathname === "/api/orca/pinned-chats/active" &&
          (method === "POST" || method === "PUT")
        ) {
          const body = await readJsonBody(req);
          const vRoot = resolveVaultRootParam(
            typeof body.vaultRoot === "string" ? body.vaultRoot : undefined,
          );
          let activeChat: { botName: string; sessionId: string } | null = null;
          if (
            body.activeChat &&
            typeof body.activeChat === "object" &&
            !Array.isArray(body.activeChat)
          ) {
            const ac = body.activeChat as Record<string, unknown>;
            if (
              typeof ac.botName === "string" &&
              ac.botName.trim() &&
              typeof ac.sessionId === "string" &&
              ac.sessionId.trim()
            ) {
              activeChat = {
                botName: ac.botName.trim(),
                sessionId: ac.sessionId.trim(),
              };
            }
          }
          const state = await orcaBridge.setActivePinnedChat(vRoot, activeChat);
          sendJson(res, 200, sanitizeVaultPinsForHttp(state));
          return;
        }

        if (pathname === "/api/orca/sessions" && method === "GET") {
          const botName = url.searchParams.get("bot") ?? "Life";
          const vRoot = resolveVaultRootParam(
            url.searchParams.get("vaultRoot"),
          );
          const list = await orcaBridge.listSessions(botName, vRoot);
          sendJson(res, 200, list.map(sanitizeSessionForHttp));
          return;
        }

        if (pathname === "/api/orca/sessions" && method === "POST") {
          const body = await readJsonBody(req);
          const botName =
            typeof body.botName === "string" && body.botName.trim()
              ? body.botName.trim()
              : "Life";
          const vRoot = resolveVaultRootParam(
            typeof body.vaultRoot === "string" ? body.vaultRoot : undefined,
          );
          const title =
            typeof body.title === "string" && body.title.trim()
              ? body.title.trim()
              : undefined;
          const created = await orcaBridge.createSession(botName, vRoot, title);
          sendJson(res, 200, sanitizeSessionForHttp(created));
          return;
        }

        if (pathname === "/api/orca/last-session" && method === "GET") {
          const botName = url.searchParams.get("bot") ?? "Life";
          const vRoot = resolveVaultRootParam(
            url.searchParams.get("vaultRoot"),
          );
          const sessionId = await orcaBridge.getLastSelectedSession(
            botName,
            vRoot,
          );
          sendJson(res, 200, { sessionId });
          return;
        }

        if (pathname === "/api/orca/last-session" && method === "POST") {
          const body = await readJsonBody(req);
          const botName =
            typeof body.botName === "string" && body.botName.trim()
              ? body.botName.trim()
              : "Life";
          const vRoot = resolveVaultRootParam(
            typeof body.vaultRoot === "string" ? body.vaultRoot : undefined,
          );
          const sessionId =
            typeof body.sessionId === "string" ? body.sessionId : null;
          await orcaBridge.setLastSelectedSession(botName, vRoot, sessionId);
          sendJson(res, 200, { ok: true });
          return;
        }

        if (pathname.startsWith("/api/orca/sessions/")) {
          const rest = pathname.slice("/api/orca/sessions/".length);
          const parts = rest.split("/");
          let sessionId: string;
          try {
            sessionId = decodeURIComponent(parts[0] ?? "").trim();
          } catch {
            sendJson(res, 400, { error: "Invalid session ID" });
            return;
          }
          if (!sessionId) {
            sendJson(res, 400, { error: "Missing session ID" });
            return;
          }

          if (parts.length === 1 && method === "DELETE") {
            await orcaBridge.deleteLocalSession(sessionId);
            sendJson(res, 200, { ok: true });
            return;
          }

          if (
            parts.length === 2 &&
            parts[1] === "messages" &&
            method === "GET"
          ) {
            const limitRaw = url.searchParams.get("limit");
            const limit = limitRaw ? Number.parseInt(limitRaw, 10) : undefined;
            const snapshot = await orcaBridge.readSession(
              sessionId,
              limit && Number.isFinite(limit) ? limit : undefined,
            );
            sendJson(
              res,
              200,
              sanitizeOrcaReadResultForHttp(snapshot, rootRealPath),
            );
            return;
          }

          if (
            parts.length === 2 &&
            parts[1] === "messages" &&
            method === "POST"
          ) {
            const body = await readJsonBody(req);
            const rawText = typeof body.text === "string" ? body.text : "";
            if (!rawText.trim()) {
              sendJson(res, 400, { error: "Message text is required" });
              return;
            }
            const outgoingText = rewriteVirtualVaultInOutgoingPrompt(
              rawText,
              rootRealPath,
            );
            const result = await orcaBridge.sendMessage(
              sessionId,
              outgoingText,
              {
                now: Boolean(body.now),
                ...(typeof body.botName === "string" && body.botName.trim()
                  ? { botName: body.botName.trim() }
                  : {}),
                ...(body.ensureOpen !== undefined
                  ? { ensureOpen: Boolean(body.ensureOpen) }
                  : {}),
              },
            );
            sendJson(res, 200, result);
            return;
          }

          if (
            parts.length === 2 &&
            parts[1] === "ensure-open" &&
            method === "POST"
          ) {
            const body = await readJsonBody(req);
            const botName =
              typeof body.botName === "string" && body.botName.trim()
                ? body.botName.trim()
                : "Life";
            await orcaBridge.ensureChatOpen(botName, sessionId);
            sendJson(res, 200, { ok: true });
            return;
          }
        }

        if (pathname === "/api/orca/attachments" && method === "POST") {
          const contentType = (req.headers["content-type"] ?? "").toLowerCase();
          let mime = "";
          let name: string | undefined;
          let bytes: Uint8Array;

          if (contentType.startsWith("application/json")) {
            const body = await readJsonBody(
              req,
              MAX_JSON_ATTACHMENT_BODY_BYTES,
            );
            mime = typeof body.mime === "string" ? body.mime : "";
            name = typeof body.name === "string" ? body.name : undefined;
            const b64 = typeof body.base64 === "string" ? body.base64 : "";
            if (!b64) {
              sendJson(res, 400, { error: "Missing image payload" });
              return;
            }
            const buf = Buffer.from(b64, "base64");
            if (buf.byteLength > MAX_ORCA_ATTACHMENT_BYTES) {
              sendJson(res, 413, {
                error: `Image attachment exceeds ${Math.round(MAX_ORCA_ATTACHMENT_BYTES / (1024 * 1024))}MB limit`,
              });
              return;
            }
            bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
          } else {
            mime = contentType.split(";")[0]?.trim() ?? "";
            const headerName = req.headers["x-filename"];
            const rawName =
              typeof headerName === "string"
                ? headerName
                : (url.searchParams.get("name") ?? undefined);
            if (rawName) {
              try {
                name = decodeURIComponent(rawName);
              } catch {
                name = rawName;
              }
            }
            const buf = await readRawBody(req, MAX_ORCA_ATTACHMENT_BYTES);
            bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
          }

          if (bytes.byteLength === 0) {
            sendJson(res, 400, { error: "Image attachment is empty" });
            return;
          }
          if (!resolveOrcaAttachmentExtension(mime, name)) {
            sendJson(res, 400, {
              error:
                "Unsupported image format (supported: PNG, JPEG, WebP, GIF)",
            });
            return;
          }
          const saved = await orcaBridge.saveAttachment({ mime, name, bytes });
          sendJson(res, 200, saved);
          return;
        }

        if (
          pathname.startsWith("/api/orca/attachments/") &&
          (method === "GET" || method === "HEAD")
        ) {
          const rawFile = pathname.slice("/api/orca/attachments/".length);
          const safePath = resolveSafeOrcaAttachmentPath(
            orcaBridge.getAttachmentsDir(),
            rawFile,
          );
          if (!safePath) {
            sendJson(res, 403, { error: "Forbidden attachment path" });
            return;
          }
          const rangeHeader =
            typeof req.headers.range === "string" ? req.headers.range : null;
          const webRes = await streamLocalFileResponse(
            safePath,
            method,
            rangeHeader,
          );
          await pipeWebResponse(webRes, res);
          return;
        }

        if (pathname === "/api/orca/cards" && method === "GET") {
          const rawVault = url.searchParams.get("vaultRoot");
          const sessionId = url.searchParams.get("sessionId") ?? undefined;
          const cards = await orcaCardStore.listCards({
            ...(rawVault ? { vaultRoot: resolveVaultRootParam(rawVault) } : {}),
            ...(sessionId ? { sessionId } : {}),
          });
          sendJson(res, 200, cards.map(sanitizeCardForHttp));
          return;
        }

        if (pathname.startsWith("/api/orca/cards/") && method === "GET") {
          const rawCardId = pathname.slice("/api/orca/cards/".length);
          let cardId: string;
          try {
            cardId = decodeURIComponent(rawCardId).trim();
          } catch {
            sendJson(res, 400, { error: "Invalid cardId" });
            return;
          }
          if (!isValidCardId(cardId)) {
            sendJson(res, 400, { error: "Invalid cardId" });
            return;
          }
          const card = await orcaCardStore.getCard(cardId);
          if (!card) {
            sendJson(res, 404, { error: "Card not found" });
            return;
          }
          sendJson(res, 200, sanitizeCardForHttp(card));
          return;
        }

        sendJson(res, 404, { error: "Orca API route not found" });
        return;
      }

      if (pathname.startsWith("/api/")) {
        sendJson(res, 404, { error: "API route not found" });
        return;
      }

      // 5. Static web assets + SPA fallback
      if (method === "GET" || method === "HEAD") {
        await serveStaticFile(req, res, pathname);
        return;
      }

      sendText(res, 405, "Method Not Allowed");
    } catch (err) {
      if (err instanceof FileConflictError) {
        sendJson(res, 409, {
          code: err.code,
          error: err.message,
          currentMtimeMs: err.currentMtimeMs,
          currentSha256: err.currentSha256,
          currentContent: err.currentContent,
        });
        return;
      }
      if (
        err instanceof ForbiddenPathError ||
        err instanceof ReadOnlyWorkspaceError ||
        err instanceof PayloadTooLargeError
      ) {
        sendJson(res, err.statusCode, { error: err.message });
        return;
      }
      if (err instanceof SyntaxError) {
        sendJson(res, 400, { error: "Invalid JSON body" });
        return;
      }
      if (err instanceof OrcaBridgeError) {
        const statusCode =
          err.kind === "offline"
            ? 503
            : err.kind === "chat_unavailable"
              ? 404
              : 502;
        sendJson(res, statusCode, { error: err.message, kind: err.kind });
        return;
      }
      const code =
        err && typeof err === "object" && "code" in err
          ? String((err as { code?: unknown }).code)
          : "";
      if (code === "ENOENT") {
        sendJson(res, 404, { error: "Not found" });
        return;
      }
      const msg = err instanceof Error ? err.message : String(err);
      if (code === "EEXIST" || msg.includes("already exists")) {
        sendJson(res, 409, { code: "exists", error: msg });
        return;
      }
      const statusCode =
        msg.includes("Invalid relative path") ||
        msg.includes("Unsafe relative path") ||
        msg.includes("escapes workspace root") ||
        msg.includes("Invalid search scope") ||
        msg.includes("Expected JSON object")
          ? 400
          : 500;
      sendJson(res, statusCode, { error: msg });
    }
  };

  const server = createServer((req, res) => {
    void handleRequest(req, res).catch((err) => {
      if (!res.headersSent) {
        sendJson(res, 500, {
          error: err instanceof Error ? err.message : "Internal Server Error",
        });
      } else {
        try {
          res.end();
        } catch {
          // ignore
        }
      }
    });
  });

  server.on("upgrade", (req, socket, head) => {
    void activeWsHub.handleUpgrade(req, socket, head);
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(port, host, () => {
      server.off("error", rejectListen);
      resolveListen();
    });
  });

  const address = server.address();
  const actualPort =
    address && typeof address === "object" ? address.port : port;
  const displayHost = host.includes(":") ? `[${host}]` : host;
  const baseUrl = `http://${displayHost}:${actualPort}`;

  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    terminalManager?.dispose();
    activeWsHub.dispose();
    orcaBridge?.dispose();
    sseHub.dispose();
    workspace.dispose();
    lspManager.dispose();
    await new Promise<void>((resolveClose) => {
      server.close(() => resolveClose());
    });
  };

  return {
    server,
    host,
    port: actualPort,
    baseUrl,
    auth,
    capabilities,
    workspace,
    lspManager,
    sseHub,
    wsHub: activeWsHub,
    ...(terminalManager ? { terminalManager } : {}),
    ...(orcaBridge ? { orcaBridge } : {}),
    ...(orcaCardStore ? { orcaCardStore } : {}),
    close,
  };
}
