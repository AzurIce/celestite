import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import {
  mkdir,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { BrowserWindow, ipcMain } from "electron";
import {
  IPC_CHANNELS,
  type McpNavigateRequest,
  type McpRendererContextResponse,
  type McpRendererReadBufferResponse,
  type OrcaNotistCardRecord,
} from "../shared/ipc";
import type {
  LspDiagnostic,
  LspServerConfig,
  LspServerStatus,
} from "../shared/lsp";
import { extractHeadingsFromWireIr } from "../shared/notistWireHeadings";
import { generateStableCardId, OrcaCardStore } from "./orcaCardStore";

export const MCP_PROTOCOL_VERSION = "2024-11-05";
const MAX_HTTP_BODY_BYTES = 2 * 1024 * 1024;
const RENDERER_BRIDGE_TIMEOUT_MS = 3_000;
const WORKSPACE_ASSET_BASE_URL = "celestite-file://workspace/";
export const DEFAULT_RENDER_CARD_REL_PATH = ".celestite-chat-card.md";
const NOTIST_ERROR_MARKUP_RE =
  /(?:class\s*=\s*["'][^"']*\bnotist-(?:widget-)?error\b|\bdata-notist-error\b|<notist-error\b)/i;

export interface McpRegistryInstance {
  pid: number;
  port: number;
  token: string;
  vaultRoot: string | null;
  focusedAt: number;
}

export interface McpRegistryFile {
  version: 1;
  instances: McpRegistryInstance[];
}

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export const CELESTITE_MCP_TOOLS: readonly McpToolDefinition[] = [
  {
    name: "celestite_get_context",
    description:
      "Return the active Celestite workspace context: vault root, active scope, active editor file/cursor/multi-selections (1-based), open tabs with dirty status, LSP server states, and diagnostic summary.",
    inputSchema: {
      type: "object",
      properties: {
        vault_root: {
          type: "string",
          description:
            "Optional target vault root path when multiple Celestite windows are running.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "celestite_read_buffer",
    description:
      "Read a file inside the open Celestite vault. Prefers the live in-memory editor buffer (including unsaved edits) and falls back to disk if not open. Lines are 1-based inclusive.",
    inputSchema: {
      type: "object",
      properties: {
        rel_path: {
          type: "string",
          description: "Vault-relative POSIX file path (e.g. 'notes/arch.md').",
        },
        start_line: {
          type: "integer",
          minimum: 1,
          description: "Optional 1-based inclusive start line.",
        },
        end_line: {
          type: "integer",
          minimum: 1,
          description: "Optional 1-based inclusive end line.",
        },
        include_diff_from_disk: {
          type: "boolean",
          description:
            "When true and the buffer has unsaved edits, include a line diff against the saved disk version.",
        },
        vault_root: {
          type: "string",
          description: "Optional target vault root path.",
        },
      },
      required: ["rel_path"],
      additionalProperties: false,
    },
  },
  {
    name: "celestite_lsp_query",
    description:
      "Query Celestite's warm LSP servers (notist, rust-analyzer, typescript, nil, pyright, clangd) for diagnostics, hover, definition, references, document_symbols, workspace_symbols, or code_actions. Supports notist-builtin:/// and notist-git:/// virtual URIs. Line and character are 1-based.",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: [
            "diagnostics",
            "hover",
            "definition",
            "references",
            "document_symbols",
            "workspace_symbols",
            "code_actions",
          ],
          description: "LSP query action to execute.",
        },
        rel_path: {
          type: "string",
          description:
            "Vault-relative file path or Notist virtual URI (required for file-scoped actions, optional filter for diagnostics).",
        },
        line: {
          type: "integer",
          minimum: 1,
          description:
            "1-based line number (required for hover, definition, references, code_actions).",
        },
        character: {
          type: "integer",
          minimum: 1,
          description: "1-based character column (defaults to 1).",
        },
        query: {
          type: "string",
          description: "Search string for workspace_symbols.",
        },
        server_id: {
          type: "string",
          description: "Optional explicit LSP server id (e.g. 'notist').",
        },
        vault_root: {
          type: "string",
          description: "Optional target vault root path.",
        },
      },
      required: ["action"],
      additionalProperties: false,
    },
  },
  {
    name: "celestite_notist_inspect",
    description:
      "Inspect a Notist document via notist lsp: editor_decor, eval_widgets, render_summary, virtual_doc, or compiler stages (ast, lowered, evaluated) with optional line_range, selector, and max_nodes pruning.",
    inputSchema: {
      type: "object",
      properties: {
        rel_path: {
          type: "string",
          description:
            "Vault-relative file path (or notist-builtin:/// / notist-git:/// URI for virtual_doc).",
        },
        mode: {
          type: "string",
          enum: [
            "editor_decor",
            "eval_widgets",
            "render_summary",
            "virtual_doc",
            "ast",
            "lowered",
            "evaluated",
          ],
          description: "Inspection mode.",
        },
        line_range: {
          type: "object",
          properties: {
            start_line: { type: "integer", minimum: 1 },
            end_line: { type: "integer", minimum: 1 },
          },
          additionalProperties: false,
          description: "Optional 1-based inclusive line range for pruning.",
        },
        selector: {
          type: "string",
          description:
            "Optional Notist query selector for ast/lowered/evaluated.",
        },
        max_nodes: {
          type: "integer",
          minimum: 1,
          description: "Optional maximum number of nodes to return.",
        },
        vault_root: {
          type: "string",
          description: "Optional target vault root path.",
        },
      },
      required: ["rel_path", "mode"],
      additionalProperties: false,
    },
  },
  {
    name: "celestite_navigate",
    description:
      "Navigate Celestite's active editor to a vault-relative file or Notist virtual URI at a 1-based line and column.",
    inputSchema: {
      type: "object",
      properties: {
        rel_path: {
          type: "string",
          description: "Vault-relative POSIX path to open.",
        },
        virtual_uri: {
          type: "string",
          description:
            "Read-only Notist virtual URI (notist-builtin:/// or notist-git:///).",
        },
        line: {
          type: "integer",
          minimum: 1,
          description: "1-based target line number.",
        },
        character: {
          type: "integer",
          minimum: 1,
          description: "1-based target column (defaults to 1).",
        },
        vault_root: {
          type: "string",
          description: "Optional target vault root path.",
        },
      },
      required: ["line"],
      additionalProperties: false,
    },
  },
  {
    name: "celestite_render_card",
    description:
      "Render an optional Vault-native Notist Markdown card in the Celestite sidebar (for Vault-specific .not components, Typst math, #expr interactive cards, or Vault-styled blocks). Keep regular chat replies in standard Markdown + LaTeX math; only call this tool when you want to display a Vault-native Notist card in Celestite. Compiles transiently via notist/renderDocument without writing to disk and returns structured diagnostics on error so you can fix the Notist source in the same turn.",
    inputSchema: {
      type: "object",
      properties: {
        source: {
          type: "string",
          description:
            "Vault-native Notist Markdown source to compile and display as a sidebar card.",
        },
        title: {
          type: "string",
          description: "Optional card header title shown in the sidebar.",
        },
        rel_path: {
          type: "string",
          description:
            "Optional vault-relative virtual document path used as the base directory for resolving relative links, assets, and local Notist.toml (defaults to '.celestite-chat-card.md' at the vault root).",
        },
        vault_root: {
          type: "string",
          description: "Optional target vault root path.",
        },
      },
      required: ["source"],
      additionalProperties: false,
    },
  },
];

export interface McpLspAdapter {
  listStatus: () => LspServerStatus[];
  getServerStatus: (serverId: string) => LspServerStatus | undefined;
  getServerConfigForPath: (relPath: string) => LspServerConfig | null;
  ensureStarted: (serverId: string) => Promise<LspServerStatus>;
  request: (
    serverId: string,
    method: string,
    params?: unknown,
  ) => Promise<unknown>;
  getDiagnostics: (options?: {
    serverId?: string;
    uri?: string;
  }) => Array<{ serverId: string; uri: string; diagnostics: LspDiagnostic[] }>;
  getDiagnosticsSummary: () => {
    errors: number;
    warnings: number;
    infos: number;
    hints: number;
    filesWithDiagnostics: number;
  };
}

export interface McpWorkspaceAdapter {
  getRootPath: () => string | null;
  resolveWorkspaceFile: (relPath: string) => Promise<string>;
  readFileContent: (relPath: string) => Promise<string>;
}

export interface McpRendererAdapter {
  getContext: () => Promise<McpRendererContextResponse>;
  readBuffer: (relPath: string) => Promise<McpRendererReadBufferResponse>;
  navigate: (req: McpNavigateRequest) => Promise<void>;
  notifyCardCreated?: (card: OrcaNotistCardRecord) => void;
}

export interface CelestiteMcpServerOptions {
  workspace: McpWorkspaceAdapter;
  lsp: McpLspAdapter;
  renderer: McpRendererAdapter;
  cardStore?: OrcaCardStore;
  cardsDir?: string;
  registryPath?: string;
  token?: string;
  pid?: number;
}

export function getDefaultMcpRegistryPath(): string {
  const override = process.env.CELESTITE_MCP_REGISTRY_PATH?.trim();
  if (override) return override;
  return join(homedir(), ".config", "celestite", "mcp-registry.json");
}

export function isNotistVirtualUri(uri: string): boolean {
  return uri.startsWith("notist-builtin://") || uri.startsWith("notist-git://");
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    // EPERM means process exists but owned by another user
    return code === "EPERM";
  }
}

export function normalizeVaultRelPath(raw: string): string {
  if (typeof raw !== "string") {
    throw new Error("Path must be a string");
  }
  const trimmed = raw.trim().replace(/\\/g, "/");
  if (!trimmed || trimmed.includes("\0")) {
    throw new Error("Invalid relative path");
  }
  if (
    isAbsolute(trimmed) ||
    /^[a-zA-Z]:\//.test(trimmed) ||
    trimmed.startsWith("/")
  ) {
    throw new Error(
      "Path escapes vault boundary: absolute paths are not allowed",
    );
  }
  const segments = trimmed.split("/");
  if (segments.some((seg) => !seg || seg === "." || seg === "..")) {
    throw new Error("Path escapes vault boundary: invalid path segment");
  }
  return segments.join("/");
}

export async function resolveVaultPathStrict(
  rootPath: string,
  relPath: string,
): Promise<{ cleanRelPath: string; absPath: string }> {
  const cleanRelPath = normalizeVaultRelPath(relPath);
  const rootReal = await realpath(rootPath);
  const candidate = resolve(rootReal, cleanRelPath);
  if (candidate !== rootReal && !candidate.startsWith(rootReal + sep)) {
    throw new Error("Path escapes vault boundary");
  }
  try {
    const targetReal = await realpath(candidate);
    if (targetReal !== rootReal && !targetReal.startsWith(rootReal + sep)) {
      throw new Error("Path escapes vault boundary via symlink");
    }
    return { cleanRelPath, absPath: targetReal };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      return { cleanRelPath, absPath: candidate };
    }
    throw err;
  }
}

export function computeSimpleLineDiff(
  diskText: string,
  memText: string,
  maxLines = 160,
): string {
  if (diskText === memText) return "";
  const a = diskText.split(/\r?\n/);
  const b = memText.split(/\r?\n/);

  let prefix = 0;
  const minLen = Math.min(a.length, b.length);
  while (prefix < minLen && a[prefix] === b[prefix]) {
    prefix += 1;
  }

  let aEnd = a.length;
  let bEnd = b.length;
  while (aEnd > prefix && bEnd > prefix && a[aEnd - 1] === b[bEnd - 1]) {
    aEnd -= 1;
    bEnd -= 1;
  }

  const lines: string[] = [
    `@@ -${prefix + 1},${aEnd - prefix} +${prefix + 1},${bEnd - prefix} @@`,
  ];
  for (let i = prefix; i < aEnd; i++) {
    lines.push(`-${a[i]}`);
    if (lines.length >= maxLines) {
      lines.push("... (diff truncated)");
      return lines.join("\n");
    }
  }
  for (let i = prefix; i < bEnd; i++) {
    lines.push(`+${b[i]}`);
    if (lines.length >= maxLines) {
      lines.push("... (diff truncated)");
      return lines.join("\n");
    }
  }
  return lines.join("\n");
}

function formatNumberedLines(
  text: string,
  startLine?: number,
  endLine?: number,
): {
  totalLines: number;
  startLine: number;
  endLine: number;
  numberedText: string;
} {
  const allLines = text.split(/\r?\n/);
  const totalLines = allLines.length;
  const s = Math.max(1, Math.min(startLine ?? 1, totalLines));
  const e = Math.max(s, Math.min(endLine ?? totalLines, totalLines));
  const slice = allLines.slice(s - 1, e);
  const numberedText = slice
    .map((line, idx) => `${s + idx}: ${line}`)
    .join("\n");
  return { totalLines, startLine: s, endLine: e, numberedText };
}

function constantTimeTokenMatch(expected: string, actual: string): boolean {
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(actual, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function isMethodNotFoundError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return msg.includes("-32601") || /method not found/i.test(msg);
}

export class CelestiteMcpServer {
  private readonly workspace: McpWorkspaceAdapter;
  private readonly lsp: McpLspAdapter;
  private readonly renderer: McpRendererAdapter;
  private readonly cardStore: OrcaCardStore;
  private readonly registryPath: string;
  private readonly token: string;
  private readonly pid: number;
  private server: Server | null = null;
  private port: number | null = null;
  private focusedAt: number = Date.now();
  private registryQueue: Promise<void> = Promise.resolve();

  constructor(options: CelestiteMcpServerOptions) {
    this.workspace = options.workspace;
    this.lsp = options.lsp;
    this.renderer = options.renderer;
    this.cardStore =
      options.cardStore ??
      new OrcaCardStore(
        options.cardsDir ??
          join(homedir(), ".config", "celestite", "orca-cards"),
      );
    this.registryPath = options.registryPath ?? getDefaultMcpRegistryPath();
    this.token = options.token ?? randomBytes(32).toString("hex");
    this.pid = options.pid ?? process.pid;
  }

  getCardStore(): OrcaCardStore {
    return this.cardStore;
  }

  getPort(): number | null {
    return this.port;
  }

  getToken(): string {
    return this.token;
  }

  getRegistryPath(): string {
    return this.registryPath;
  }

  async start(): Promise<{ port: number; token: string }> {
    if (this.server && this.port !== null) {
      return { port: this.port, token: this.token };
    }

    const server = createServer((req, res) => {
      void this.handleHttpRequest(req, res);
    });

    await new Promise<void>((resolvePromise, rejectPromise) => {
      server.once("error", rejectPromise);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", rejectPromise);
        resolvePromise();
      });
    });

    const address = server.address();
    if (!address || typeof address === "string") {
      server.close();
      throw new Error("Failed to bind Celestite MCP HTTP server");
    }

    this.server = server;
    this.port = address.port;
    this.focusedAt = Date.now();
    await this.updateRegistry();
    return { port: this.port, token: this.token };
  }

  async markFocused(): Promise<void> {
    this.focusedAt = Date.now();
    await this.updateRegistry();
  }

  async syncVaultRoot(): Promise<void> {
    await this.updateRegistry();
  }

  async stop(): Promise<void> {
    const srv = this.server;
    this.server = null;
    this.port = null;
    if (srv) {
      await new Promise<void>((resolvePromise) => {
        srv.close(() => resolvePromise());
      });
    }
    await this.removeFromRegistry();
  }

  private enqueueRegistryWrite(
    mutator: (instances: McpRegistryInstance[]) => McpRegistryInstance[],
  ): Promise<void> {
    const task = this.registryQueue
      .catch(() => undefined)
      .then(async () => {
        let existing: McpRegistryInstance[] = [];
        try {
          const raw = await readFile(this.registryPath, "utf8");
          const parsed = JSON.parse(raw) as Partial<McpRegistryFile>;
          if (Array.isArray(parsed.instances)) {
            existing = parsed.instances.filter(
              (item): item is McpRegistryInstance =>
                Boolean(
                  item &&
                  typeof item === "object" &&
                  typeof item.pid === "number" &&
                  typeof item.port === "number" &&
                  typeof item.token === "string",
                ),
            );
          }
        } catch {
          // Ignore missing or corrupt registry file
        }

        const alive = existing.filter(
          (item) => item.pid === this.pid || isPidAlive(item.pid),
        );
        const next = mutator(alive);
        const dir = dirname(this.registryPath);
        await mkdir(dir, { recursive: true, mode: 0o700 });
        const tmp = join(dir, `.mcp-registry.${randomUUID()}.tmp`);
        const payload = `${JSON.stringify({ version: 1, instances: next }, null, 2)}\n`;
        try {
          await writeFile(tmp, payload, { encoding: "utf8", mode: 0o600 });
          await rename(tmp, this.registryPath);
        } catch (err) {
          await rm(tmp, { force: true }).catch(() => undefined);
          throw err;
        }
      });

    this.registryQueue = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  }

  private async updateRegistry(): Promise<void> {
    if (this.port === null) return;
    const entry: McpRegistryInstance = {
      pid: this.pid,
      port: this.port,
      token: this.token,
      vaultRoot: this.workspace.getRootPath(),
      focusedAt: this.focusedAt,
    };
    await this.enqueueRegistryWrite((instances) => [
      ...instances.filter((item) => item.pid !== this.pid),
      entry,
    ]);
  }

  private async removeFromRegistry(): Promise<void> {
    await this.enqueueRegistryWrite((instances) =>
      instances.filter((item) => item.pid !== this.pid),
    );
  }

  private verifyBearerToken(req: IncomingMessage): boolean {
    const auth = req.headers.authorization;
    if (typeof auth !== "string") return false;
    const prefix = "Bearer ";
    if (!auth.startsWith(prefix)) return false;
    const provided = auth.slice(prefix.length).trim();
    if (!provided) return false;
    return constantTimeTokenMatch(this.token, provided);
  }

  private sendJson(
    res: ServerResponse,
    statusCode: number,
    payload: unknown,
  ): void {
    const body = JSON.stringify(payload);
    res.writeHead(statusCode, {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Length": Buffer.byteLength(body, "utf8"),
      "Cache-Control": "no-store",
    });
    res.end(body);
  }

  private async handleHttpRequest(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    if (!this.verifyBearerToken(req)) {
      this.sendJson(res, 401, {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32001, message: "Unauthorized" },
      });
      return;
    }

    if (req.method !== "POST") {
      this.sendJson(res, 405, {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: "Method Not Allowed" },
      });
      return;
    }

    let rawBody = "";
    try {
      const chunks: Buffer[] = [];
      let totalBytes = 0;
      for await (const chunk of req) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        totalBytes += buf.length;
        if (totalBytes > MAX_HTTP_BODY_BYTES) {
          this.sendJson(res, 413, {
            jsonrpc: "2.0",
            id: null,
            error: { code: -32600, message: "Payload too large" },
          });
          return;
        }
        chunks.push(buf);
      }
      rawBody = Buffer.concat(chunks).toString("utf8");
    } catch {
      this.sendJson(res, 400, {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Failed to read request body" },
      });
      return;
    }

    let rpc: Record<string, unknown>;
    try {
      const parsed = JSON.parse(rawBody) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("Invalid JSON-RPC object");
      }
      rpc = parsed as Record<string, unknown>;
    } catch {
      this.sendJson(res, 400, {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error" },
      });
      return;
    }

    const id =
      typeof rpc.id === "string" ||
      typeof rpc.id === "number" ||
      rpc.id === null
        ? rpc.id
        : undefined;
    const method = typeof rpc.method === "string" ? rpc.method : "";
    const params =
      rpc.params && typeof rpc.params === "object" && !Array.isArray(rpc.params)
        ? (rpc.params as Record<string, unknown>)
        : {};

    if (method === "notifications/initialized") {
      res.writeHead(202);
      res.end();
      return;
    }

    if (method === "initialize") {
      this.sendJson(res, 200, {
        jsonrpc: "2.0",
        id: id ?? null,
        result: {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: "celestite", version: "0.1.0" },
        },
      });
      return;
    }

    if (method === "ping") {
      this.sendJson(res, 200, {
        jsonrpc: "2.0",
        id: id ?? null,
        result: {},
      });
      return;
    }

    if (method === "tools/list") {
      this.sendJson(res, 200, {
        jsonrpc: "2.0",
        id: id ?? null,
        result: { tools: CELESTITE_MCP_TOOLS },
      });
      return;
    }

    if (method === "tools/call") {
      const name = typeof params.name === "string" ? params.name : "";
      const args =
        params.arguments &&
        typeof params.arguments === "object" &&
        !Array.isArray(params.arguments)
          ? (params.arguments as Record<string, unknown>)
          : {};

      try {
        const result = await this.callTool(name, args);
        this.sendJson(res, 200, {
          jsonrpc: "2.0",
          id: id ?? null,
          result: {
            content: [
              {
                type: "text",
                text: JSON.stringify(result, null, 2),
              },
            ],
            isError: false,
          },
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this.sendJson(res, 200, {
          jsonrpc: "2.0",
          id: id ?? null,
          result: {
            content: [
              {
                type: "text",
                text: JSON.stringify({ error: message }, null, 2),
              },
            ],
            isError: true,
          },
        });
      }
      return;
    }

    this.sendJson(res, 200, {
      jsonrpc: "2.0",
      id: id ?? null,
      error: { code: -32601, message: `Method not found: ${method}` },
    });
  }

  private requireRootPath(): string {
    const root = this.workspace.getRootPath();
    if (!root) {
      throw new Error("No vault is currently open in Celestite");
    }
    return root;
  }

  private async resolveVaultUri(relPath: string): Promise<{
    cleanRelPath: string;
    absPath: string;
    uri: string;
  }> {
    const root = this.requireRootPath();
    const { cleanRelPath, absPath } = await resolveVaultPathStrict(
      root,
      relPath,
    );
    return {
      cleanRelPath,
      absPath,
      uri: pathToFileURL(absPath).href,
    };
  }

  async callTool(
    name: string,
    args: Record<string, unknown>,
  ): Promise<unknown> {
    switch (name) {
      case "celestite_get_context":
        return this.handleGetContext();
      case "celestite_read_buffer":
        return this.handleReadBuffer(args);
      case "celestite_lsp_query":
        return this.handleLspQuery(args);
      case "celestite_notist_inspect":
        return this.handleNotistInspect(args);
      case "celestite_navigate":
        return this.handleNavigate(args);
      case "celestite_render_card":
        return this.handleRenderCard(args);
      default:
        throw new Error(`Unknown tool: ${name}`);
    }
  }

  private async handleGetContext(): Promise<unknown> {
    const rendererCtx = await this.renderer.getContext();
    const statuses = this.lsp.listStatus().map((s) => ({
      serverId: s.serverId,
      name: s.name,
      state: s.state,
      ...(s.message ? { message: s.message } : {}),
    }));
    const diagnosticsSummary = this.lsp.getDiagnosticsSummary();

    return {
      running: true,
      vaultRoot: this.workspace.getRootPath() ?? rendererCtx.vaultRoot,
      activeScope: rendererCtx.activeScope,
      activePaneId: rendererCtx.activePaneId,
      activeEditor: rendererCtx.activeEditor,
      openTabs: rendererCtx.openTabs,
      lspServers: statuses,
      diagnosticsSummary,
    };
  }

  private async handleReadBuffer(
    args: Record<string, unknown>,
  ): Promise<unknown> {
    const rawRelPath = args.rel_path;
    if (typeof rawRelPath !== "string" || !rawRelPath.trim()) {
      throw new Error("rel_path is required");
    }
    const { cleanRelPath } = await this.resolveVaultUri(rawRelPath);
    const startLine =
      typeof args.start_line === "number" && Number.isFinite(args.start_line)
        ? Math.floor(args.start_line)
        : undefined;
    const endLine =
      typeof args.end_line === "number" && Number.isFinite(args.end_line)
        ? Math.floor(args.end_line)
        : undefined;
    const includeDiff = Boolean(args.include_diff_from_disk);

    const mem = await this.renderer.readBuffer(cleanRelPath);
    if (mem.found && typeof mem.content === "string") {
      const formatted = formatNumberedLines(mem.content, startLine, endLine);
      let diffFromDisk: string | undefined;
      if (includeDiff && mem.dirty) {
        let diskText = mem.savedContent;
        if (diskText === undefined) {
          try {
            diskText = await this.workspace.readFileContent(cleanRelPath);
          } catch {
            diskText = "";
          }
        }
        diffFromDisk = computeSimpleLineDiff(diskText, mem.content);
      }
      return {
        relPath: cleanRelPath,
        source: "memory",
        dirty: Boolean(mem.dirty),
        readOnly: Boolean(mem.readOnly),
        ...formatted,
        ...(diffFromDisk !== undefined ? { diffFromDisk } : {}),
      };
    }

    const diskContent = await this.workspace.readFileContent(cleanRelPath);
    const formatted = formatNumberedLines(diskContent, startLine, endLine);
    return {
      relPath: cleanRelPath,
      source: "disk",
      dirty: false,
      readOnly: false,
      ...formatted,
      ...(includeDiff ? { diffFromDisk: "" } : {}),
    };
  }

  private async handleLspQuery(
    args: Record<string, unknown>,
  ): Promise<unknown> {
    const action = typeof args.action === "string" ? args.action : "";
    const rawRelPath =
      typeof args.rel_path === "string" ? args.rel_path.trim() : undefined;
    const explicitServerId =
      typeof args.server_id === "string" && args.server_id.trim()
        ? args.server_id.trim()
        : undefined;

    if (action === "diagnostics") {
      let uriFilter: string | undefined;
      if (rawRelPath) {
        if (isNotistVirtualUri(rawRelPath)) {
          uriFilter = rawRelPath;
        } else {
          uriFilter = (await this.resolveVaultUri(rawRelPath)).uri;
        }
      }
      const items = this.lsp.getDiagnostics({
        ...(explicitServerId ? { serverId: explicitServerId } : {}),
        ...(uriFilter ? { uri: uriFilter } : {}),
      });
      return {
        action,
        summary: this.lsp.getDiagnosticsSummary(),
        files: items,
      };
    }

    if (action === "workspace_symbols") {
      const query = typeof args.query === "string" ? args.query : "";
      let serverId = explicitServerId;
      if (!serverId) {
        const statuses = this.lsp.listStatus();
        const notistReady = statuses.find(
          (s) => s.serverId === "notist" && s.state === "ready",
        );
        const anyReady = statuses.find(
          (s) =>
            s.state === "ready" &&
            Boolean(s.capabilities?.workspaceSymbolProvider),
        );
        serverId = notistReady?.serverId ?? anyReady?.serverId ?? "notist";
      }
      const status = await this.lsp.ensureStarted(serverId);
      if (status.state !== "ready") {
        return {
          action,
          serverId,
          available: false,
          message:
            status.message || `LSP server '${serverId}' is ${status.state}`,
          symbols: [],
        };
      }
      const symbols = await this.lsp.request(serverId, "workspace/symbol", {
        query,
      });
      return { action, serverId, query, symbols: symbols ?? [] };
    }

    if (!rawRelPath) {
      throw new Error(`rel_path is required for LSP action '${action}'`);
    }

    const isVirtual = isNotistVirtualUri(rawRelPath);
    let uri: string;
    let cleanRelPath = rawRelPath;
    if (isVirtual) {
      uri = rawRelPath;
    } else {
      const resolved = await this.resolveVaultUri(rawRelPath);
      uri = resolved.uri;
      cleanRelPath = resolved.cleanRelPath;
    }

    const serverId =
      explicitServerId ??
      (isVirtual
        ? "notist"
        : this.lsp.getServerConfigForPath(cleanRelPath)?.id);
    if (!serverId) {
      return {
        action,
        relPath: cleanRelPath,
        available: false,
        message: `No enabled LSP server configured for '${cleanRelPath}'`,
      };
    }

    const status = await this.lsp.ensureStarted(serverId);
    if (status.state !== "ready") {
      return {
        action,
        serverId,
        relPath: cleanRelPath,
        available: false,
        message:
          status.message || `LSP server '${serverId}' is ${status.state}`,
      };
    }

    if (action === "document_symbols") {
      const result = await this.lsp.request(
        serverId,
        "textDocument/documentSymbol",
        { textDocument: { uri } },
      );
      return { action, serverId, relPath: cleanRelPath, result: result ?? [] };
    }

    const lineOneBased =
      typeof args.line === "number" && Number.isFinite(args.line)
        ? Math.max(1, Math.floor(args.line))
        : null;
    if (lineOneBased === null) {
      throw new Error(`line (1-based) is required for LSP action '${action}'`);
    }
    const charOneBased =
      typeof args.character === "number" && Number.isFinite(args.character)
        ? Math.max(1, Math.floor(args.character))
        : 1;
    const position = { line: lineOneBased - 1, character: charOneBased - 1 };

    switch (action) {
      case "hover": {
        const result = await this.lsp.request(serverId, "textDocument/hover", {
          textDocument: { uri },
          position,
        });
        return {
          action,
          serverId,
          relPath: cleanRelPath,
          result: result ?? null,
        };
      }
      case "definition": {
        const result = await this.lsp.request(
          serverId,
          "textDocument/definition",
          {
            textDocument: { uri },
            position,
          },
        );
        return {
          action,
          serverId,
          relPath: cleanRelPath,
          result: result ?? null,
        };
      }
      case "references": {
        const result = await this.lsp.request(
          serverId,
          "textDocument/references",
          {
            textDocument: { uri },
            position,
            context: { includeDeclaration: true },
          },
        );
        return {
          action,
          serverId,
          relPath: cleanRelPath,
          result: result ?? [],
        };
      }
      case "code_actions": {
        const fileDiags = this.lsp
          .getDiagnostics({ serverId, uri })
          .flatMap((entry) => entry.diagnostics)
          .filter(
            (d) =>
              d.range.start.line <= position.line &&
              d.range.end.line >= position.line,
          );
        const result = await this.lsp.request(
          serverId,
          "textDocument/codeAction",
          {
            textDocument: { uri },
            range: { start: position, end: position },
            context: { diagnostics: fileDiags },
          },
        );
        return {
          action,
          serverId,
          relPath: cleanRelPath,
          result: result ?? [],
        };
      }
      default:
        throw new Error(`Unsupported LSP action: ${action}`);
    }
  }

  private async handleNotistInspect(
    args: Record<string, unknown>,
  ): Promise<unknown> {
    const rawRelPath =
      typeof args.rel_path === "string" ? args.rel_path.trim() : "";
    const mode = typeof args.mode === "string" ? args.mode.trim() : "";
    if (!rawRelPath) throw new Error("rel_path is required");
    if (!mode) throw new Error("mode is required");

    const status = await this.lsp.ensureStarted("notist");
    if (status.state !== "ready") {
      return {
        supported: false,
        mode,
        relPath: rawRelPath,
        message: status.message || `notist lsp is ${status.state}`,
      };
    }

    const notistCaps =
      (
        status.capabilities?.experimental as
          { notist?: Record<string, unknown> } | undefined
      )?.notist ?? {};

    if (mode === "virtual_doc") {
      if (!isNotistVirtualUri(rawRelPath)) {
        throw new Error(
          "mode 'virtual_doc' requires a notist-builtin:/// or notist-git:/// URI",
        );
      }
      if (!notistCaps.readVirtualDocument) {
        return {
          supported: false,
          mode,
          uri: rawRelPath,
          message:
            "notist lsp does not advertise experimental.notist.readVirtualDocument capability.",
        };
      }
      const res = await this.lsp.request(
        "notist",
        "notist/readVirtualDocument",
        {
          uri: rawRelPath,
        },
      );
      return { supported: true, mode, result: res };
    }

    const isVirtual = isNotistVirtualUri(rawRelPath);
    let uri: string;
    let cleanRelPath = rawRelPath;
    let transientText: string | undefined;

    if (isVirtual) {
      uri = rawRelPath;
    } else {
      const resolved = await this.resolveVaultUri(rawRelPath);
      uri = resolved.uri;
      cleanRelPath = resolved.cleanRelPath;
      const mem = await this.renderer.readBuffer(cleanRelPath);
      if (mem.found && typeof mem.content === "string") {
        transientText = mem.content;
      }
    }

    const rawLineRange =
      args.line_range &&
      typeof args.line_range === "object" &&
      !Array.isArray(args.line_range)
        ? (args.line_range as { start_line?: unknown; end_line?: unknown })
        : undefined;
    const startLine =
      typeof rawLineRange?.start_line === "number" &&
      Number.isFinite(rawLineRange.start_line)
        ? Math.max(1, Math.floor(rawLineRange.start_line))
        : undefined;
    const endLine =
      typeof rawLineRange?.end_line === "number" &&
      Number.isFinite(rawLineRange.end_line)
        ? Math.max(1, Math.floor(rawLineRange.end_line))
        : undefined;
    const lineRange =
      startLine !== undefined || endLine !== undefined
        ? {
            ...(startLine !== undefined ? { startLine } : {}),
            ...(endLine !== undefined ? { endLine } : {}),
          }
        : undefined;

    const selector =
      typeof args.selector === "string" && args.selector.trim()
        ? args.selector.trim()
        : undefined;
    const maxNodes =
      typeof args.max_nodes === "number" && Number.isFinite(args.max_nodes)
        ? Math.max(1, Math.floor(args.max_nodes))
        : undefined;

    if (mode === "editor_decor") {
      if (!notistCaps.editorDecor) {
        return {
          supported: false,
          mode,
          relPath: cleanRelPath,
          message:
            "notist lsp does not advertise experimental.notist.editorDecor capability.",
        };
      }
      const res = (await this.lsp.request("notist", "notist/editorDecor", {
        uri,
        ...(transientText !== undefined ? { text: transientText } : {}),
      })) as { decors?: unknown[]; widget_slots?: unknown[] } | null;
      const decors = Array.isArray(res?.decors) ? res.decors : [];
      const slots = Array.isArray(res?.widget_slots) ? res.widget_slots : [];
      return {
        supported: true,
        mode,
        relPath: cleanRelPath,
        decorCount: decors.length,
        widgetSlotCount: slots.length,
        decors: maxNodes ? decors.slice(0, maxNodes) : decors,
        widget_slots: maxNodes ? slots.slice(0, maxNodes) : slots,
      };
    }

    if (mode === "eval_widgets") {
      if (!notistCaps.evalWidgets) {
        return {
          supported: false,
          mode,
          relPath: cleanRelPath,
          message:
            "notist lsp does not advertise experimental.notist.evalWidgets capability.",
        };
      }
      const res = await this.lsp.request("notist", "notist/evalWidgets", {
        uri,
        render: {
          assetBaseUrl: WORKSPACE_ASSET_BASE_URL,
          mathMode: "raw",
        },
      });
      return { supported: true, mode, relPath: cleanRelPath, result: res };
    }

    if (mode === "render_summary") {
      if (notistCaps.evaluateDocument) {
        const res = (await this.lsp.request(
          "notist",
          "notist/evaluateDocument",
          {
            uri,
            ...(transientText !== undefined ? { text: transientText } : {}),
          },
        )) as Record<string, unknown> | null;
        const manifest =
          res?.manifest && typeof res.manifest === "object"
            ? (res.manifest as Record<string, unknown>)
            : {};
        const headings = res?.ir
          ? extractHeadingsFromWireIr(res.ir, transientText)
          : [];
        return {
          supported: true,
          mode,
          relPath: cleanRelPath,
          title: res?.title ?? null,
          headings,
          components: Array.isArray(manifest.components)
            ? manifest.components
            : [],
          error: res?.error ?? null,
          missingImports: res?.missingImports ?? [],
          missingData: res?.missingData ?? [],
          missingAssets: Array.isArray(manifest.missingAssets)
            ? manifest.missingAssets
            : [],
          irVersion: res?.irVersion ?? 1,
          hasIr: Boolean(res?.ir),
        };
      }
      if (!notistCaps.renderDocument) {
        return {
          supported: false,
          mode,
          relPath: cleanRelPath,
          message:
            "notist lsp does not advertise experimental.notist.evaluateDocument or renderDocument capability.",
        };
      }
      const res = (await this.lsp.request("notist", "notist/renderDocument", {
        uri,
        ...(transientText !== undefined ? { text: transientText } : {}),
        render: {
          assetBaseUrl: WORKSPACE_ASSET_BASE_URL,
          mathMode: "raw",
        },
      })) as Record<string, unknown> | null;
      const html = typeof res?.html === "string" ? res.html : null;
      return {
        supported: true,
        mode,
        relPath: cleanRelPath,
        title: res?.title ?? null,
        headings: res?.headings ?? [],
        components: res?.components ?? [],
        error: res?.error ?? null,
        missingImports: res?.missingImports ?? [],
        missingData: res?.missingData ?? [],
        missingAssets: res?.missingAssets ?? [],
        htmlLength: html ? html.length : 0,
      };
    }

    if (mode === "ast" || mode === "lowered" || mode === "evaluated") {
      if (!notistCaps.inspectDocument) {
        return {
          supported: false,
          mode,
          relPath: cleanRelPath,
          message:
            "The running notist lsp does not advertise experimental.notist.inspectDocument capability yet. Upgrade notist CLI or use editor_decor / eval_widgets / render_summary / virtual_doc.",
        };
      }
      try {
        const res = await this.lsp.request("notist", "notist/inspectDocument", {
          uri,
          ...(transientText !== undefined ? { text: transientText } : {}),
          stages: [mode],
          ...(lineRange ? { lineRange } : {}),
          ...(selector ? { selector } : {}),
          ...(maxNodes !== undefined ? { maxNodes } : {}),
        });
        return { supported: true, mode, relPath: cleanRelPath, result: res };
      } catch (err) {
        if (isMethodNotFoundError(err)) {
          return {
            supported: false,
            mode,
            relPath: cleanRelPath,
            message:
              "notist lsp returned MethodNotFound for notist/inspectDocument. Upgrade notist CLI or use editor_decor / eval_widgets / render_summary / virtual_doc.",
          };
        }
        throw err;
      }
    }

    throw new Error(`Unsupported Notist inspect mode: ${mode}`);
  }

  private async handleNavigate(
    args: Record<string, unknown>,
  ): Promise<unknown> {
    const rawRelPath =
      typeof args.rel_path === "string" && args.rel_path.trim()
        ? args.rel_path.trim()
        : undefined;
    const rawVirtualUri =
      typeof args.virtual_uri === "string" && args.virtual_uri.trim()
        ? args.virtual_uri.trim()
        : undefined;
    const line =
      typeof args.line === "number" && Number.isFinite(args.line)
        ? Math.max(1, Math.floor(args.line))
        : null;
    const character =
      typeof args.character === "number" && Number.isFinite(args.character)
        ? Math.max(1, Math.floor(args.character))
        : 1;

    if (line === null) {
      throw new Error("line (1-based) is required");
    }

    if (rawVirtualUri) {
      if (!isNotistVirtualUri(rawVirtualUri)) {
        throw new Error(
          "virtual_uri must be a notist-builtin:/// or notist-git:/// URI",
        );
      }
      await this.renderer.navigate({
        virtualUri: rawVirtualUri,
        line,
        character,
      });
      return { ok: true, virtualUri: rawVirtualUri, line, character };
    }

    if (!rawRelPath) {
      throw new Error("Either rel_path or virtual_uri is required");
    }

    if (isNotistVirtualUri(rawRelPath)) {
      await this.renderer.navigate({
        virtualUri: rawRelPath,
        line,
        character,
      });
      return { ok: true, virtualUri: rawRelPath, line, character };
    }

    const { cleanRelPath } = await this.resolveVaultUri(rawRelPath);
    await this.renderer.navigate({
      relPath: cleanRelPath,
      line,
      character,
    });
    return { ok: true, relPath: cleanRelPath, line, character };
  }

  private async handleRenderCard(
    args: Record<string, unknown>,
  ): Promise<unknown> {
    const rawSource = args.source;
    if (typeof rawSource !== "string" || !rawSource.trim()) {
      throw new Error("source must be a non-empty string");
    }
    const source = rawSource;
    const title =
      typeof args.title === "string" && args.title.trim()
        ? args.title.trim()
        : undefined;
    const rawRelPath =
      typeof args.rel_path === "string" && args.rel_path.trim()
        ? args.rel_path.trim()
        : DEFAULT_RENDER_CARD_REL_PATH;

    const rootPath = this.requireRootPath();
    const { cleanRelPath, uri } = await this.resolveVaultUri(rawRelPath);

    const status = await this.lsp.ensureStarted("notist");
    if (status.state !== "ready") {
      return {
        ok: false,
        diagnostics: [],
        error: status.message || `notist lsp is ${status.state}`,
      };
    }

    const notistCaps =
      (
        status.capabilities?.experimental as
          { notist?: Record<string, unknown> } | undefined
      )?.notist ?? {};
    const useEvaluate = Boolean(notistCaps.evaluateDocument);
    if (!useEvaluate && !notistCaps.renderDocument) {
      return {
        ok: false,
        diagnostics: [],
        error:
          "notist lsp does not advertise experimental.notist.evaluateDocument or renderDocument capability.",
      };
    }

    let rawRes: unknown;
    try {
      rawRes = useEvaluate
        ? await this.lsp.request("notist", "notist/evaluateDocument", {
            uri,
            text: source,
          })
        : await this.lsp.request("notist", "notist/renderDocument", {
            uri,
            text: source,
            render: {
              assetBaseUrl: WORKSPACE_ASSET_BASE_URL,
              mathMode: "raw",
            },
          });
    } catch (err) {
      return {
        ok: false,
        diagnostics: [],
        error: err instanceof Error ? err.message : String(err),
      };
    }

    const res =
      rawRes && typeof rawRes === "object"
        ? (rawRes as Record<string, unknown>)
        : null;
    if (!res) {
      return {
        ok: false,
        diagnostics: [],
        error: useEvaluate
          ? "notist/evaluateDocument returned an empty response"
          : "notist/renderDocument returned an empty response",
      };
    }

    const manifest =
      res.manifest && typeof res.manifest === "object"
        ? (res.manifest as Record<string, unknown>)
        : null;

    interface CardDiagnostic {
      severity: number;
      message: string;
      range?: unknown;
    }

    const diagnostics: CardDiagnostic[] = [];
    if (Array.isArray(res.diagnostics)) {
      for (const item of res.diagnostics) {
        if (!item || typeof item !== "object") continue;
        const rec = item as Record<string, unknown>;
        const severity = typeof rec.severity === "number" ? rec.severity : 1;
        const message =
          typeof rec.message === "string" && rec.message.trim()
            ? rec.message.trim()
            : "Notist diagnostic";
        diagnostics.push({
          severity,
          message,
          ...(rec.range ? { range: rec.range } : {}),
        });
      }
    }

    const missingImports = Array.isArray(res.missingImports)
      ? res.missingImports.filter(
          (x): x is string => typeof x === "string" && x.trim().length > 0,
        )
      : [];
    const missingData = Array.isArray(res.missingData)
      ? res.missingData.filter(
          (x): x is string => typeof x === "string" && x.trim().length > 0,
        )
      : [];
    const rawMissingAssets = manifest?.missingAssets ?? res.missingAssets;
    const missingAssets = Array.isArray(rawMissingAssets)
      ? rawMissingAssets.filter(
          (x): x is string => typeof x === "string" && x.trim().length > 0,
        )
      : [];

    for (const imp of missingImports) {
      diagnostics.push({
        severity: 1,
        message: `Missing Notist import: ${imp}`,
      });
    }
    for (const dat of missingData) {
      diagnostics.push({
        severity: 1,
        message: `Missing Notist data: ${dat}`,
      });
    }

    const renderError =
      typeof res.error === "string" && res.error.trim()
        ? res.error.trim()
        : null;
    if (renderError && !diagnostics.some((d) => d.message === renderError)) {
      diagnostics.push({ severity: 1, message: renderError });
    }

    const errorDiags = diagnostics.filter((d) => d.severity === 1);
    if (useEvaluate) {
      if (errorDiags.length > 0 || !res.ir) {
        const errorMsg =
          renderError ??
          errorDiags[0]?.message ??
          "notist/evaluateDocument produced empty IR";
        return {
          ok: false,
          diagnostics,
          error: errorMsg,
        };
      }
    } else {
      const html = typeof res.html === "string" ? res.html : "";
      const hasErrorMarkup = html ? NOTIST_ERROR_MARKUP_RE.test(html) : false;

      if (errorDiags.length > 0 || !html.trim() || hasErrorMarkup) {
        const errorMsg =
          renderError ??
          errorDiags[0]?.message ??
          (hasErrorMarkup
            ? "Notist rendered error placeholder markup"
            : "notist/renderDocument produced empty HTML");
        return {
          ok: false,
          diagnostics,
          error: errorMsg,
        };
      }
    }

    const rawComponents = manifest?.components ?? res.components;
    const requiredComponents: string[] = [];
    if (Array.isArray(rawComponents)) {
      for (const comp of rawComponents) {
        if (comp && typeof comp === "object") {
          const tag = (comp as { tag?: unknown }).tag;
          if (typeof tag === "string" && tag.trim()) {
            requiredComponents.push(tag.trim());
          }
        }
      }
    }

    let sessionId: string | undefined;
    let turnIndex: number | undefined;
    try {
      const ctx = await this.renderer.getContext();
      if (
        typeof ctx.activeOrcaSessionId === "string" &&
        ctx.activeOrcaSessionId.trim()
      ) {
        sessionId = ctx.activeOrcaSessionId.trim();
      }
      if (
        typeof ctx.activeOrcaTurnIndex === "number" &&
        Number.isInteger(ctx.activeOrcaTurnIndex) &&
        ctx.activeOrcaTurnIndex >= 0
      ) {
        turnIndex = ctx.activeOrcaTurnIndex;
      }
    } catch {
      // Renderer context is optional for card persistence
    }

    const cardRecord: OrcaNotistCardRecord = {
      cardId: generateStableCardId(),
      ...(title ? { title } : {}),
      source,
      relPath: cleanRelPath,
      vaultRoot: rootPath,
      createdAt: Date.now(),
      ...(sessionId ? { sessionId } : {}),
      ...(turnIndex !== undefined ? { turnIndex } : {}),
      ...(requiredComponents.length > 0 ? { requiredComponents } : {}),
    };

    const saved = await this.cardStore.saveCard(cardRecord);
    this.renderer.notifyCardCreated?.(saved);

    const warningMessages = [
      ...diagnostics.filter((d) => d.severity === 2).map((d) => d.message),
      ...missingAssets.map((a) => `Missing asset: ${a}`),
    ];
    const warning =
      warningMessages.length > 0 ? warningMessages.join("; ") : undefined;

    return {
      ok: true,
      cardId: saved.cardId,
      ...(saved.title ? { title: saved.title } : {}),
      requiredComponents,
      ...(warning ? { warning } : {}),
    };
  }
}

