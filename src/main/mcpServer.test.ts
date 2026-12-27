import { afterEach, describe, expect, mock, test } from "bun:test";
import {
  access,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LspDiagnostic, LspServerStatus } from "../shared/lsp";
import type {
  McpNavigateRequest,
  McpRendererContextResponse,
  McpRendererReadBufferResponse,
  OrcaNotistCardRecord,
} from "../shared/orca";

mock.module("electron", () => ({
  app: { getPath: () => tmpdir() },
  BrowserWindow: { getAllWindows: () => [], getFocusedWindow: () => null },
  ipcMain: { handle: () => {}, on: () => {} },
}));

const { LspManager } = await import("./lsp");
const { OrcaCardStore } = await import("./orcaCardStore");
const {
  CelestiteMcpServer,
  computeSimpleLineDiff,
  normalizeVaultRelPath,
  resolveVaultPathStrict,
} = await import("./mcpServer");

const tempDirs: string[] = [];
const runningServers: InstanceType<typeof CelestiteMcpServer>[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "celestite-mcp-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (runningServers.length > 0) {
    const srv = runningServers.pop()!;
    await srv.stop();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

async function postMcp(
  port: number,
  token: string | null,
  body: unknown,
): Promise<{ status: number; json: Record<string, unknown> }> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (token !== null) {
    headers.Authorization = `Bearer ${token}`;
  }
  const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  const json = (await res.json()) as Record<string, unknown>;
  return { status: res.status, json };
}

function parseToolPayload(rpcResponse: Record<string, unknown>): {
  isError: boolean;
  data: Record<string, unknown>;
} {
  const result = rpcResponse.result as {
    content: Array<{ type: string; text: string }>;
    isError?: boolean;
  };
  return {
    isError: Boolean(result.isError),
    data: JSON.parse(result.content[0]!.text) as Record<string, unknown>,
  };
}

describe("Vault path guards & LspManager diagnostics mirror", () => {
  test("rejects traversal, absolute paths, and escaping symlinks", async () => {
    const vault = await makeTempDir();
    const outside = await makeTempDir();
    await writeFile(join(outside, "secret.txt"), "top-secret", "utf8");
    await symlink(join(outside, "secret.txt"), join(vault, "escape.txt"));

    expect(() => normalizeVaultRelPath("../secret.txt")).toThrow();
    expect(() => normalizeVaultRelPath("/etc/passwd")).toThrow();
    expect(() => normalizeVaultRelPath("notes/../../etc/passwd")).toThrow();
    await expect(resolveVaultPathStrict(vault, "escape.txt")).rejects.toThrow(
      /symlink/i,
    );
  });

  test("computeSimpleLineDiff produces compact line diff", () => {
    const diff = computeSimpleLineDiff("a\nb\nc", "a\nB\nc");
    expect(diff).toContain("-b");
    expect(diff).toContain("+B");
    expect(computeSimpleLineDiff("same", "same")).toBe("");
  });

  test("LspManager mirrors diagnostics per server/uri and clears on dispose", () => {
    const manager = new LspManager();
    const diag: LspDiagnostic = {
      range: {
        start: { line: 2, character: 0 },
        end: { line: 2, character: 5 },
      },
      severity: 1,
      message: "undefined symbol",
      source: "notist",
    };
    manager.recordDiagnostics("notist", "file:///vault/a.md", [diag]);
    expect(manager.getDiagnostics({ serverId: "notist" })).toHaveLength(1);
    expect(manager.getDiagnosticsSummary()).toEqual({
      errors: 1,
      warnings: 0,
      infos: 0,
      hints: 0,
      filesWithDiagnostics: 1,
    });

    manager.recordDiagnostics("notist", "file:///vault/a.md", []);
    expect(manager.getDiagnostics()).toHaveLength(0);

    manager.recordDiagnostics("notist", "file:///vault/a.md", [diag]);
    manager.dispose();
    expect(manager.getDiagnostics()).toHaveLength(0);
  });
});

