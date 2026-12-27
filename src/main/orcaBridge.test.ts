import { afterEach, describe, expect, mock, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { OrcaTurnUpdateEvent } from "../shared/orca";

mock.module("electron", () => ({
  app: { getPath: () => tmpdir() },
  BrowserWindow: { getAllWindows: () => [], getFocusedWindow: () => null },
  dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
  ipcMain: { handle: () => {} },
}));

const {
  CELESTITE_MCP_TOOL_NAME,
  classifyOrcaStatusResponse,
  extractBotChatsFromResponse,
  extractBotsFromBotListResponse,
  extractBotTargetFromToolsResponse,
  extractBotWorkFromResponse,
  extractBotWorkspaceFromWorktreePsResponse,
  extractSessionIdFromLaunchResponse,
  formatMcpBridgeCommand,
  isInternalOrcaMessage,
  isOrcaChatUnavailableError,
  isValidBotFolderSelector,
  normalizeOrcaSessionId,
  OrcaBridgeError,
  OrcaBridgeService,
  parseAgentReadResponse,
  parseOrcaCliJsonResponse,
  resolveOrcaAttachmentExtension,
  resolveOrcaCliCommand,
} = await import("./orcaBridge");

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "celestite-orca-bridge-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("OrcaBridgeService parsing & CLI helpers", () => {
  test("resolves ORCA_CLI_COMMAND first, then falls back to orca-ide and orca", async () => {
    expect(
      await resolveOrcaCliCommand(
        { ORCA_CLI_COMMAND: "/custom/orca-bin", PATH: "/usr/bin" },
        async () => null,
      ),
    ).toBe("/custom/orca-bin");

    const seen: string[] = [];
    const fallback = await resolveOrcaCliCommand(
      { PATH: "/usr/bin" },
      async (cmd) => {
        seen.push(cmd);
        return cmd === "orca" ? "/usr/bin/orca" : null;
      },
    );
    expect(fallback).toBe("/usr/bin/orca");
    expect(seen).toEqual(["orca-ide", "orca"]);

    expect(
      await resolveOrcaCliCommand({ PATH: "" }, async () => null),
    ).toBeNull();
  });

  test("normalizes session IDs and classifies chat_unavailable errors", () => {
    expect(normalizeOrcaSessionId("orca_session_id:abc-123")).toBe("abc-123");
    expect(normalizeOrcaSessionId("structured-agent-session-xyz-9")).toBe(
      "xyz-9",
    );
    expect(normalizeOrcaSessionId("  raw-id  ")).toBe("raw-id");

    expect(isOrcaChatUnavailableError("chat_closed", "closed")).toBe(true);
    expect(isOrcaChatUnavailableError("not_found", "missing")).toBe(true);
    expect(isOrcaChatUnavailableError("", "chat is archived")).toBe(true);
    expect(isOrcaChatUnavailableError("agent_unknown", "unknown")).toBe(true);
    expect(isOrcaChatUnavailableError("timeout", "network timeout")).toBe(
      false,
    );
  });

  test("parseOrcaCliJsonResponse maps structured errors and non-zero exits", () => {
    expect(() =>
      parseOrcaCliJsonResponse(
        JSON.stringify({
          ok: false,
          error: { code: "chat_closed", message: "Chat was closed" },
        }),
        "",
        1,
        "agent send",
      ),
    ).toThrow(OrcaBridgeError);

    try {
      parseOrcaCliJsonResponse(
        JSON.stringify({
          ok: false,
          error: { code: "chat_closed", message: "Chat was closed" },
        }),
        "",
        1,
        "agent send",
      );
    } catch (err) {
      expect(err).toBeInstanceOf(OrcaBridgeError);
      expect((err as InstanceType<typeof OrcaBridgeError>).kind).toBe(
        "chat_unavailable",
      );
    }

    // Allows non-zero exit when JSON has ok: true and allowNonZeroJson is set (e.g. agent wait timed_out exit 2)
    const waitJson = parseOrcaCliJsonResponse(
      JSON.stringify({ ok: true, result: { status: "timed_out" } }),
      "",
      2,
      "agent wait",
      { allowNonZeroJson: true },
    );
    expect((waitJson.result as { status: string }).status).toBe("timed_out");
  });

  test("extractSessionIdFromLaunchResponse accepts structured chats and rejects terminal fallback", () => {
    expect(
      extractSessionIdFromLaunchResponse({
        ok: true,
        result: {
          outcome: {
            kind: "structured",
            sessionId: "bea16033-f87d-4001-b57e-42affee21668",
          },
        },
      }),
    ).toBe("bea16033-f87d-4001-b57e-42affee21668");

    expect(
      extractSessionIdFromLaunchResponse({
        ok: true,
        result: {
          outcome: {
            kind: "structured",
            handle:
              "structured-agent-session-3540ecf3-47c3-4876-b825-81bf5d6b3595",
          },
        },
      }),
    ).toBe("3540ecf3-47c3-4876-b825-81bf5d6b3595");

    expect(() =>
      extractSessionIdFromLaunchResponse({
        ok: true,
        result: {
          outcome: { kind: "terminal", handle: "term_123" },
          receipt: { detail: "Agent does not support chat mode" },
        },
      }),
    ).toThrow(/terminal instead of a structured chat/i);
  });

  test("extractBotTargetFromToolsResponse and parseAgentReadResponse parse realistic payloads", () => {
    const parsed = extractBotTargetFromToolsResponse({
      ok: true,
      result: {
        agent: "antigravity",
        hostMcpWorkspaceKey: "folder:abc",
        own: [
          {
            name: "celestite",
            detail: "bun /opt/celestite-mcp-bridge.mjs",
            remote: false,
          },
        ],
        problems: {},
      },
    });
    expect(parsed.agent).toBe("antigravity");
    expect(parsed.workspace).toBe("folder:abc");
    expect(parsed.ownTools).toHaveLength(1);
    expect(parsed.ownTools[0]?.name).toBe("celestite");
    expect(formatMcpBridgeCommand("/opt/celestite-mcp-bridge.mjs")).toBe(
      "bun /opt/celestite-mcp-bridge.mjs",
    );
    expect(formatMcpBridgeCommand("/opt/my dir/celestite-mcp-bridge.mjs")).toBe(
      'bun "/opt/my dir/celestite-mcp-bridge.mjs"',
    );

    const read = parseAgentReadResponse("sess-1", {
      ok: true,
      result: {
        state: "working",
        limited: false,
        entries: [
          { kind: "user", text: "Explain this file" },
          { kind: "tool", name: "celestite_read_buffer", state: "running" },
          {
            kind: "assistant",
            text: "Looking at `notes/arch.md:12` now.",
          },
        ],
      },
    });
    expect(read.state).toBe("working");
    expect(read.messages).toHaveLength(2);
    expect(read.messages[0]?.role).toBe("user");
    expect(read.messages[1]?.role).toBe("assistant");
    expect(read.activeTools).toEqual([
      { name: "celestite_read_buffer", state: "running" },
    ]);
  });

  test("parseAgentReadResponse preserves consecutive async-wakeup assistant replies and filters internal mail/NO_REPLY noise", () => {
    expect(isInternalOrcaMessage("assistant", "NO_REPLY")).toBe(true);
    expect(isInternalOrcaMessage("assistant", "Normal reply")).toBe(false);
    expect(
      isInternalOrcaMessage(
        "user",
        "──── From: ORCA_SESSION_ID:ABC (status) ────\nSubject: Re: RL\nBody\n[Agent mail. ...]",
      ),
    ).toBe(true);
    expect(isInternalOrcaMessage("user", "[Orca: session resumed]")).toBe(true);
    expect(isInternalOrcaMessage("user", "[Agent mail] worker done")).toBe(
      true,
    );
    expect(
      isInternalOrcaMessage(
        "user",
        "我们那个基于 RL 解决高难配方的思路有做整理嘛？",
      ),
    ).toBe(false);

    // Mid-Turn-2 (asynchronously woken by agent mail, still working)
    const midTurn2 = parseAgentReadResponse("sess-async", {
      ok: true,
      result: {
        state: "working",
        limited: false,
        entries: [
          { kind: "message", role: "user", text: "帮我整理 RL 高难配方思路" },
          { kind: "tool", name: "read_file", state: "completed" },
          {
            kind: "message",
            role: "assistant",
            text: "刚去 Tomestone 那条会话捞，收到回复后马上帮你整理好写进 Vault。",
          },
          {
            kind: "message",
            role: "user",
            text: "──── From: ORCA_SESSION_ID:ECC3 (status) ────\nSubject: Re: RL\n详细信息...\n[Agent mail. Status never wakes...]",
          },
          { kind: "tool", name: "write_file", state: "running" },
        ],
      },
    });
    expect(midTurn2.state).toBe("working");
    expect(midTurn2.messages).toHaveLength(2);
    expect(midTurn2.messages.map((m) => m.role)).toEqual(["user", "assistant"]);
    // Only Turn 2's tool is active; Turn 1's completed read_file was cleared on wakeup
    expect(midTurn2.activeTools).toEqual([
      { name: "write_file", state: "running" },
    ]);

    // After Turn 2 finishes (with an intermediate silent NO_REPLY turn too)
    const doneTurn2 = parseAgentReadResponse("sess-async", {
      ok: true,
      result: {
        state: "done",
        limited: true,
        entries: [
          { kind: "message", role: "user", text: "帮我整理 RL 高难配方思路" },
          { kind: "tool", name: "read_file", state: "completed" },
          {
            kind: "message",
            role: "assistant",
            text: "刚去 Tomestone 那条会话捞，收到回复后马上帮你整理好写进 Vault。",
          },
          {
            kind: "message",
            role: "user",
            text: "──── From: STRUCTWORKER_1 (worker_done) ────\nSubject: intermediate\n[Agent mail. ...]",
          },
          { kind: "message", role: "assistant", text: "NO_REPLY" },
          {
            kind: "message",
            role: "user",
            text: "──── From: ORCA_SESSION_ID:ECC3 (status) ────\nSubject: Re: RL\n[Agent mail. ...]",
          },
          { kind: "tool", name: "write_file", state: "completed" },
          { kind: "tool", name: "edit_file", state: "completed" },
          {
            kind: "message",
            role: "assistant",
            text: "已经整理落盘到 Vault：expert-crafting-rl/README.md 与 projects/icexiv/README.md。",
          },
        ],
      },
    });
    expect(doneTurn2.state).toBe("done");
    expect(doneTurn2.activeTools).toEqual([]);
    expect(doneTurn2.messages).toHaveLength(3);
    expect(doneTurn2.messages.map((m) => m.role)).toEqual([
      "user",
      "assistant",
      "assistant",
    ]);
    expect(doneTurn2.messages[1]?.text).toContain("Tomestone");
    expect(doneTurn2.messages[2]?.text).toContain(
      "expert-crafting-rl/README.md",
    );
  });
});

