import { afterEach, describe, expect, mock, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

mock.module("electron", () => ({
  app: { getPath: () => tmpdir() },
  BrowserWindow: { getAllWindows: () => [], getFocusedWindow: () => null },
  ipcMain: { handle: () => {}, on: () => {} },
}));

const { CelestiteMcpServer } = await import("./mcpServer");
const bridgeModule =
  (await import("../../scripts/celestite-mcp-bridge.mjs")) as {
    BRIDGE_TOOLS: Array<{ name: string }>;
    handleRpcMessage: (
      msg: Record<string, unknown>,
      options?: Record<string, unknown>,
    ) => Promise<Record<string, unknown> | null>;
    selectRegistryInstance: (
      instances: Array<{
        pid: number;
        port: number;
        token: string;
        vaultRoot: string | null;
        focusedAt: number;
      }>,
      preferredVaultRoot?: string,
      checkAlive?: (pid: number) => boolean,
    ) => { pid: number; port: number; vaultRoot: string | null } | null;
  };

const tempDirs: string[] = [];
const runningServers: InstanceType<typeof CelestiteMcpServer>[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "celestite-bridge-shim-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (runningServers.length > 0) {
    await runningServers.pop()!.stop();
  }
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("celestite-mcp-bridge stdio shim", () => {
  test("initialize and tools/list respond immediately offline without registry", async () => {
    const dir = await makeTempDir();
    const missingReg = join(dir, "does-not-exist.json");

    const init = await bridgeModule.handleRpcMessage(
      { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
      { registryPath: missingReg },
    );
    expect((init?.result as { protocolVersion: string }).protocolVersion).toBe(
      "2024-11-05",
    );

    const list = await bridgeModule.handleRpcMessage(
      { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
      { registryPath: missingReg },
    );
    const tools = (list?.result as { tools: Array<{ name: string }> }).tools;
    expect(tools).toHaveLength(6);
    expect(tools[0]?.name).toBe("celestite_get_context");
    expect(tools[5]?.name).toBe("celestite_render_card");
  });

  test("returns graceful running=false when no alive Celestite instance exists", async () => {
    const dir = await makeTempDir();
    const regPath = join(dir, "mcp-registry.json");
    await writeFile(
      regPath,
      JSON.stringify({
        version: 1,
        instances: [
          {
            pid: 999999,
            port: 12345,
            token: "dead",
            vaultRoot: "/vault/dead",
            focusedAt: 100,
          },
        ],
      }),
      "utf8",
    );

    const res = await bridgeModule.handleRpcMessage(
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "celestite_get_context", arguments: {} },
      },
      { registryPath: regPath, checkAlive: () => false },
    );

    const result = res?.result as {
      isError: boolean;
      content: Array<{ text: string }>;
    };
    expect(result.isError).toBe(false);
    const payload = JSON.parse(result.content[0]!.text) as {
      running: boolean;
      message: string;
    };
    expect(payload.running).toBe(false);
    expect(payload.message).toMatch(/not running/i);
  });

  test("routes multi-instance calls by vaultRoot first and focusedAt second while ignoring dead PIDs", () => {
    const instances = [
      {
        pid: 10,
        port: 4001,
        token: "a",
        vaultRoot: "/vault/a",
        focusedAt: 500,
      },
      {
        pid: 20,
        port: 4002,
        token: "b",
        vaultRoot: "/vault/b",
        focusedAt: 900,
      },
      {
        pid: 30,
        port: 4003,
        token: "c",
        vaultRoot: "/vault/c",
        focusedAt: 1200,
      },
    ];
    const aliveSet = new Set([10, 20]);

    const byVault = bridgeModule.selectRegistryInstance(
      instances,
      "/vault/a/",
      (pid) => aliveSet.has(pid),
    );
    expect(byVault?.port).toBe(4001);

    const byFocus = bridgeModule.selectRegistryInstance(
      instances,
      undefined,
      (pid) => aliveSet.has(pid),
    );
    expect(byFocus?.port).toBe(4002);
  });

  test("spawns real stdio bridge process and forwards tools/call to live CelestiteMcpServer", async () => {
    const dir = await makeTempDir();
    const vault = await makeTempDir();
    const regPath = join(dir, "mcp-registry.json");

    const server = new CelestiteMcpServer({
      registryPath: regPath,
      workspace: {
        getRootPath: () => vault,
        resolveWorkspaceFile: async (rel) => join(vault, rel),
        readFileContent: async () => "hello",
      },
      lsp: {
        listStatus: () => [],
        getServerStatus: () => undefined,
        getServerConfigForPath: () => null,
        ensureStarted: async (id) => ({
          serverId: id,
          name: id,
          state: "idle",
          command: id,
        }),
        request: async () => null,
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
          activeScope: "research",
          activePaneId: "pane-1",
          activeEditor: null,
          openTabs: [],
        }),
        readBuffer: async (relPath) => ({ found: false, relPath }),
        navigate: async () => {},
      },
    });
    runningServers.push(server);
    await server.start();

    const scriptPath = resolve(
      process.cwd(),
      "scripts/celestite-mcp-bridge.mjs",
    );
    const scriptSource = await readFile(scriptPath, "utf8");
    expect(scriptSource.startsWith("#!/usr/bin/env bun\n")).toBe(true);
    const child = spawn(process.execPath, [scriptPath], {
      env: { ...process.env, CELESTITE_MCP_REGISTRY_PATH: regPath },
      stdio: ["pipe", "pipe", "pipe"],
    });

    const responses: Array<Record<string, unknown>> = [];
    let buf = "";
    const waitForCount = (n: number) =>
      new Promise<void>((resolvePromise, rejectPromise) => {
        const timeout = setTimeout(
          () =>
            rejectPromise(new Error(`Timed out waiting for ${n} responses`)),
          5000,
        );
        const onData = (chunk: Buffer) => {
          buf += chunk.toString("utf8");
          const lines = buf.split("\n");
          buf = lines.pop() ?? "";
          for (const line of lines) {
            if (!line.trim()) continue;
            responses.push(JSON.parse(line) as Record<string, unknown>);
          }
          if (responses.length >= n) {
            clearTimeout(timeout);
            child.stdout.off("data", onData);
            resolvePromise();
          }
        };
        child.stdout.on("data", onData);
      });

    const donePromise = waitForCount(3);
    child.stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" })}\n`,
    );
    child.stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })}\n`,
    );
    child.stdin.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "celestite_get_context", arguments: {} },
      })}\n`,
    );

    await donePromise;
    child.kill("SIGTERM");

    expect(responses).toHaveLength(3);
    const listResp = responses.find((r) => r.id === 2)!;
    const listedTools = (listResp.result as { tools: Array<{ name: string }> })
      .tools;
    expect(listedTools).toHaveLength(6);

    const callResp = responses.find((r) => r.id === 3)!;
    const text = (callResp.result as { content: Array<{ text: string }> })
      .content[0]!.text;
    const parsed = JSON.parse(text) as {
      running: boolean;
      vaultRoot: string;
      activeScope: string;
    };
    expect(parsed.running).toBe(true);
    expect(parsed.vaultRoot).toBe(vault);
    expect(parsed.activeScope).toBe("research");
  });
});