describe("CelestiteMcpServer HTTP protocol & 5 core tools", () => {
  test("enforces Bearer token auth, manages registry, and serves all 5 tools cleanly", async () => {
    const vault = await makeTempDir();
    const registryDir = await makeTempDir();
    const registryPath = join(registryDir, "mcp-registry.json");

    await writeFile(join(vault, "note.md"), "line 1\nline 2\nline 3\n", "utf8");
    await writeFile(join(vault, "diskOnly.txt"), "alpha\nbeta\ngamma", "utf8");

    const lspRequests: Array<{
      serverId: string;
      method: string;
      params: unknown;
    }> = [];
    const navigated: McpNavigateRequest[] = [];
    let inspectCapEnabled = true;

    const fakeNotistStatus = (): LspServerStatus => ({
      serverId: "notist",
      name: "Notist",
      state: "ready",
      command: "notist",
      capabilities: {
        hoverProvider: true,
        workspaceSymbolProvider: true,
        experimental: {
          notist: {
            editorDecor: true,
            evalWidgets: true,
            evalWidgetsIr: true,
            evaluateDocument: true,
            readVirtualDocument: true,
            inspectDocument: inspectCapEnabled,
          },
        },
      },
    });

    const diagList: LspDiagnostic[] = [
      {
        range: {
          start: { line: 1, character: 0 },
          end: { line: 1, character: 4 },
        },
        severity: 1,
        message: "Test error",
        source: "notist",
      },
    ];

    const server = new CelestiteMcpServer({
      registryPath,
      workspace: {
        getRootPath: () => vault,
        resolveWorkspaceFile: async (rel) =>
          (await resolveVaultPathStrict(vault, rel)).absPath,
        readFileContent: async (rel) =>
          readFile((await resolveVaultPathStrict(vault, rel)).absPath, "utf8"),
      },
      lsp: {
        listStatus: () => [fakeNotistStatus()],
        getServerStatus: (id) =>
          id === "notist" ? fakeNotistStatus() : undefined,
        getServerConfigForPath: (rel) =>
          rel.endsWith(".md") || rel.endsWith(".not")
            ? {
                id: "notist",
                name: "Notist",
                command: "notist",
                args: ["lsp"],
                extensions: ["md", "not"],
                languageId: "notist",
                enabled: true,
              }
            : null,
        ensureStarted: async (id) =>
          id === "notist"
            ? fakeNotistStatus()
            : {
                serverId: id,
                name: id,
                state: "unavailable",
                command: id,
                message: "unavailable",
              },
        request: async (serverId, method, params) => {
          lspRequests.push({ serverId, method, params });
          if (method === "textDocument/hover") {
            return { contents: { kind: "markdown", value: "**hover doc**" } };
          }
          if (method === "notist/evaluateDocument") {
            return {
              irVersion: 1,
              title: "My Note",
              ir: {
                span: { start: 0, end: 7 },
                kind: "document",
                body: {
                  span: { start: 0, end: 7 },
                  kind: "heading",
                  level: 1,
                  title: {
                    span: { start: 2, end: 7 },
                    kind: "text",
                    value: "Intro",
                  },
                },
              },
              manifest: { components: [] },
              error: null,
              missingImports: [],
              missingData: [],
            };
          }
          if (method === "notist/inspectDocument") {
            return { ast: { kind: "Document", children: [] } };
          }
          if (method === "notist/readVirtualDocument") {
            return {
              uri: (params as { uri: string }).uri,
              text: "fn std() {}",
              readOnly: true,
            };
          }
          return null;
        },
        getDiagnostics: () => [
          {
            serverId: "notist",
            uri: `file://${vault}/note.md`,
            diagnostics: diagList,
          },
        ],
        getDiagnosticsSummary: () => ({
          errors: 1,
          warnings: 0,
          infos: 0,
          hints: 0,
          filesWithDiagnostics: 1,
        }),
      },
      renderer: {
        getContext: async (): Promise<McpRendererContextResponse> => ({
          vaultRoot: vault,
          activeScope: "notes",
          activePaneId: "pane-1",
          activeEditor: {
            docId: "doc-1",
            relPath: "note.md",
            language: "notist_markdown",
            dirty: true,
            readOnly: false,
            cursor: { line: 2, column: 3 },
            selections: [
              {
                startLine: 2,
                startColumn: 1,
                endLine: 2,
                endColumn: 7,
                text: "edited",
                isEmpty: false,
              },
            ],
            totalLines: 3,
            updatedAt: 1000,
          },
          openTabs: [
            {
              tabId: "tab-1",
              paneId: "pane-1",
              active: true,
              relPath: "note.md",
              dirty: true,
              readOnly: false,
              editorId: "notist",
            },
          ],
        }),
        readBuffer: async (relPath): Promise<McpRendererReadBufferResponse> => {
          if (relPath === "note.md") {
            return {
              found: true,
              relPath,
              content: "line 1\nedited line 2\nline 3\n",
              savedContent: "line 1\nline 2\nline 3\n",
              dirty: true,
              readOnly: false,
            };
          }
          return { found: false, relPath };
        },
        navigate: async (req) => {
          navigated.push(req);
        },
      },
    });
    runningServers.push(server);

    const { port, token } = await server.start();
    expect(port).toBeGreaterThan(0);

    // Registry contains this running instance
    const reg = JSON.parse(await readFile(registryPath, "utf8")) as {
      instances: Array<{
        pid: number;
        port: number;
        token: string;
        vaultRoot: string;
      }>;
    };
    expect(reg.instances).toHaveLength(1);
    expect(reg.instances[0]?.port).toBe(port);
    expect(reg.instances[0]?.vaultRoot).toBe(vault);

    // Auth rejection (missing & wrong token)
    const noAuth = await postMcp(port, null, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
    });
    expect(noAuth.status).toBe(401);
    const badAuth = await postMcp(port, "wrong-token", {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
    });
    expect(badAuth.status).toBe(401);

    // tools/list with valid token
    const listRes = await postMcp(port, token, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/list",
    });
    expect(listRes.status).toBe(200);
    const tools = (listRes.json.result as { tools: Array<{ name: string }> })
      .tools;
    expect(tools.map((t) => t.name)).toEqual([
      "celestite_get_context",
      "celestite_read_buffer",
      "celestite_lsp_query",
      "celestite_notist_inspect",
      "celestite_navigate",
      "celestite_render_card",
    ]);

    // 1. celestite_get_context
    const ctxRes = parseToolPayload(
      (
        await postMcp(port, token, {
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "celestite_get_context", arguments: {} },
        })
      ).json,
    );
    expect(ctxRes.isError).toBe(false);
    expect(ctxRes.data.vaultRoot).toBe(vault);
    expect((ctxRes.data.diagnosticsSummary as { errors: number }).errors).toBe(
      1,
    );

    // 2. celestite_read_buffer (memory dirty + diff, disk fallback, and traversal rejection)
    const memBuf = parseToolPayload(
      (
        await postMcp(port, token, {
          jsonrpc: "2.0",
          id: 4,
          method: "tools/call",
          params: {
            name: "celestite_read_buffer",
            arguments: {
              rel_path: "note.md",
              start_line: 2,
              end_line: 2,
              include_diff_from_disk: true,
            },
          },
        })
      ).json,
    );
    expect(memBuf.isError).toBe(false);
    expect(memBuf.data.source).toBe("memory");
    expect(memBuf.data.dirty).toBe(true);
    expect(memBuf.data.numberedText).toBe("2: edited line 2");
    expect(String(memBuf.data.diffFromDisk)).toContain("+edited line 2");

    const diskBuf = parseToolPayload(
      (
        await postMcp(port, token, {
          jsonrpc: "2.0",
          id: 5,
          method: "tools/call",
          params: {
            name: "celestite_read_buffer",
            arguments: { rel_path: "diskOnly.txt", start_line: 2, end_line: 3 },
          },
        })
      ).json,
    );
    expect(diskBuf.data.source).toBe("disk");
    expect(diskBuf.data.numberedText).toBe("2: beta\n3: gamma");

    const escaped = parseToolPayload(
      (
        await postMcp(port, token, {
          jsonrpc: "2.0",
          id: 6,
          method: "tools/call",
          params: {
            name: "celestite_read_buffer",
            arguments: { rel_path: "../etc/passwd" },
          },
        })
      ).json,
    );
    expect(escaped.isError).toBe(true);
    expect(String(escaped.data.error)).toMatch(/vault boundary/i);

    // 3. celestite_lsp_query (diagnostics mirror + hover with 1-based -> 0-based + virtual URI)
    const hoverRes = parseToolPayload(
      (
        await postMcp(port, token, {
          jsonrpc: "2.0",
          id: 7,
          method: "tools/call",
          params: {
            name: "celestite_lsp_query",
            arguments: {
              action: "hover",
              rel_path: "notist-builtin:///std/lib.not",
              line: 3,
              character: 5,
            },
          },
        })
      ).json,
    );
    expect(hoverRes.isError).toBe(false);
    const hoverReq = lspRequests.find((r) => r.method === "textDocument/hover");
    expect(hoverReq?.params).toEqual({
      textDocument: { uri: "notist-builtin:///std/lib.not" },
      position: { line: 2, character: 4 },
    });

    // 4. celestite_notist_inspect (ast with capability + graceful degradation without capability)
    const astRes = parseToolPayload(
      (
        await postMcp(port, token, {
          jsonrpc: "2.0",
          id: 8,
          method: "tools/call",
          params: {
            name: "celestite_notist_inspect",
            arguments: {
              rel_path: "note.md",
              mode: "ast",
              line_range: { start_line: 1, end_line: 3 },
              selector: "#intro",
              max_nodes: 25,
            },
          },
        })
      ).json,
    );
    expect(astRes.isError).toBe(false);
    expect(astRes.data.supported).toBe(true);
    const inspectCall = lspRequests.find(
      (r) => r.method === "notist/inspectDocument",
    );
    expect(inspectCall?.params).toMatchObject({
      stages: ["ast"],
      lineRange: { startLine: 1, endLine: 3 },
      selector: "#intro",
      maxNodes: 25,
      text: "line 1\nedited line 2\nline 3\n",
    });

    // Degradation when inspectDocument capability is absent
    inspectCapEnabled = false;
    const degradedRes = parseToolPayload(
      (
        await postMcp(port, token, {
          jsonrpc: "2.0",
          id: 9,
          method: "tools/call",
          params: {
            name: "celestite_notist_inspect",
            arguments: { rel_path: "note.md", mode: "lowered" },
          },
        })
      ).json,
    );
    expect(degradedRes.isError).toBe(false);
    expect(degradedRes.data.supported).toBe(false);
    expect(String(degradedRes.data.message)).toMatch(/inspectDocument/i);

    // 5. celestite_navigate
    const navRes = parseToolPayload(
      (
        await postMcp(port, token, {
          jsonrpc: "2.0",
          id: 10,
          method: "tools/call",
          params: {
            name: "celestite_navigate",
            arguments: { rel_path: "note.md", line: 2, character: 4 },
          },
        })
      ).json,
    );
    expect(navRes.isError).toBe(false);
    expect(navigated).toEqual([{ relPath: "note.md", line: 2, character: 4 }]);

    // Stop removes entry from registry
    await server.stop();
    const afterStop = JSON.parse(await readFile(registryPath, "utf8")) as {
      instances: unknown[];
    };
    expect(afterStop.instances).toHaveLength(0);
  });

  test("celestite_render_card compiles transiently, persists cards, returns diagnostics on error, and rejects escaping rel_path", async () => {
    const vault = await makeTempDir();
    const outside = await makeTempDir();
    const cardsDir = await makeTempDir();
    const registryDir = await makeTempDir();
    const registryPath = join(registryDir, "mcp-registry.json");

    await writeFile(join(outside, "escape.md"), "outside", "utf8");
    await symlink(join(outside, "escape.md"), join(vault, "link-escape.md"));

    const notifiedCards: OrcaNotistCardRecord[] = [];
    const renderRequests: Array<{ uri: string; text: string }> = [];
    let nextRenderResponse: Record<string, unknown> = {
      irVersion: 1,
      ir: {
        span: { start: 0, end: 5 },
        kind: "document",
        body: {
          span: { start: 0, end: 5 },
          kind: "paragraph",
          content: {
            span: { start: 0, end: 5 },
            kind: "custom",
            module: "git+https://example.com#typst/lib.not",
            name: "math",
            props: [
              [
                "text",
                { kind: "data", value: { type: "string", value: "psi" } },
              ],
            ],
          },
        },
      },
      title: null,
      manifest: {
        components: [
          {
            tag: "notist-typst-93fe1f7d-math",
            modulePath: "git+https://example.com#typst/lib.not",
            name: "math",
          },
        ],
      },
      error: null,
      diagnostics: [],
      missingImports: [],
      missingData: [],
    };

    const notistStatus: LspServerStatus = {
      serverId: "notist",
      name: "Notist",
      state: "ready",
      command: "notist",
      capabilities: {
        experimental: {
          notist: {
            evaluateDocument: true,
          },
        },
      },
    };

    const server = new CelestiteMcpServer({
      registryPath,
      cardsDir,
      workspace: {
        getRootPath: () => vault,
        resolveWorkspaceFile: async (rel) =>
          (await resolveVaultPathStrict(vault, rel)).absPath,
        readFileContent: async (rel) =>
          readFile((await resolveVaultPathStrict(vault, rel)).absPath, "utf8"),
      },
      lsp: {
        listStatus: () => [notistStatus],
        getServerStatus: (id) => (id === "notist" ? notistStatus : undefined),
        getServerConfigForPath: () => null,
        ensureStarted: async () => notistStatus,
        request: async (_serverId, method, params) => {
          if (method === "notist/evaluateDocument") {
            const p = params as { uri: string; text: string };
            renderRequests.push({ uri: p.uri, text: p.text });
            return nextRenderResponse;
          }
          return null;
        },
        getDiagnostics: () => [],
        getDiagnosticsSummary: () => ({
          errors: 0,
          warnings: 0,
          infos: 0,
          hints: 0,
          filesWithDiagnostics: 0,
        }),
      },
      renderer: {
        getContext: async () => ({
          vaultRoot: vault,
          activeScope: "",
          activePaneId: "pane-1",
          activeEditor: null,
          openTabs: [],
          activeOrcaSessionId: "sess-card-1",
          activeOrcaTurnIndex: 2,
        }),
        readBuffer: async (relPath) => ({ found: false, relPath }),
        navigate: async () => {},
        notifyCardCreated: (card) => {
          notifiedCards.push(card);
        },
      },
    });
    runningServers.push(server);
    const { port, token } = await server.start();

    // 1. Successful compilation persists card to userData/orca-cards (NEVER inside Vault)
    const okCall = parseToolPayload(
      (
        await postMcp(port, token, {
          jsonrpc: "2.0",
          id: 21,
          method: "tools/call",
          params: {
            name: "celestite_render_card",
            arguments: {
              title: "Typst Formula",
              source: "$psi$",
            },
          },
        })
      ).json,
    );
    expect(okCall.isError).toBe(false);
    expect(okCall.data.ok).toBe(true);
    expect(typeof okCall.data.cardId).toBe("string");
    expect(okCall.data.title).toBe("Typst Formula");
    expect(okCall.data.requiredComponents).toEqual([
      "notist-typst-93fe1f7d-math",
    ]);
    expect(renderRequests[0]?.uri).toMatch(/\/\.celestite-chat-card\.md$/);
    // Ensure virtual card file was NEVER written into the Vault
    await expect(
      access(join(vault, ".celestite-chat-card.md")),
    ).rejects.toThrow();
    // Renderer notified and persisted to disk (re-readable by a fresh OrcaCardStore)
    expect(notifiedCards).toHaveLength(1);
    const reloadedStore = new OrcaCardStore(cardsDir);
    const persisted = await reloadedStore.getCard(String(okCall.data.cardId));
    expect(persisted?.source).toBe("$psi$");
    expect(persisted?.sessionId).toBe("sess-card-1");
    expect(persisted?.turnIndex).toBe(2);

    // 2. Compile error / diagnostics returns structured { ok: false, diagnostics, error } without persisting
    nextRenderResponse = {
      irVersion: 1,
      ir: null,
      title: null,
      manifest: { components: [] },
      error: "expected string literal, found identifier",
      diagnostics: [
        { severity: 1, message: "expected string literal, found identifier" },
      ],
      missingImports: [],
      missingData: [],
    };
    const errCall = parseToolPayload(
      (
        await postMcp(port, token, {
          jsonrpc: "2.0",
          id: 22,
          method: "tools/call",
          params: {
            name: "celestite_render_card",
            arguments: {
              source: "#import broken",
            },
          },
        })
      ).json,
    );
    expect(errCall.isError).toBe(false);
    expect(errCall.data.ok).toBe(false);
    expect(Array.isArray(errCall.data.diagnostics)).toBe(true);
    expect((errCall.data.diagnostics as unknown[]).length).toBeGreaterThan(0);
    expect(String(errCall.data.error)).toContain("expected string literal");
    expect(notifiedCards).toHaveLength(1);
    expect(await reloadedStore.listCards({ vaultRoot: vault })).toHaveLength(1);

    // 3. Out-of-bounds rel_path (traversal, absolute, escaping symlink) rejected strictly
    for (const badPath of ["../escape.md", "/etc/passwd", "link-escape.md"]) {
      const badCall = parseToolPayload(
        (
          await postMcp(port, token, {
            jsonrpc: "2.0",
            id: 23,
            method: "tools/call",
            params: {
              name: "celestite_render_card",
              arguments: { source: "hello", rel_path: badPath },
            },
          })
        ).json,
      );
      expect(badCall.isError).toBe(true);
      expect(String(badCall.data.error)).toMatch(/escapes vault boundary/i);
    }
  });
});
