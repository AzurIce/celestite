import { afterEach, describe, expect, mock, test } from "bun:test";
import { EventEmitter } from "node:events";
import type { WebContents } from "electron";
import { IPC_CHANNELS } from "../shared/ipc";
import type { TerminalDataEvent, TerminalExitEvent } from "../shared/terminal";

mock.module("electron", () => ({
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle: () => {}, on: () => {} },
}));

const {
  TerminalManager,
  buildTerminalEnv,
  findPtyHostBinary,
  resolvePtyHostBinaryCandidates,
} = await import("./terminal");

function createMockWebContents(id = 1) {
  const emitter = new EventEmitter();
  const dataEvents: TerminalDataEvent[] = [];
  const exitEvents: TerminalExitEvent[] = [];

  const wc = Object.assign(emitter, {
    id,
    isDestroyed: () => false,
    send: (channel: string, payload: unknown) => {
      if (channel === IPC_CHANNELS.TERMINAL_DATA) {
        dataEvents.push(payload as TerminalDataEvent);
      } else if (channel === IPC_CHANNELS.TERMINAL_EXIT) {
        exitEvents.push(payload as TerminalExitEvent);
      }
    },
  }) as unknown as WebContents;

  return { wc, dataEvents, exitEvents };
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 5000,
): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error(`Condition timed out after ${timeoutMs}ms`);
    }
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe("terminal helpers", () => {
  test("buildTerminalEnv strips Electron internal vars and sets terminal defaults", () => {
    const env = buildTerminalEnv({
      PATH: "/usr/bin",
      ELECTRON_RUN_AS_NODE: "1",
      ELECTRON_RENDERER_URL: "http://localhost:5173",
      HOME: "/tmp/home",
    });

    expect(env.PATH).toBe("/usr/bin");
    expect(env.HOME).toBe("/tmp/home");
    expect(env.ELECTRON_RUN_AS_NODE).toBeUndefined();
    expect(env.ELECTRON_RENDERER_URL).toBeUndefined();
    expect(env.TERM).toBe("xterm-256color");
    expect(env.COLORTERM).toBe("truecolor");
    expect(env.TERM_PROGRAM).toBe("Celestite");
  });

  test("resolvePtyHostBinaryCandidates prioritizes explicit env override and CARGO_TARGET_DIR", () => {
    const list = resolvePtyHostBinaryCandidates({
      env: {
        CELESTITE_PTY_HOST_BIN: "/custom/bin/pty-host",
        CARGO_TARGET_DIR: "/cache/cargo-target",
      },
      cwd: "/repo",
      mainDir: "/repo/out/main",
      resourcesPath: "/app/resources",
      platform: "linux",
    });

    expect(list[0]).toBe("/custom/bin/pty-host");
    expect(list).toContain("/app/resources/bin/celestite-pty-host");
    expect(list).toContain("/repo/out/bin/celestite-pty-host");
    expect(list).toContain("/cache/cargo-target/release/celestite-pty-host");
    expect(list).toContain("/cache/cargo-target/debug/celestite-pty-host");
  });
});

describe("TerminalManager + portable-pty sidecar integration", () => {
  let manager: InstanceType<typeof TerminalManager> | null = null;

  afterEach(() => {
    manager?.dispose();
    manager = null;
  });

  test("spawns real PTY, handles TTY/CJK/resize/ack, and reports exit code", async () => {
    expect(findPtyHostBinary()).not.toBeNull();

    manager = new TerminalManager(() => process.cwd());
    const { wc, dataEvents, exitEvents } = createMockWebContents(101);

    const session = await manager.create(wc, {
      shell: "/bin/sh",
      cwd: process.cwd(),
      cols: 80,
      rows: 24,
    });

    expect(session.status).toBe("running");
    expect(session.pid).toBeGreaterThan(0);

    const fullOutput = () => dataEvents.map((e) => e.data).join("");

    // Verify TTY, initial size, and UTF-8/CJK roundtrip
    manager.write(
      101,
      session.id,
      'if [ -t 0 ] && [ -t 1 ]; then echo "TTY=yes"; fi; stty size; echo "CJK=你好世界"\n',
    );

    await waitForCondition(
      () =>
        fullOutput().includes("TTY=yes") &&
        fullOutput().includes("24 80") &&
        fullOutput().includes("CJK=你好世界"),
    );

    // Acknowledge received bytes
    const totalBytes = dataEvents.reduce((sum, e) => sum + e.bytes, 0);
    manager.ack(101, session.id, totalBytes);

    // Resize PTY and verify new dimensions
    manager.resize(101, session.id, 112, 34);
    manager.write(101, session.id, "stty size; exit 42\n");

    await waitForCondition(
      () =>
        fullOutput().includes("34 112") &&
        exitEvents.some((e) => e.sessionId === session.id),
    );

    const exitEv = exitEvents.find((e) => e.sessionId === session.id);
    expect(exitEv?.exitCode).toBe(42);
    expect(manager.list(101)).toHaveLength(0);
  });

  test("kills a running PTY session cleanly", async () => {
    manager = new TerminalManager(() => process.cwd());
    const { wc } = createMockWebContents(202);

    const session = await manager.create(wc, {
      shell: "/bin/sh",
      cwd: process.cwd(),
      cols: 80,
      rows: 24,
    });

    expect(manager.list(202)).toHaveLength(1);
    manager.write(202, session.id, "sleep 30\n");
    await manager.kill(202, session.id);
    expect(manager.list(202)).toHaveLength(0);
  });
});
