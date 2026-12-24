#!/usr/bin/env bun
import { readFileSync } from "node:fs";
import http from "node:http";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const PROTOCOL_VERSION = "2024-11-05";
const SERVER_INFO = { name: "celestite-mcp-bridge", version: "0.1.0" };
const REQUEST_TIMEOUT_MS = 20_000;

export const BRIDGE_TOOLS = [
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

export function getRegistryPath() {
  const override = process.env.CELESTITE_MCP_REGISTRY_PATH?.trim();
  if (override) return override;
  return join(homedir(), ".config", "celestite", "mcp-registry.json");
}

export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err && err.code === "EPERM";
  }
}

function normalizeRoot(p) {
  if (typeof p !== "string") return "";
  return p.trim().replace(/\\/g, "/").replace(/\/+$/, "");
}

export function readRegistryInstances(registryPath = getRegistryPath()) {
  try {
    const raw = readFileSync(registryPath, "utf8");
    const parsed = JSON.parse(raw);
    if (
      !parsed ||
      typeof parsed !== "object" ||
      !Array.isArray(parsed.instances)
    ) {
      return [];
    }
    return parsed.instances.filter(
      (item) =>
        item &&
        typeof item === "object" &&
        typeof item.pid === "number" &&
        typeof item.port === "number" &&
        typeof item.token === "string",
    );
  } catch {
    return [];
  }
}

export function selectRegistryInstance(
  instances,
  preferredVaultRoot,
  checkAlive = isPidAlive,
) {
  const alive = instances.filter((inst) => checkAlive(inst.pid));
  if (alive.length === 0) return null;

  const targetRoot = normalizeRoot(preferredVaultRoot);
  if (targetRoot) {
    const matching = alive
      .filter((inst) => normalizeRoot(inst.vaultRoot) === targetRoot)
      .sort((a, b) => (b.focusedAt || 0) - (a.focusedAt || 0));
    if (matching.length > 0) return matching[0];
  }

  return [...alive].sort((a, b) => (b.focusedAt || 0) - (a.focusedAt || 0))[0];
}

function notRunningToolResult() {
  return {
    content: [
      {
        type: "text",
        text: JSON.stringify({
          running: false,
          message: "Celestite is not running; fall back to filesystem tools.",
        }),
      },
    ],
    isError: false,
  };
}

function forwardHttpCall(instance, rpcRequest) {
  return new Promise((resolvePromise, rejectPromise) => {
    const body = Buffer.from(JSON.stringify(rpcRequest), "utf8");
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port: instance.port,
        path: "/mcp",
        method: "POST",
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Content-Length": body.length,
          Authorization: `Bearer ${instance.token}`,
        },
        timeout: REQUEST_TIMEOUT_MS,
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          if ((res.statusCode || 500) >= 400) {
            rejectPromise(
              new Error(`HTTP ${res.statusCode}: ${text.slice(0, 200)}`),
            );
            return;
          }
          try {
            resolvePromise(JSON.parse(text));
          } catch (err) {
            rejectPromise(err);
          }
        });
      },
    );
    req.on("timeout", () => {
      req.destroy(new Error("Request timed out"));
    });
    req.on("error", rejectPromise);
    req.write(body);
    req.end();
  });
}