export function createElectronMcpRendererAdapter(): McpRendererAdapter {
  const pendingContext = new Map<
    string,
    {
      resolve: (value: McpRendererContextResponse) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  const pendingBuffer = new Map<
    string,
    {
      resolve: (value: McpRendererReadBufferResponse) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();

  ipcMain.on(
    IPC_CHANNELS.MCP_CONTEXT_RESPONSE,
    (_event, requestId: string, data: McpRendererContextResponse) => {
      const pending = pendingContext.get(requestId);
      if (!pending) return;
      clearTimeout(pending.timer);
      pendingContext.delete(requestId);
      pending.resolve(data);
    },
  );

  ipcMain.on(
    IPC_CHANNELS.MCP_READ_BUFFER_RESPONSE,
    (_event, requestId: string, data: McpRendererReadBufferResponse) => {
      const pending = pendingBuffer.get(requestId);
      if (!pending) return;
      clearTimeout(pending.timer);
      pendingBuffer.delete(requestId);
      pending.resolve(data);
    },
  );

  const pickTargetWindow = (): BrowserWindow | null => {
    const focused = BrowserWindow.getFocusedWindow();
    if (focused && !focused.isDestroyed()) return focused;
    const all = BrowserWindow.getAllWindows().filter((w) => !w.isDestroyed());
    return all[0] ?? null;
  };

  return {
    getContext: () => {
      const win = pickTargetWindow();
      if (!win) {
        return Promise.resolve({
          vaultRoot: null,
          activeScope: "",
          activePaneId: null,
          activeEditor: null,
          openTabs: [],
        });
      }
      const requestId = randomUUID();
      return new Promise<McpRendererContextResponse>((resolvePromise) => {
        const timer = setTimeout(() => {
          pendingContext.delete(requestId);
          resolvePromise({
            vaultRoot: null,
            activeScope: "",
            activePaneId: null,
            activeEditor: null,
            openTabs: [],
          });
        }, RENDERER_BRIDGE_TIMEOUT_MS);
        pendingContext.set(requestId, { resolve: resolvePromise, timer });
        win.webContents.send(IPC_CHANNELS.MCP_CONTEXT_REQUEST, requestId);
      });
    },

    readBuffer: (relPath: string) => {
      const win = pickTargetWindow();
      if (!win) {
        return Promise.resolve({ found: false, relPath });
      }
      const requestId = randomUUID();
      return new Promise<McpRendererReadBufferResponse>((resolvePromise) => {
        const timer = setTimeout(() => {
          pendingBuffer.delete(requestId);
          resolvePromise({ found: false, relPath });
        }, RENDERER_BRIDGE_TIMEOUT_MS);
        pendingBuffer.set(requestId, { resolve: resolvePromise, timer });
        win.webContents.send(IPC_CHANNELS.MCP_READ_BUFFER_REQUEST, {
          requestId,
          relPath,
        });
      });
    },

    navigate: async (req: McpNavigateRequest) => {
      const win = pickTargetWindow();
      if (!win) {
        throw new Error("No active Celestite window available for navigation");
      }
      win.webContents.send(IPC_CHANNELS.MCP_NAVIGATE, req);
    },

    notifyCardCreated: (card: OrcaNotistCardRecord) => {
      for (const win of BrowserWindow.getAllWindows()) {
        if (!win.isDestroyed()) {
          win.webContents.send(IPC_CHANNELS.ORCA_CARD_CREATED, card);
        }
      }
    },
  };
}
