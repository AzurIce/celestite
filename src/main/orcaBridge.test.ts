import { afterEach, describe, expect, mock, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { OrcaTurnUpdateEvent } from "../shared/orca";

mock.module("electron", () => ({
  app: { getPath: () => tmpdir() },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle: () => {} },
}));

const {
  CELESTITE_MCP_TOOL_NAME,
  extractBotTargetFromToolsResponse,
  extractSessionIdFromLaunchResponse,
  isInternalOrcaMessage,
  isOrcaChatUnavailableError,
  normalizeOrcaSessionId,
  OrcaBridgeError,
  OrcaBridgeService,
  parseAgentReadResponse,
  parseOrcaCliJsonResponse,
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
            detail: "node /opt/celestite-mcp-bridge.mjs",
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
  test("getStatus prefers Life bot and resolveBot falls back to bot list + worktree ps", async () => {
    const dir = await makeTempDir();
    const calls: string[][] = [];

    const service = new OrcaBridgeService({
      sessionsFilePath: join(dir, "sessions.json"),
      resolveCliCommand: async () => "/mock/orca-ide",
      bridgeCommand: "node /mock/celestite-mcp-bridge.mjs",
      runCli: async (_cmd, args) => {
        calls.push([...args]);
        if (args[0] === "status") {
          return {
            stdout: JSON.stringify({ ok: true, result: { running: true } }),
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
    expect(status.running).toBe(true);
    expect(status.defaultBot).toBe("Life");
    expect(status.bots).toHaveLength(2);

    const resolved = await service.resolveBot("Life");
    expect(resolved.agent).toBe("antigravity");
    expect(resolved.workspace).toBe("folder:life-ws-1");
    expect(resolved.mcpRegistered).toBe(false);
    expect(calls.some((c) => c[0] === "worktree" && c[1] === "ps")).toBe(true);
  });

  test("persists sessions per (botName, vaultRoot), sends with --now, polls and finishes via agent read", async () => {
    const dir = await makeTempDir();
    const events: OrcaTurnUpdateEvent[] = [];
    const cliCalls: string[][] = [];
    let readCount = 0;

    const service = new OrcaBridgeService({
      sessionsFilePath: join(dir, "sessions.json"),
      resolveCliCommand: async () => "/mock/orca-ide",
      bridgeCommand: "node /mock/celestite-mcp-bridge.mjs",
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
      bridgeCommand: "node /mock/celestite-mcp-bridge.mjs",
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

    const removed = await service.unregisterMcpBridge("Life");
    expect(removed.registered).toBe(false);
    expect(calls.some((c) => c[2] === "rm")).toBe(true);
  });
});
