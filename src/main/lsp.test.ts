import { describe, expect, mock, test } from "bun:test";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { ChildProcess } from "node:child_process";
import { DEFAULT_WORKSPACE_SETTINGS } from "../shared/ipc";
import type { LspServerStatus } from "../shared/lsp";

mock.module("electron", () => ({
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle: () => {} },
}));

const { LspManager, resolveVaultEnv, sanitizeDirenvProgressLine } =
  await import("./lsp");

function createMockChild(): {
  child: ChildProcess;
  stdout: PassThrough;
  stderr: PassThrough;
  emitClose: (code: number | null, signal?: NodeJS.Signals | null) => void;
} {
  const emitter = new EventEmitter();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const child = Object.assign(emitter, {
    stdout,
    stderr,
    stdin: null,
    kill: () => true,
  }) as unknown as ChildProcess;

  return {
    child,
    stdout,
    stderr,
    emitClose: (code, signal = null) => {
      stdout.end();
      stderr.end();
      emitter.emit("close", code, signal);
    },
  };
}

describe("sanitizeDirenvProgressLine", () => {
  test("strips ANSI escapes, picks latest CR segment, and trims direnv prefix", () => {
    expect(
      sanitizeDirenvProgressLine(
        "\x1b[32mdirenv: loading ~/vault/.envrc\x1b[0m",
      ),
    ).toBe("loading ~/vault/.envrc");

    expect(
      sanitizeDirenvProgressLine(
        "old spinner\r\x1b[1mbuilding 'notist-0.1.0'\x1b[0m",
      ),
    ).toBe("building 'notist-0.1.0'");

    expect(
      sanitizeDirenvProgressLine("nix-direnv: evaluating flake derivation"),
    ).toBe("evaluating flake derivation");
  });

  test("filters noisy env export summaries and truncates long lines", () => {
    expect(
      sanitizeDirenvProgressLine("direnv: export +PATH +CARGO_HOME +NIX_SSL"),
    ).toBeNull();
    expect(sanitizeDirenvProgressLine("   \x1b[0m  ")).toBeNull();

    const truncated = sanitizeDirenvProgressLine("a".repeat(90), 20);
    expect(truncated).toBe(`${"a".repeat(19)}…`);
  });
});

describe("resolveVaultEnv", () => {
  test("skips direnv and emits no progress when disabled or .envrc missing", async () => {
    const progress: string[] = [];
    const logs: string[] = [];

    await resolveVaultEnv("/tmp/vault", false, (_lvl, msg) => logs.push(msg), {
      onProgress: (m) => progress.push(m),
    });
    expect(progress).toEqual([]);

    await resolveVaultEnv("/tmp/vault", true, (_lvl, msg) => logs.push(msg), {
      onProgress: (m) => progress.push(m),
      accessFn: async () => {
        throw new Error("ENOENT");
      },
    });
    expect(progress).toEqual([]);
  });

  test("emits initial stage and throttled live stderr lines, then applies JSON env", async () => {
    const progress: string[] = [];
    const logs: string[] = [];
    const mockProc = createMockChild();

    const envPromise = resolveVaultEnv(
      "/tmp/vault",
      true,
      (_lvl, msg) => logs.push(msg),
      {
        throttleMs: 30,
        onProgress: (m) => progress.push(m),
        accessFn: async () => {},
        spawnFn: () => mockProc.child,
      },
    );

    await Promise.resolve();
    await Promise.resolve();

    mockProc.stderr.write("direnv: loading /tmp/vault/.envrc\n");
    mockProc.stderr.write("evaluating flake...\n");
    mockProc.stderr.write("building notist...\n");

    await new Promise((r) => setTimeout(r, 50));

    mockProc.stderr.write("direnv: export +CUSTOM_LSP_TEST\n");
    mockProc.stdout.write(
      JSON.stringify({
        CUSTOM_LSP_TEST: "enabled",
      }),
    );
    mockProc.emitClose(0);

    const env = await envPromise;
    expect(env.CUSTOM_LSP_TEST).toBe("enabled");
    expect(progress[0]).toBe("Loading direnv environment…");
    expect(progress).toContain("loading /tmp/vault/.envrc");
    expect(progress[progress.length - 1]).toBe("building notist...");
    expect(progress.some((p) => p.includes("CUSTOM_LSP_TEST"))).toBe(false);
  });
});