describe("OrcaBridgeService end-to-end with mocked CLI", () => {
  test("getStatus checks status --json without calling bot list, and resolveBot falls back to bot list + worktree ps", async () => {
    const dir = await makeTempDir();
    const calls: string[][] = [];

    const service = new OrcaBridgeService({
      sessionsFilePath: join(dir, "sessions.json"),
      resolveCliCommand: async () => "/mock/orca-ide",
      bridgeCommand: "bun /mock/celestite-mcp-bridge.mjs",
      runCli: async (_cmd, args) => {
        calls.push([...args]);
        if (args[0] === "status") {
          return {
            stdout: JSON.stringify({
              ok: true,
              result: {
                target: { kind: "local" },
                app: { running: true, pid: 12345 },
                runtime: {
                  state: "ready",
                  reachable: true,
                  connectionState: "connected",
                },
              },
            }),
            stderr: "",
            exitCode: 0,
          };
        }
        if (args[0] === "bot" && args[1] === "list") {
          return {
            stdout: JSON.stringify({
              ok: true,
              result: {
                bots: [
                  { name: "Helper", agent: "codex" },
                  { name: "Life", agent: "antigravity" },
                ],
              },
            }),
            stderr: "",
            exitCode: 0,
          };
        }
        if (args[0] === "bot" && args[1] === "tools") {
          // Intentionally omit agent and hostMcpWorkspaceKey to test fallbacks
          return {
            stdout: JSON.stringify({
              ok: true,
              result: { own: [], problems: {} },
            }),
            stderr: "",
            exitCode: 0,
          };
        }
        if (args[0] === "worktree" && args[1] === "ps") {
          return {
            stdout: JSON.stringify({
              ok: true,
              result: {
                worktrees: [
                  {
                    displayName: "Life",
                    address: { worktree: "folder:life-ws-1" },
                  },
                ],
              },
            }),
            stderr: "",
            exitCode: 0,
          };
        }
        throw new Error(`Unexpected CLI call: ${args.join(" ")}`);
      },
    });

    const status = await service.getStatus();
    expect(status.state).toBe("ready");
    expect(status.available).toBe(true);
    expect(status.running).toBe(true);
    expect(status.defaultBot).toBe("Life");
    expect(status.bots).toEqual([]);
    expect(calls).toEqual([["status", "--json"]]);

    const resolved = await service.resolveBot("Life");
    expect(resolved.agent).toBe("antigravity");
    expect(resolved.workspace).toBe("folder:life-ws-1");
    expect(resolved.mcpRegistered).toBe(false);
    expect(calls.some((c) => c[0] === "worktree" && c[1] === "ps")).toBe(true);
  });

  test("getStatus distinguishes ready, not_running, cli_missing, and error from status --json", async () => {
    const dir = await makeTempDir();

    // 1. cli_missing
    const missingCli = new OrcaBridgeService({
      sessionsFilePath: join(dir, "missing.json"),
      resolveCliCommand: async () => null,
      runCli: async () => {
        throw new Error("should not run CLI when missing");
      },
    });
    const missingStatus = await missingCli.getStatus();
    expect(missingStatus.state).toBe("cli_missing");
    expect(missingStatus.available).toBe(false);
    expect(missingStatus.running).toBe(false);

    // 2. not_running via result.app.running === false (modern Orca CLI shape)
    const appStoppedCalls: string[][] = [];
    const appStopped = new OrcaBridgeService({
      sessionsFilePath: join(dir, "stopped.json"),
      resolveCliCommand: async () => "/mock/orca-ide",
      runCli: async (_cmd, args) => {
        appStoppedCalls.push([...args]);
        return {
          stdout: JSON.stringify({
            ok: true,
            result: {
              app: { running: false },
              runtime: { state: "offline", reachable: false },
            },
          }),
          stderr: "",
          exitCode: 0,
        };
      },
    });
    const stoppedStatus = await appStopped.getStatus();
    expect(stoppedStatus.state).toBe("not_running");
    expect(stoppedStatus.available).toBe(true);
    expect(stoppedStatus.running).toBe(false);
    expect(appStoppedCalls).toEqual([["status", "--json"]]);

    // 3. not_running when app.running is true but runtime.reachable is false
    expect(
      classifyOrcaStatusResponse({
        ok: true,
        result: {
          app: { running: true, restarting: true },
          runtime: { state: "starting", reachable: false },
        },
      }),
    ).toEqual({
      state: "not_running",
      error: "Orca is restarting",
    });

    // 4. legacy flat status schema fallback compatibility
    expect(
      classifyOrcaStatusResponse({ ok: true, result: { running: true } }).state,
    ).toBe("ready");
    expect(
      classifyOrcaStatusResponse({ ok: true, result: { running: false } })
        .state,
    ).toBe("not_running");

    // 5. error when CLI times out or exits non-zero
    const errored = new OrcaBridgeService({
      sessionsFilePath: join(dir, "error.json"),
      resolveCliCommand: async () => "/mock/orca-ide",
      runCli: async () => {
        throw new OrcaBridgeError(
          "cli_error",
          "Command timed out after 8s: orca-ide status",
        );
      },
    });
    const errorStatus = await errored.getStatus();
    expect(errorStatus.state).toBe("error");
    expect(errorStatus.available).toBe(true);
    expect(errorStatus.running).toBe(false);
    expect(errorStatus.error).toContain("timed out");
  });

  test("listAllBotChats deduplicates concurrent in-flight bot list calls", async () => {
    const dir = await makeTempDir();
    let botListCalls = 0;
    let releaseBotList!: () => void;

    const service = new OrcaBridgeService({
      sessionsFilePath: join(dir, "dedupe.json"),
      resolveCliCommand: async () => "/mock/orca-ide",
      runCli: async (_cmd, args) => {
        if (args[0] === "bot" && args[1] === "list") {
          botListCalls += 1;
          await new Promise<void>((resolve) => {
            releaseBotList = resolve;
          });
          return {
            stdout: JSON.stringify({
              ok: true,
              result: { bots: [{ name: "Life", agent: "antigravity" }] },
            }),
            stderr: "",
            exitCode: 0,
          };
        }
        if (args[0] === "bot" && args[1] === "chats") {
          return {
            stdout: JSON.stringify({
              ok: true,
              result: {
                chats: [
                  {
                    id: "sess-1",
                    title: "Home",
                    home: true,
                    closed: false,
                    lastActivityAt: 1000,
                  },
                ],
              },
            }),
            stderr: "",
            exitCode: 0,
          };
        }
        throw new Error(`Unexpected CLI call: ${args.join(" ")}`);
      },
    });

    const p1 = service.listAllBotChats();
    const p2 = service.listAllBotChats();
    expect(p1).toBe(p2);
    await new Promise((r) => setTimeout(r, 10));
    expect(botListCalls).toBe(1);
    releaseBotList();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toHaveLength(1);
    expect(r2).toHaveLength(1);
    expect(botListCalls).toBe(1);
  });

  test("persists sessions per (botName, vaultRoot), sends with --now, polls and finishes via agent read", async () => {
    const dir = await makeTempDir();
    const events: OrcaTurnUpdateEvent[] = [];
    const cliCalls: string[][] = [];
    let readCount = 0;

    const service = new OrcaBridgeService({
      sessionsFilePath: join(dir, "sessions.json"),
      resolveCliCommand: async () => "/mock/orca-ide",
      bridgeCommand: "bun /mock/celestite-mcp-bridge.mjs",
      pollIntervalMs: 15,
      waitTimeoutSecs: 5,
      onTurnUpdate: (ev) => events.push(ev),
      runCli: async (_cmd, args) => {
        cliCalls.push([...args]);
        if (args[0] === "bot" && args[1] === "tools") {
          return {
            stdout: JSON.stringify({
              ok: true,
              result: {
                agent: "antigravity",
                hostMcpWorkspaceKey: "folder:life-1",
                own: [],
              },
            }),
            stderr: "",
            exitCode: 0,
          };
        }
        if (args[0] === "agent" && args[1] === "launch") {
          return {
            stdout: JSON.stringify({
              ok: true,
              result: {
                outcome: { kind: "structured", sessionId: "chat-uuid-42" },
              },
            }),
            stderr: "",
            exitCode: 0,
          };
        }
        if (args[0] === "chat" && args[1] === "rename") {
          return {
            stdout: JSON.stringify({ ok: true, result: {} }),
            stderr: "",
            exitCode: 0,
          };
        }
        if (args[0] === "agent" && args[1] === "send") {
          return {
            stdout: JSON.stringify({
              ok: true,
              result: { requestId: "req-99", state: "working" },
            }),
            stderr: "",
            exitCode: 0,
          };
        }
        if (args[0] === "agent" && args[1] === "wait") {
          await new Promise((r) => setTimeout(r, 40));
          return {
            stdout: JSON.stringify({ ok: true, result: { status: "done" } }),
            stderr: "",
            exitCode: 0,
          };
        }
        if (args[0] === "agent" && args[1] === "read") {
          readCount += 1;
          return {
            stdout: JSON.stringify({
              ok: true,
              result: {
                state: readCount === 1 ? "working" : "idle",
                entries: [
                  { kind: "user", text: "Hello" },
                  ...(readCount === 1
                    ? [
                        {
                          kind: "tool",
                          name: "celestite_get_context",
                          state: "running",
                        },
                      ]
                    : [{ kind: "assistant", text: "Done answering!" }]),
                ],
              },
            }),
            stderr: "",
            exitCode: 0,
          };
        }
        throw new Error(`Unexpected call: ${args.join(" ")}`);
      },
    });

    const created = await service.createSession("Life", "/vault/a");
    expect(created.sessionId).toBe("chat-uuid-42");
    expect(created.title).toBe("Celestite · a");

    expect(await service.listSessions("Life", "/vault/a")).toHaveLength(1);
    expect(await service.listSessions("Life", "/vault/b")).toHaveLength(0);

    const sent = await service.sendMessage("chat-uuid-42", "Hello", {
      now: true,
      botName: "Life",
    });
    expect(sent.requestId).toBe("req-99");
    expect(
      cliCalls.some(
        (c) => c[0] === "agent" && c[1] === "send" && c.includes("--now"),
      ),
    ).toBe(true);

    // Wait for background waitAndPoll to settle
    await new Promise((r) => setTimeout(r, 120));
    expect(
      cliCalls.some(
        (c) =>
          c[0] === "agent" &&
          c[1] === "read" &&
          c.includes("--limit") &&
          c.includes("100"),
      ),
    ).toBe(true);
    const doneEvent = events.find((e) => e.phase === "done");
    expect(doneEvent).toBeDefined();
    expect(doneEvent?.messages?.some((m) => m.text === "Done answering!")).toBe(
      true,
    );

    await service.deleteLocalSession("chat-uuid-42");
    expect(await service.listSessions("Life", "/vault/a")).toHaveLength(0);
    service.dispose();
  });

  test("registerMcpBridge and unregisterMcpBridge only run explicit mocked bot tools commands", async () => {
    const dir = await makeTempDir();
    const calls: string[][] = [];
    let registeredDetail: string | null = null;

    const service = new OrcaBridgeService({
      sessionsFilePath: join(dir, "sessions.json"),
      resolveCliCommand: async () => "/mock/orca-ide",
      bridgeCommand: "bun /mock/celestite-mcp-bridge.mjs",
      runCli: async (_cmd, args) => {
        calls.push([...args]);
        if (args[0] === "bot" && args[1] === "tools" && args[2] === "--bot") {
          return {
            stdout: JSON.stringify({
              ok: true,
              result: {
                agent: "antigravity",
                hostMcpWorkspaceKey: "folder:life-1",
                own: registeredDetail
                  ? [
                      {
                        name: CELESTITE_MCP_TOOL_NAME,
                        detail: registeredDetail,
                      },
                    ]
                  : [],
              },
            }),
            stderr: "",
            exitCode: 0,
          };
        }
        if (args[0] === "bot" && args[1] === "tools" && args[2] === "add") {
          registeredDetail = args[3] ?? null;
          return {
            stdout: JSON.stringify({ ok: true }),
            stderr: "",
            exitCode: 0,
          };
        }
        if (args[0] === "bot" && args[1] === "tools" && args[2] === "rm") {
          registeredDetail = null;
          return {
            stdout: JSON.stringify({ ok: true }),
            stderr: "",
            exitCode: 0,
          };
        }
        throw new Error(`Unexpected call: ${args.join(" ")}`);
      },
    });

    const first = await service.registerMcpBridge("Life");
    expect(first.registered).toBe(true);
    expect(calls.some((c) => c[2] === "add")).toBe(true);

    // Second call should skip add since already registered with matching bridge
    const prevCount = calls.length;
    const second = await service.registerMcpBridge("Life");
    expect(second.registered).toBe(true);
    expect(calls.slice(prevCount).some((c) => c[2] === "add")).toBe(false);

    // Legacy node registration should not match the current bun bridge and gets upgraded cleanly
    registeredDetail = "node /mock/celestite-mcp-bridge.mjs";
    const upgradeStart = calls.length;
    const upgraded = await service.registerMcpBridge("Life");
    expect(upgraded.registered).toBe(true);
    expect(upgraded.command).toBe("bun /mock/celestite-mcp-bridge.mjs");
    expect(calls.slice(upgradeStart).some((c) => c[2] === "rm")).toBe(true);
    expect(calls.slice(upgradeStart).some((c) => c[2] === "add")).toBe(true);
    expect(registeredDetail).toBe("bun /mock/celestite-mcp-bridge.mjs");

    const removed = await service.unregisterMcpBridge("Life");
    expect(removed.registered).toBe(false);
    expect(calls.some((c) => c[2] === "rm")).toBe(true);
  });

  test("listBotChats parses, filters closed chats, sorts by lastActivityAt, and persists lastSelected per (bot, vault)", async () => {
    const dir = await makeTempDir();
    const calls: string[][] = [];

    const service = new OrcaBridgeService({
      sessionsFilePath: join(dir, "sessions.json"),
      resolveCliCommand: async () => "/mock/orca-ide",
      runCli: async (_cmd, args) => {
        calls.push([...args]);
        if (args[0] === "bot" && args[1] === "chats") {
          return {
            stdout: JSON.stringify({
              ok: true,
              result: {
                bot: "Life",
                chats: [
                  {
                    id: "chat:orca_session_id:older-1",
                    title: "Older Chat",
                    lastActivityAt: 1000,
                    lastSaid: "earlier reply",
                    home: false,
                    closed: false,
                  },
                  {
                    id: "closed-9",
                    title: "Archived Chat",
                    lastActivityAt: 9999,
                    home: false,
                    closed: true,
                  },
                  {
                    id: "home-0",
                    title: "Home Chat",
                    lastActivityAt: 5000,
                    lastAsked: "status?",
                    lastSaid: "all good",
                    home: true,
                    closed: false,
                  },
                ],
              },
            }),
            stderr: "",
            exitCode: 0,
          };
        }
        throw new Error(`Unexpected call: ${args.join(" ")}`);
      },
    });

    const chats = await service.listBotChats("Life");
    expect(calls[0]).toEqual(["bot", "chats", "--bot", "Life", "--json"]);
    expect(chats).toHaveLength(2);
    expect(chats[0]?.id).toBe("home-0");
    expect(chats[0]?.home).toBe(true);
    expect(chats[1]?.id).toBe("older-1");

    // Verify extractBotChatsFromResponse can include closed when explicitly requested
    const withClosed = extractBotChatsFromResponse(
      {
        chats: [
          { id: "c1", title: "Closed", lastActivityAt: 20, closed: true },
        ],
      },
      { includeClosed: true },
    );
    expect(withClosed).toHaveLength(1);

    // Verify lastSelected persistence per (botName, vaultRoot)
    expect(
      await service.getLastSelectedSession("Life", "/vault/one"),
    ).toBeNull();
    await service.setLastSelectedSession(
      "Life",
      "/vault/one",
      "orca_session_id:home-0",
    );
    await service.setLastSelectedSession("Life", "/vault/two", "older-1");
    expect(await service.getLastSelectedSession("Life", "/vault/one")).toBe(
      "home-0",
    );
    expect(await service.getLastSelectedSession("Life", "/vault/two")).toBe(
      "older-1",
    );
  });

  test("sendMessage wakes dormant chats via bot chats open without --focus on ensureOpen or chat_unavailable retry", async () => {
    const dir = await makeTempDir();
    const calls: string[][] = [];
    let sendAttempts = 0;

    const service = new OrcaBridgeService({
      sessionsFilePath: join(dir, "sessions.json"),
      resolveCliCommand: async () => "/mock/orca-ide",
      pollIntervalMs: 20,
      waitTimeoutSecs: 2,
      runCli: async (_cmd, args) => {
        calls.push([...args]);
        if (args[0] === "bot" && args[1] === "chats" && args[2] === "open") {
          return {
            stdout: JSON.stringify({ ok: true, result: {} }),
            stderr: "",
            exitCode: 0,
          };
        }
        if (args[0] === "agent" && args[1] === "send") {
          sendAttempts += 1;
          if (args[2] === "orca_session_id:dormant-2" && sendAttempts === 2) {
            return {
              stdout: JSON.stringify({
                ok: false,
                error: { code: "chat_closed", message: "Chat not open" },
              }),
              stderr: "",
              exitCode: 1,
            };
          }
          return {
            stdout: JSON.stringify({
              ok: true,
              result: { requestId: `req-${sendAttempts}`, state: "working" },
            }),
            stderr: "",
            exitCode: 0,
          };
        }
        if (args[0] === "agent" && args[1] === "wait") {
          return {
            stdout: JSON.stringify({ ok: true, result: { status: "done" } }),
            stderr: "",
            exitCode: 0,
          };
        }
        if (args[0] === "agent" && args[1] === "read") {
          return {
            stdout: JSON.stringify({
              ok: true,
              result: { state: "done", entries: [] },
            }),
            stderr: "",
            exitCode: 0,
          };
        }
        throw new Error(`Unexpected call: ${args.join(" ")}`);
      },
    });

    // 1. Explicit ensureOpen wakes before sending, WITHOUT --focus
    await service.sendMessage("dormant-1", "Hello dormant", {
      botName: "Life",
      ensureOpen: true,
    });
    const wake1 = calls.find(
      (c) => c[0] === "bot" && c[1] === "chats" && c[2] === "open",
    );
    expect(wake1).toEqual([
      "bot",
      "chats",
      "open",
      "dormant-1",
      "--bot",
      "Life",
      "--json",
    ]);
    expect(wake1?.includes("--focus")).toBe(false);

    // 2. Fallback retry wakes on chat_unavailable without --focus and retries send
    await service.sendMessage("dormant-2", "Retry wake", {
      botName: "Life",
    });
    const wake2 = calls.find(
      (c) =>
        c[0] === "bot" &&
        c[1] === "chats" &&
        c[2] === "open" &&
        c[3] === "dormant-2",
    );
    expect(wake2).toBeDefined();
    expect(wake2?.includes("--focus")).toBe(false);
    expect(sendAttempts).toBe(3);

    service.dispose();
  });

  test("parseAgentReadResponse preserves full turn tool steps and extracts thinking stageSummary", () => {
    const toolEntries = Array.from({ length: 12 }, (_, idx) => ({
      kind: "tool",
      name: `step_${idx + 1}`,
      state: idx < 11 ? "completed" : "running",
      detail: idx === 11 ? "src/main/orcaBridge.ts" : undefined,
    }));

    const parsed = parseAgentReadResponse("sess-steps", {
      ok: true,
      result: {
        state: "working",
        limited: false,
        entries: [
          { kind: "message", role: "user", text: "Audit all files" },
          {
            kind: "thinking",
            text: "Inspecting bridge handlers and IPC routes\nSecond line ignored",
          },
          ...toolEntries,
          {
            kind: "message",
            role: "assistant",
            text: "Found 2 files to update so far.",
          },
        ],
      },
    });

    expect(parsed.state).toBe("working");
    expect(parsed.activeTools).toHaveLength(12);
    expect(parsed.activeTools[11]).toEqual({
      name: "step_12",
      state: "running",
      detail: "src/main/orcaBridge.ts",
    });
    expect(parsed.stageSummary).toBe(
      "Inspecting bridge handlers and IPC routes",
    );
    expect(parsed.messages).toHaveLength(2);
    expect(parsed.messages[1]?.text).toBe("Found 2 files to update so far.");
  });

  test("saveAttachment & pickImageAttachments validate mime, size, and write safely under attachmentsDir", async () => {
    const dir = await makeTempDir();
    const attachDir = join(dir, "orca-attachments");
    const sampleImgPath = join(dir, "screenshot.webp");
    const sampleBytes = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x01, 0x02]);
    await (
      await import("node:fs/promises")
    ).writeFile(sampleImgPath, sampleBytes);

    const service = new OrcaBridgeService({
      sessionsFilePath: join(dir, "sessions.json"),
      attachmentsDir: attachDir,
      pickImagePaths: async () => [sampleImgPath],
    });

    // MIME & extension helper checks
    expect(resolveOrcaAttachmentExtension("image/png")).toEqual({
      mime: "image/png",
      ext: "png",
    });
    expect(
      resolveOrcaAttachmentExtension("image/jpeg; charset=binary"),
    ).toEqual({ mime: "image/jpeg", ext: "jpg" });
    expect(resolveOrcaAttachmentExtension("", "clip.gif")).toEqual({
      mime: "image/gif",
      ext: "gif",
    });
    expect(resolveOrcaAttachmentExtension("image/svg+xml", "a.svg")).toBeNull();
    expect(resolveOrcaAttachmentExtension("text/plain", "a.txt")).toBeNull();

    // Valid save
    const saved = await service.saveAttachment({
      mime: "image/png",
      bytes: new Uint8Array([137, 80, 78, 71]),
      name: "../../../evil.png",
    });
    expect(saved.path.startsWith(attachDir)).toBe(true);
    expect(saved.filename).not.toContain("..");
    expect(saved.filename.endsWith(".png")).toBe(true);
    expect(saved.previewUrl).toBe(
      `celestite-file://orca-attachment/${encodeURIComponent(saved.filename)}`,
    );
    expect(saved.size).toBe(4);

    // Pick images copies into safe attachmentsDir
    const picked = await service.pickImageAttachments();
    expect(picked).toHaveLength(1);
    expect(picked[0]?.path.startsWith(attachDir)).toBe(true);
    expect(picked[0]?.mime).toBe("image/webp");

    // Reject empty, unsupported, and oversized (>20MB)
    await expect(
      service.saveAttachment({ mime: "image/png", bytes: new Uint8Array(0) }),
    ).rejects.toThrow(/empty/i);
    await expect(
      service.saveAttachment({
        mime: "application/pdf",
        bytes: new Uint8Array([1, 2, 3]),
        name: "doc.pdf",
      }),
    ).rejects.toThrow(/unsupported image format/i);
    await expect(
      service.saveAttachment({
        mime: "image/png",
        bytes: new Uint8Array(20 * 1024 * 1024 + 1),
      }),
    ).rejects.toThrow(/20MB/i);
  });

  test("per-vault pinnedChats persistence, legacy migration, and unpin without re-migrating", async () => {
    const dir = await makeTempDir();
    const sessionsPath = join(dir, "orca-sessions.json");
    const { writeFile, readFile } = await import("node:fs/promises");

    // Seed legacy orca-sessions.json (version 1 without vaultPins)
    await writeFile(
      sessionsPath,
      JSON.stringify({
        version: 1,
        sessions: [
          {
            sessionId: "sess-vault-a-1",
            botName: "Life",
            vaultRoot: "/vault/A",
            title: "Vault & notist",
            createdAt: 1000,
            updatedAt: 2000,
          },
          {
            sessionId: "sess-vault-b-1",
            botName: "运营",
            vaultRoot: "/vault/B",
            title: "首发视频",
            createdAt: 1500,
            updatedAt: 2500,
          },
        ],
        lastSelected: {
          "Life\0/vault/A": "sess-vault-a-1",
        },
      }),
      "utf8",
    );

    const service = new OrcaBridgeService({
      sessionsFilePath: sessionsPath,
      resolveCliCommand: async () => "orca-ide",
      runCli: async () => ({ stdout: '{"ok":true}', stderr: "", exitCode: 0 }),
    });

    // First read migrates Vault A smoothly from lastSelected + sessions
    const migratedA = await service.listPinnedChats("/vault/A");
    expect(migratedA.pinnedChats).toHaveLength(1);
    expect(migratedA.pinnedChats[0]?.botName).toBe("Life");
    expect(migratedA.pinnedChats[0]?.sessionId).toBe("sess-vault-a-1");
    expect(migratedA.pinnedChats[0]?.title).toBe("Vault & notist");
    expect(migratedA.activeChat).toEqual({
      botName: "Life",
      sessionId: "sess-vault-a-1",
    });

    // Adding a second chat from a different bot keeps Vault A isolated from Vault B
    const afterAdd = await service.addPinnedChat("/vault/A", {
      botName: "运营",
      sessionId: "orca_session_id:sess-ops-99",
      title: "首发视频",
    });
    expect(afterAdd.pinnedChats).toHaveLength(2);
    expect(afterAdd.pinnedChats[1]?.sessionId).toBe("sess-ops-99");
    expect(afterAdd.activeChat).toEqual({
      botName: "运营",
      sessionId: "sess-ops-99",
    });

    // Set active back to Life
    const afterSetActive = await service.setActivePinnedChat("/vault/A", {
      botName: "Life",
      sessionId: "sess-vault-a-1",
    });
    expect(afterSetActive.activeChat).toEqual({
      botName: "Life",
      sessionId: "sess-vault-a-1",
    });

    // Unpinning removes only from pinnedChats and advances activeChat to remaining item
    const afterUnpin1 = await service.removePinnedChat(
      "/vault/A",
      "Life",
      "sess-vault-a-1",
    );
    expect(afterUnpin1.pinnedChats).toHaveLength(1);
    expect(afterUnpin1.activeChat).toEqual({
      botName: "运营",
      sessionId: "sess-ops-99",
    });

    // Unpinning the last item leaves empty pinnedChats and does NOT re-migrate legacy data
    const afterUnpin2 = await service.removePinnedChat(
      "/vault/A",
      "运营",
      "sess-ops-99",
    );
    expect(afterUnpin2.pinnedChats).toEqual([]);
    expect(afterUnpin2.activeChat).toBeNull();
    const rereadA = await service.listPinnedChats("/vault/A");
    expect(rereadA.pinnedChats).toEqual([]);
    expect(rereadA.activeChat).toBeNull();

    // Vault B still migrates independently
    const migratedB = await service.listPinnedChats("/vault/B");
    expect(migratedB.pinnedChats).toHaveLength(1);
    expect(migratedB.pinnedChats[0]?.botName).toBe("运营");

    // Brand-new vault C has empty state
    const brandNewC = await service.listPinnedChats("/vault/C");
    expect(brandNewC.pinnedChats).toEqual([]);
    expect(brandNewC.activeChat).toBeNull();

    // Verify stored inside sessionsPath (dataDir), never inside vault folders
    const persisted = JSON.parse(await readFile(sessionsPath, "utf8")) as {
      vaultPins: Record<string, unknown>;
    };
    expect(Object.keys(persisted.vaultPins)).toContain("/vault/A");
    expect(Object.keys(persisted.vaultPins)).toContain("/vault/B");
  });

  test("listAllBotChats fans out across all bots with per-bot fault tolerance", async () => {
    const dir = await makeTempDir();
    const service = new OrcaBridgeService({
      sessionsFilePath: join(dir, "sessions.json"),
      resolveCliCommand: async () => "orca-ide",
      runCli: async (_cmd, args) => {
        if (args[0] === "bot" && args[1] === "list") {
          return {
            stdout: JSON.stringify({
              ok: true,
              result: {
                bots: [
                  { name: "Life", agent: "antigravity" },
                  { name: "BrokenBot", agent: "pi" },
                  { name: "运营", agent: "claude" },
                ],
              },
            }),
            stderr: "",
            exitCode: 0,
          };
        }
        if (args[0] === "bot" && args[1] === "chats") {
          const botIdx = args.indexOf("--bot");
          const bot = botIdx >= 0 ? args[botIdx + 1] : "";
          if (bot === "BrokenBot") {
            return {
              stdout: JSON.stringify({
                ok: false,
                error: { code: "bot_offline", message: "Bot offline" },
              }),
              stderr: "",
              exitCode: 1,
            };
          }
          if (bot === "Life") {
            return {
              stdout: JSON.stringify({
                ok: true,
                result: {
                  chats: [
                    {
                      id: "life-home",
                      title: "Home",
                      lastActivityAt: 1000,
                      home: true,
                      closed: false,
                    },
                    {
                      id: "life-vault",
                      title: "Vault & notist",
                      lastActivityAt: 3000,
                      home: false,
                      closed: false,
                      working: true,
                    },
                    {
                      id: "life-closed",
                      title: "Archived",
                      lastActivityAt: 5000,
                      home: false,
                      closed: true,
                    },
                  ],
                },
              }),
              stderr: "",
              exitCode: 0,
            };
          }
          if (bot === "运营") {
            return {
              stdout: JSON.stringify({
                ok: true,
                result: {
                  chats: [
                    {
                      id: "ops-video",
                      title: "首发视频",
                      lastActivityAt: 2000,
                      home: false,
                      closed: false,
                    },
                  ],
                },
              }),
              stderr: "",
              exitCode: 0,
            };
          }
        }
        return { stdout: '{"ok":true}', stderr: "", exitCode: 0 };
      },
    });

    const all = await service.listAllBotChats();
    expect(all.map((c) => `${c.botName}/${c.title}`)).toEqual([
      "Life/Vault & notist",
      "运营/首发视频",
      "Life/Home",
    ]);
    expect(all[0]?.isWorking).toBe(true);
    expect(all[0]?.sessionId).toBe("life-vault");
    expect(all[2]?.isHome).toBe(true);
  });

  test("listBotWork & extractBotWorkFromResponse parse items and fail gracefully", async () => {
    const parsed = extractBotWorkFromResponse(
      {
        ok: true,
        result: {
          items: [
            {
              id: "w-old",
              title: "Earlier completed job",
              agent: "antigravity",
              state: "completed",
              dispatchId: "ctx_old",
              workspace: "main",
              server: null,
              pr: null,
              startedAt: 1798260735000,
              source: { source: "app", title: "craft-helper" },
            },
            {
              id: "w-active",
              title: "Refactor Orca topbar",
              agent: "antigravity",
              state: "working",
              dispatchId: "ctx_new",
              workspace: "celestite-orca-pins-and-term-paste",
              server: null,
              pr: null,
              startedAt: 1798261519000,
              source: { source: "app", title: "Vault & notist" },
            },
          ],
        },
      },
      "Life",
    );
    expect(parsed).toHaveLength(2);
    expect(parsed[0]?.id).toBe("w-active");
    expect(parsed[0]?.botName).toBe("Life");
    expect(parsed[0]?.workspace).toBe("celestite-orca-pins-and-term-paste");
    expect(parsed[0]?.source?.title).toBe("Vault & notist");
    expect(parsed[1]?.state).toBe("completed");

    const dir = await makeTempDir();
    const failingService = new OrcaBridgeService({
      sessionsFilePath: join(dir, "sessions.json"),
      resolveCliCommand: async () => "orca-ide",
      runCli: async () => ({
        stdout: "",
        stderr: "connection refused",
        exitCode: 1,
      }),
    });
    expect(await failingService.listBotWork("Life")).toEqual([]);
  });

  test("resolves bot home folder selector via worktree ps when bot tools returns bare repo UUID (ranim regression)", async () => {
    expect(isValidBotFolderSelector("folder:8c7f7e17")).toBe(true);
    expect(
      isValidBotFolderSelector("1fe959c9-8d64-4386-848b-ecc98c82edcf"),
    ).toBe(false);
    expect(isValidBotFolderSelector("folder:")).toBe(false);

    // 1. Bare repoId in hostMcpWorkspaceKey must NOT be accepted as a worktree selector
    const toolsParsed = extractBotTargetFromToolsResponse({
      ok: true,
      result: {
        agent: "antigravity",
        own: [],
        hostMcpWorkspaceKey: "1fe959c9-8d64-4386-848b-ecc98c82edcf",
        problems: {},
      },
    });
    expect(toolsParsed.agent).toBe("antigravity");
    expect(toolsParsed.workspace).toBeUndefined();

    // 2. extractBotWorkspaceFromWorktreePsResponse picks botHome folder workspace, ignoring git worktrees
    const psPayload = {
      ok: true,
      result: {
        worktrees: [
          {
            workspaceKind: "git",
            worktreeId:
              "1fe959c9-8d64-4386-848b-ecc98c82edcf::/home/u/workspaces/ranim/feat",
            address: { worktree: "identity:wt2:local:git-1" },
            displayName: "ranim",
            bot: "ranim",
          },
          {
            workspaceKind: "folder-workspace",
            worktreeId: "folder:8c7f7e17-d2d3-468c-9708-c740e5baf3b5",
            displayName: "ranim",
            bot: "ranim",
            botHome: true,
          },
        ],
      },
    };
    expect(extractBotWorkspaceFromWorktreePsResponse(psPayload, "ranim")).toBe(
      "folder:8c7f7e17-d2d3-468c-9708-c740e5baf3b5",
    );

    // 3. End-to-end createSession falls back to worktree ps and launches with folder:<id>
    const dir = await makeTempDir();
    const calls: string[][] = [];
    const service = new OrcaBridgeService({
      sessionsFilePath: join(dir, "sessions.json"),
      resolveCliCommand: async () => "/mock/orca",
      runCli: async (_cmd, args) => {
        calls.push([...args]);
        if (args[0] === "bot" && args[1] === "tools") {
          return {
            stdout: JSON.stringify({
              ok: true,
              result: {
                agent: "antigravity",
                own: [],
                hostMcpWorkspaceKey: "1fe959c9-8d64-4386-848b-ecc98c82edcf",
              },
            }),
            stderr: "",
            exitCode: 0,
          };
        }
        if (args[0] === "worktree" && args[1] === "ps") {
          return {
            stdout: JSON.stringify(psPayload),
            stderr: "",
            exitCode: 0,
          };
        }
        if (args[0] === "agent" && args[1] === "launch") {
          return {
            stdout: JSON.stringify({
              ok: true,
              result: {
                outcome: { kind: "structured", sessionId: "ranim-chat-1" },
              },
            }),
            stderr: "",
            exitCode: 0,
          };
        }
        if (args[0] === "chat" && args[1] === "rename") {
          return {
            stdout: JSON.stringify({ ok: true, result: {} }),
            stderr: "",
            exitCode: 0,
          };
        }
        throw new Error(`Unexpected call: ${args.join(" ")}`);
      },
    });

    const created = await service.createSession(
      "ranim",
      "/vault/ranim",
      "新对话",
    );
    expect(created.sessionId).toBe("ranim-chat-1");
    expect(created.botName).toBe("ranim");
    const launchCall = calls.find((c) => c[0] === "agent" && c[1] === "launch");
    expect(launchCall).toEqual([
      "agent",
      "launch",
      "--agent",
      "antigravity",
      "--worktree",
      "folder:8c7f7e17-d2d3-468c-9708-c740e5baf3b5",
      "--surface",
      "chat",
      "--json",
    ]);
  });

  test("createSession retries once with fresh worktree ps selector on stale selector_not_found", async () => {
    const dir = await makeTempDir();
    const launchWorktrees: string[] = [];
    const service = new OrcaBridgeService({
      sessionsFilePath: join(dir, "sessions.json"),
      resolveCliCommand: async () => "/mock/orca",
      runCli: async (_cmd, args) => {
        if (args[0] === "bot" && args[1] === "tools") {
          return {
            stdout: JSON.stringify({
              ok: true,
              result: {
                agent: "antigravity",
                own: [],
                hostMcpWorkspaceKey: "folder:stale-id",
              },
            }),
            stderr: "",
            exitCode: 0,
          };
        }
        if (args[0] === "agent" && args[1] === "launch") {
          const wt = args[args.indexOf("--worktree") + 1] ?? "";
          launchWorktrees.push(wt);
          if (wt === "folder:stale-id") {
            return {
              stdout: JSON.stringify({
                ok: false,
                error: {
                  code: "selector_not_found",
                  message: "selector_not_found",
                  data: {
                    nextSteps: [
                      'No Orca workspace matched the worktree selector "folder:stale-id".',
                    ],
                  },
                },
              }),
              stderr: "",
              exitCode: 1,
            };
          }
          return {
            stdout: JSON.stringify({
              ok: true,
              result: {
                outcome: { kind: "structured", sessionId: "recovered-1" },
              },
            }),
            stderr: "",
            exitCode: 0,
          };
        }
        if (args[0] === "worktree" && args[1] === "ps") {
          return {
            stdout: JSON.stringify({
              ok: true,
              result: {
                worktrees: [
                  {
                    bot: "Life",
                    botHome: true,
                    displayName: "Life",
                    address: { worktree: "folder:fresh-id" },
                  },
                ],
              },
            }),
            stderr: "",
            exitCode: 0,
          };
        }
        if (args[0] === "chat" && args[1] === "rename") {
          return { stdout: '{"ok":true}', stderr: "", exitCode: 0 };
        }
        throw new Error(`Unexpected call: ${args.join(" ")}`);
      },
    });

    const created = await service.createSession("Life", "/vault/test");
    expect(created.sessionId).toBe("recovered-1");
    expect(launchWorktrees).toEqual(["folder:stale-id", "folder:fresh-id"]);
  });

  test("selector_not_found is classified as cli_error with readable nextStep and remote bots are filtered out by default", () => {
    expect(
      isOrcaChatUnavailableError("selector_not_found", "selector_not_found"),
    ).toBe(false);

    try {
      parseOrcaCliJsonResponse(
        JSON.stringify({
          ok: false,
          error: {
            code: "selector_not_found",
            message: "selector_not_found",
            data: {
              nextSteps: [
                'No Orca workspace matched the worktree selector "1fe959c9".',
              ],
            },
          },
        }),
        "",
        1,
        "agent launch",
      );
      throw new Error("expected throw");
    } catch (err) {
      expect(err).toBeInstanceOf(OrcaBridgeError);
      const bridgeErr = err as InstanceType<typeof OrcaBridgeError>;
      expect(bridgeErr.kind).toBe("cli_error");
      expect(bridgeErr.code).toBe("selector_not_found");
      expect(bridgeErr.message).toContain(
        'No Orca workspace matched the worktree selector "1fe959c9".',
      );
    }

    const botListPayload = {
      ok: true,
      result: {
        bots: [
          { id: "b1", name: "Life", agent: "antigravity" },
          { id: "b2", name: "ranim", agent: "antigravity" },
          {
            id: "b3",
            name: "bot",
            agent: "dsh",
            server: { name: "azurmac-macos", on: "azurmac-macos" },
          },
        ],
      },
    };
    expect(
      extractBotsFromBotListResponse(botListPayload).map((b) => b.name),
    ).toEqual(["Life", "ranim"]);
    expect(
      extractBotsFromBotListResponse(botListPayload, {
        includeRemote: true,
      }).map((b) => ({ name: b.name, host: b.host })),
    ).toEqual([
      { name: "Life", host: undefined },
      { name: "ranim", host: undefined },
      { name: "bot", host: "azurmac-macos" },
    ]);

    // Object-shaped pr field in bot work list
    const workItems = extractBotWorkFromResponse(
      {
        ok: true,
        result: {
          items: [
            {
              id: "w-pr",
              title: "PR task",
              state: "completed",
              startedAt: 1000,
              pr: {
                number: 219,
                url: "https://github.com/AzurIce/ranim/pull/219",
                state: "open",
              },
            },
          ],
        },
      },
      "ranim",
    );
    expect(workItems[0]?.pr).toBe("https://github.com/AzurIce/ranim/pull/219");
  });
});