export async function handleRpcMessage(msg, options = {}) {
  const id = msg.id;
  const method = typeof msg.method === "string" ? msg.method : "";
  const isNotification = id === undefined;

  if (method === "notifications/initialized" || method === "initialized") {
    return null;
  }

  if (method === "initialize") {
    return {
      jsonrpc: "2.0",
      id: id ?? null,
      result: {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
      },
    };
  }

  if (method === "ping") {
    return { jsonrpc: "2.0", id: id ?? null, result: {} };
  }

  if (method === "tools/list") {
    return {
      jsonrpc: "2.0",
      id: id ?? null,
      result: { tools: BRIDGE_TOOLS },
    };
  }

  if (method === "tools/call") {
    const params =
      msg.params && typeof msg.params === "object" ? msg.params : {};
    const toolArgs =
      params.arguments && typeof params.arguments === "object"
        ? params.arguments
        : {};
    const registryPath = options.registryPath ?? getRegistryPath();
    const instances = readRegistryInstances(registryPath);
    const chosen = selectRegistryInstance(
      instances,
      typeof toolArgs.vault_root === "string" ? toolArgs.vault_root : undefined,
      options.checkAlive ?? isPidAlive,
    );

    if (!chosen) {
      return {
        jsonrpc: "2.0",
        id: id ?? null,
        result: notRunningToolResult(),
      };
    }

    const forwardFn = options.forwardHttpCall ?? forwardHttpCall;
    try {
      const forwarded = await forwardFn(chosen, {
        jsonrpc: "2.0",
        id: id ?? 1,
        method: "tools/call",
        params,
      });
      if (forwarded && typeof forwarded === "object" && "result" in forwarded) {
        return {
          jsonrpc: "2.0",
          id: id ?? null,
          result: forwarded.result,
        };
      }
      if (forwarded && typeof forwarded === "object" && "error" in forwarded) {
        return {
          jsonrpc: "2.0",
          id: id ?? null,
          error: forwarded.error,
        };
      }
      return {
        jsonrpc: "2.0",
        id: id ?? null,
        result: notRunningToolResult(),
      };
    } catch {
      return {
        jsonrpc: "2.0",
        id: id ?? null,
        result: notRunningToolResult(),
      };
    }
  }

  if (isNotification) return null;

  return {
    jsonrpc: "2.0",
    id: id ?? null,
    error: { code: -32601, message: `Method not found: ${method}` },
  };
}

function startStdioLoop() {
  let buffer = Buffer.alloc(0);
  let detectedFraming = "ndjson"; // "ndjson" | "content-length"

  const writeResponse = (payload) => {
    if (!payload) return;
    const json = JSON.stringify(payload);
    if (detectedFraming === "content-length") {
      const body = Buffer.from(json, "utf8");
      process.stdout.write(`Content-Length: ${body.length}\r\n\r\n`);
      process.stdout.write(body);
    } else {
      process.stdout.write(`${json}\n`);
    }
  };

  const dispatchMessage = (rawJson) => {
    let parsed;
    try {
      parsed = JSON.parse(rawJson);
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== "object") return;
    void handleRpcMessage(parsed).then(writeResponse);
  };

  process.stdin.on("data", (rawChunk) => {
    const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
    buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);

    while (buffer.length > 0) {
      const preview = buffer
        .subarray(0, Math.min(buffer.length, 32))
        .toString("ascii");
      if (/^content-length:/i.test(preview.trimStart())) {
        detectedFraming = "content-length";
        const sepIdx = buffer.indexOf("\r\n\r\n");
        if (sepIdx === -1) break;
        const header = buffer.subarray(0, sepIdx).toString("ascii");
        const match = /content-length:\s*(\d+)/i.exec(header);
        if (!match) {
          buffer = buffer.subarray(sepIdx + 4);
          continue;
        }
        const len = Number.parseInt(match[1], 10);
        const bodyEnd = sepIdx + 4 + len;
        if (buffer.length < bodyEnd) break;
        const bodyText = buffer.subarray(sepIdx + 4, bodyEnd).toString("utf8");
        buffer = buffer.subarray(bodyEnd);
        dispatchMessage(bodyText);
        continue;
      }

      const nlIdx = buffer.indexOf("\n");
      if (nlIdx === -1) break;
      const line = buffer.subarray(0, nlIdx).toString("utf8").trim();
      buffer = buffer.subarray(nlIdx + 1);
      if (line) {
        detectedFraming = "ndjson";
        dispatchMessage(line);
      }
    }
  });
}

const isMainModule =
  typeof process.argv[1] === "string" &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isMainModule) {
  startStdioLoop();
}