describe("LspManager startup stages", () => {
  test("emits ordered startup stages from direnv through initialize and clears message on ready", async () => {
    const mockServerScript = `
      let buf = Buffer.alloc(0);
      process.stdin.on("data", (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        while (true) {
          const idx = buf.indexOf("\\r\\n\\r\\n");
          if (idx === -1) break;
          const m = /content-length:\\s*(\\d+)/i.exec(buf.subarray(0, idx).toString("ascii"));
          if (!m) break;
          const end = idx + 4 + Number(m[1]);
          if (buf.length < end) break;
          const msg = JSON.parse(buf.subarray(idx + 4, end).toString("utf8"));
          buf = buf.subarray(end);
          if (msg.method === "initialize") {
            const body = Buffer.from(JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: { capabilities: { hoverProvider: true } }
            }), "utf8");
            process.stdout.write("Content-Length: " + body.length + "\\r\\n\\r\\n");
            process.stdout.write(body);
          } else if (msg.method === "shutdown") {
            const body = Buffer.from(JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: null
            }), "utf8");
            process.stdout.write("Content-Length: " + body.length + "\\r\\n\\r\\n");
            process.stdout.write(body);
          } else if (msg.method === "exit") {
            process.exit(0);
          }
        }
      });
    `;

    const emitted: Array<{
      state: LspServerStatus["state"];
      message?: string;
    }> = [];

    const manager = new LspManager(
      {
        onStatusChanged: (status) => {
          if (status.serverId === "notist") {
            emitted.push({ state: status.state, message: status.message });
          }
        },
      },
      {
        resolveVaultEnv: async (_root, _useDirenv, _onLog, onProgress) => {
          onProgress("Loading direnv environment…");
          onProgress("building notist…");
          return { ...process.env };
        },
        resolveCommandPath: async () => process.execPath,
      },
    );

    const settings = {
      ...DEFAULT_WORKSPACE_SETTINGS,
      lspServers: {
        ...DEFAULT_WORKSPACE_SETTINGS.lspServers,
        notist: {
          command: "notist",
          args: ["-e", mockServerScript],
        },
      },
    };

    try {
      await manager.setWorkspace(process.cwd(), settings);
      emitted.length = 0;

      const finalStatus = await manager.ensureStarted("notist");
      expect(finalStatus.state).toBe("ready");
      expect(finalStatus.message).toBeUndefined();

      expect(emitted).toEqual([
        { state: "starting", message: undefined },
        { state: "starting", message: "Loading direnv environment…" },
        { state: "starting", message: "building notist…" },
        { state: "starting", message: "Resolving notist…" },
        { state: "starting", message: "Starting notist…" },
        { state: "starting", message: "Initializing LSP…" },
        { state: "ready", message: undefined },
      ]);
    } finally {
      await manager.stopAllServers();
      manager.dispose();
    }
  });
});

test("workspace tools follow the configured environment and invalidate on switch", async () => {
  const manager = new LspManager(
    {},
    {
      resolveVaultEnv: async (root, useDirenv) => ({
        PATH: useDirenv ? root + "/bin" : "/inherited",
      }),
      resolveCommandPath: async (command, path) =>
        path === "/missing/bin" ? null : path + "/" + command,
    },
  );
  const settings = { ...DEFAULT_WORKSPACE_SETTINGS, lspUseDirenv: true };
  await manager.setWorkspace("/demo", settings);
  expect(await manager.resolveWorkspaceTool("notist")).toEqual({
    cwd: "/demo",
    executable: "/demo/bin/notist",
    env: { PATH: "/demo/bin" },
  });
  manager.updateSettings({ ...settings, lspUseDirenv: false });
  expect((await manager.resolveWorkspaceTool("notist")).executable).toBe(
    "/inherited/notist",
  );
  await manager.setWorkspace("/missing", settings);
  await expect(manager.resolveWorkspaceTool("notist")).rejects.toThrow("PATH");
  await manager.clearWorkspace();
  await expect(manager.resolveWorkspaceTool("notist")).rejects.toThrow(
    "workspace",
  );
});
