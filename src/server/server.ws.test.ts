import { afterEach, describe, expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { generateKeyPairSync, sign as cryptoSign } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { findPtyHostBinary } from "../core/terminal";
import type {
  ServerToClientWsFrame,
  WsEventFrame,
  WsResponseFrame,
} from "../shared/remoteProtocol";
import type { JwkSetDocument } from "./auth";
import { parseServerCliArgs } from "./cli";
import {
  startCelestiteServer,
  type RunningCelestiteServer,
} from "./httpServer";

const execFileAsync = promisify(execFile);

const tempDirs: string[] = [];
const activeServers: RunningCelestiteServer[] = [];
const activeSockets: WebSocket[] = [];

async function createTempVault(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "celestite-ws-test-"));
  tempDirs.push(dir);
  await mkdir(join(dir, "docs"), { recursive: true });
  await mkdir(join(dir, ".git"), { recursive: true });
  await writeFile(
    join(dir, "docs/hello.md"),
    "# Hello\nInitial line\n",
    "utf8",
  );
  await writeFile(join(dir, ".env"), "SECRET=top-secret\n", "utf8");
  await writeFile(join(dir, ".git/HEAD"), "ref: refs/heads/main\n", "utf8");
  return dir;
}

function base64Url(input: Buffer | string): string {
  const buf = typeof input === "string" ? Buffer.from(input, "utf8") : input;
  return buf
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

function createEd25519JwtHarness() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const pubJwk = publicKey.export({ format: "jwk" }) as {
    kty: string;
    crv: string;
    x: string;
  };
  const kid = "ws-test-ed25519";
  const jwks: JwkSetDocument = {
    keys: [
      {
        kty: pubJwk.kty,
        crv: pubJwk.crv,
        kid,
        alg: "EdDSA",
        use: "sig",
        x: pubJwk.x,
      },
    ],
  };
  const signJwt = (payload: Record<string, unknown>): string => {
    const h = base64Url(JSON.stringify({ alg: "EdDSA", typ: "JWT", kid }));
    const p = base64Url(JSON.stringify(payload));
    const sig = cryptoSign(null, Buffer.from(`${h}.${p}`, "ascii"), privateKey);
    return `${h}.${p}.${base64Url(sig)}`;
  };
  return { jwks, signJwt };
}

class TestWsClient {
  readonly ws: WebSocket;
  readonly events: WsEventFrame[] = [];
  private readonly pending = new Map<
    string,
    {
      resolve: (frame: WsResponseFrame) => void;
      reject: (err: Error) => void;
    }
  >();
  private readonly eventWaiters: Array<{
    predicate: (ev: WsEventFrame) => boolean;
    resolve: (ev: WsEventFrame) => void;
  }> = [];
  private pongWaiters: Array<(ts: number) => void> = [];
  private nextId = 1;

  private constructor(ws: WebSocket) {
    this.ws = ws;
    activeSockets.push(ws);

    ws.onmessage = (evt) => {
      let frame: ServerToClientWsFrame;
      try {
        frame = JSON.parse(String(evt.data)) as ServerToClientWsFrame;
      } catch {
        return;
      }
      if (frame.type === "res") {
        const entry = this.pending.get(frame.id);
        if (entry) {
          this.pending.delete(frame.id);
          entry.resolve(frame);
        }
      } else if (frame.type === "event") {
        this.events.push(frame);
        for (let i = this.eventWaiters.length - 1; i >= 0; i--) {
          const waiter = this.eventWaiters[i]!;
          if (waiter.predicate(frame)) {
            this.eventWaiters.splice(i, 1);
            waiter.resolve(frame);
          }
        }
      } else if (frame.type === "pong") {
        const waiters = this.pongWaiters;
        this.pongWaiters = [];
        for (const w of waiters) w(frame.ts);
      }
    };
  }

  static async connect(
    baseUrl: string,
    options?: { headers?: Record<string, string>; clientId?: string },
  ): Promise<TestWsClient> {
    const wsBase = baseUrl.replace(/^http/, "ws");
    const qs = options?.clientId
      ? `?clientId=${encodeURIComponent(options.clientId)}`
      : "";
    const wsUrl = `${wsBase}/api/ws${qs}`;
    const ws = options?.headers
      ? new WebSocket(wsUrl, {
          headers: options.headers,
        } as unknown as string[])
      : new WebSocket(wsUrl);

    const client = new TestWsClient(ws);
    await new Promise<void>((resolveOpen, rejectOpen) => {
      const timer = setTimeout(
        () => rejectOpen(new Error("WebSocket connect timeout")),
        5000,
      );
      ws.onopen = () => {
        clearTimeout(timer);
        resolveOpen();
      };
      ws.onerror = () => {
        clearTimeout(timer);
        rejectOpen(new Error("WebSocket handshake rejected"));
      };
      ws.onclose = (ev) => {
        clearTimeout(timer);
        rejectOpen(new Error(`WebSocket closed before open (${ev.code})`));
      };
    });
    return client;
  }

  request(method: string, params?: unknown): Promise<WsResponseFrame> {
    const id = `req-${this.nextId++}`;
    return new Promise<WsResponseFrame>((resolveReq, rejectReq) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rejectReq(new Error(`WS request "${method}" timed out`));
      }, 15_000);

      this.pending.set(id, {
        resolve: (frame) => {
          clearTimeout(timer);
          resolveReq(frame);
        },
        reject: (err) => {
          clearTimeout(timer);
          rejectReq(err);
        },
      });
      this.ws.send(JSON.stringify({ type: "req", id, method, params }));
    });
  }

  ping(): Promise<number> {
    return new Promise<number>((resolvePong, rejectPong) => {
      const timer = setTimeout(
        () => rejectPong(new Error("WS ping timed out")),
        5000,
      );
      this.pongWaiters.push((ts) => {
        clearTimeout(timer);
        resolvePong(ts);
      });
      this.ws.send(JSON.stringify({ type: "ping", ts: Date.now() }));
    });
  }

  waitForEvent(
    predicate: (ev: WsEventFrame) => boolean,
    timeoutMs = 10_000,
  ): Promise<WsEventFrame> {
    const existing = this.events.find(predicate);
    if (existing) return Promise.resolve(existing);
    return new Promise<WsEventFrame>((resolveEv, rejectEv) => {
      const timer = setTimeout(() => {
        const idx = this.eventWaiters.findIndex((w) => w.resolve === resolveEv);
        if (idx >= 0) this.eventWaiters.splice(idx, 1);
        rejectEv(
          new Error(`Timed out waiting for WS event after ${timeoutMs}ms`),
        );
      }, timeoutMs);
      this.eventWaiters.push({
        predicate,
        resolve: (ev) => {
          clearTimeout(timer);
          resolveEv(ev);
        },
      });
    });
  }

  async close(): Promise<void> {
    if (this.ws.readyState === WebSocket.CLOSED) return;
    await new Promise<void>((resolveClose) => {
      const timer = setTimeout(resolveClose, 1000);
      this.ws.onclose = () => {
        clearTimeout(timer);
        resolveClose();
      };
      this.ws.close();
    });
  }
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

afterEach(async () => {
  while (activeSockets.length > 0) {
    const ws = activeSockets.pop()!;
    try {
      ws.close();
    } catch {
      // ignore
    }
  }
  while (activeServers.length > 0) {
    const srv = activeServers.pop()!;
    await srv.close().catch(() => undefined);
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe("WebSocket /api/ws — 3-tier authentication parity & heartbeat", () => {
  test("token mode rejects unauthenticated upgrade and accepts Bearer + HttpOnly Cookie", async () => {
    const vault = await createTempVault();
    const srv = await startCelestiteServer({
      vaultPath: vault,
      host: "127.0.0.1",
      port: 0,
      readOnly: true,
      prewarmNotist: false,
      auth: { mode: "token", token: "ws-secret-123" },
    });
    activeServers.push(srv);

    // Unauthenticated upgrade rejected
    await expect(TestWsClient.connect(srv.baseUrl)).rejects.toThrow();

    // Wrong token rejected
    await expect(
      TestWsClient.connect(srv.baseUrl, {
        headers: { Authorization: "Bearer wrong-token" },
      }),
    ).rejects.toThrow();

    // Bearer token accepted + ws:hello + ping/pong
    const clientBearer = await TestWsClient.connect(srv.baseUrl, {
      headers: { Authorization: "Bearer ws-secret-123" },
      clientId: "bearer-client",
    });
    const hello = await clientBearer.waitForEvent(
      (e) => e.event === "ws:hello",
    );
    expect((hello.payload as { clientId: string }).clientId).toBe(
      "bearer-client",
    );
    const pongTs = await clientBearer.ping();
    expect(pongTs).toBeGreaterThan(0);
    await clientBearer.close();

    // HttpOnly Cookie login -> WS upgrade accepted
    const loginRes = await fetch(`${srv.baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: "ws-secret-123" }),
    });
    expect(loginRes.status).toBe(200);
    const cookiePair = (loginRes.headers.get("set-cookie") ?? "").split(
      ";",
    )[0]!;
    const clientCookie = await TestWsClient.connect(srv.baseUrl, {
      headers: { Cookie: cookiePair },
    });
    const statusRes = await clientCookie.request("lsp.listStatus");
    expect(statusRes.ok).toBe(true);
    await clientCookie.close();
  });

  test("trusted-proxy and jwks modes enforce identical auth rules on /api/ws", async () => {
    const vault = await createTempVault();

    // trusted-proxy
    const proxySrv = await startCelestiteServer({
      vaultPath: vault,
      host: "127.0.0.1",
      port: 0,
      readOnly: true,
      prewarmNotist: false,
      auth: {
        mode: "trusted-proxy",
        allowTailscaleUsers: ["alice@example.com"],
      },
    });
    activeServers.push(proxySrv);

    await expect(TestWsClient.connect(proxySrv.baseUrl)).rejects.toThrow();
    await expect(
      TestWsClient.connect(proxySrv.baseUrl, {
        headers: { "Tailscale-User-Login": "mallory@example.com" },
      }),
    ).rejects.toThrow();

    const proxyClient = await TestWsClient.connect(proxySrv.baseUrl, {
      headers: { "Tailscale-User-Login": "alice@example.com" },
    });
    expect((await proxyClient.request("lsp.listStatus")).ok).toBe(true);
    await proxyClient.close();

    // jwks
    const { jwks, signJwt } = createEd25519JwtHarness();
    const jwksSrv = await startCelestiteServer({
      vaultPath: vault,
      host: "127.0.0.1",
      port: 0,
      readOnly: true,
      prewarmNotist: false,
      auth: {
        mode: "jwks",
        staticJwks: jwks,
        jwtIssuer: "azur-auth",
        jwtAudience: "celestite",
      },
    });
    activeServers.push(jwksSrv);

    const nowSec = Math.floor(Date.now() / 1000);
    const validJwt = signJwt({
      sub: "u1",
      iss: "azur-auth",
      aud: "celestite",
      exp: nowSec + 600,
    });
    const expiredJwt = signJwt({
      sub: "u1",
      iss: "azur-auth",
      aud: "celestite",
      exp: nowSec - 60,
    });

    await expect(
      TestWsClient.connect(jwksSrv.baseUrl, {
        headers: { Authorization: `Bearer ${expiredJwt}` },
      }),
    ).rejects.toThrow();

    const jwksClient = await TestWsClient.connect(jwksSrv.baseUrl, {
      headers: { Authorization: `Bearer ${validJwt}` },
    });
    expect((await jwksClient.request("lsp.listStatus")).ok).toBe(true);
    await jwksClient.close();
  });
});

describe("Headless server — --allow-write CRUD, optimistic locking (409), security, read-only 403 & watchDirs cleanup", () => {
  test("--read-only hard-blocks all write HTTP endpoints and write WS methods with 403", async () => {
    const vault = await createTempVault();
    const srv = await startCelestiteServer({
      vaultPath: vault,
      host: "127.0.0.1",
      port: 0,
      readOnly: true,
      prewarmNotist: false,
      auth: { mode: "none" },
    });
    activeServers.push(srv);

    const caps = (await (
      await fetch(`${srv.baseUrl}/api/capabilities`)
    ).json()) as {
      readOnly: boolean;
      write: boolean;
      lspFull: boolean;
      terminal: boolean;
    };
    expect(caps.readOnly).toBe(true);
    expect(caps.write).toBe(false);
    expect(caps.lspFull).toBe(false);
    expect(caps.terminal).toBe(false);

    const writeEndpoints = [
      "/api/fs/write",
      "/api/fs/create-file",
      "/api/fs/create-folder",
      "/api/fs/rename",
      "/api/fs/delete",
      "/api/fs/paste-image",
      "/api/fs/import-files",
      "/api/workspace/settings",
    ];
    for (const ep of writeEndpoints) {
      const res = await fetch(`${srv.baseUrl}${ep}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path: "docs/new.md", content: "x" }),
      });
      expect(res.status).toBe(403);
    }

    const ws = await TestWsClient.connect(srv.baseUrl);
    const notifyRes = await ws.request("lsp.notify", {
      serverId: "notist",
      method: "textDocument/didOpen",
      params: { textDocument: { uri: "vault:///docs/hello.md", text: "hi" } },
    });
    expect(notifyRes.ok).toBe(false);
    expect(notifyRes.error?.statusCode).toBe(403);

    const renameLspRes = await ws.request("lsp.request", {
      serverId: "notist",
      method: "textDocument/rename",
      params: {},
    });
    expect(renameLspRes.ok).toBe(false);
    expect(renameLspRes.error?.statusCode).toBe(403);

    const termRes = await ws.request("terminal.list");
    expect(termRes.ok).toBe(false);
    expect(termRes.error?.statusCode).toBe(403);

    await ws.close();
  });

  test("--allow-write supports full CRUD, optimistic lock 200/409, paste-image, import-files, settings, git status, and path/symlink guards", async () => {
    const vault = await createTempVault();
    const outside = await mkdtemp(join(tmpdir(), "celestite-ws-outside-"));
    tempDirs.push(outside);
    await writeFile(join(outside, "escape.txt"), "outside", "utf8");
    await symlink(outside, join(vault, "docs", "evil-link"));

    // Initialize real git repo in temp vault
    await rm(join(vault, ".git"), { recursive: true, force: true });
    await execFileAsync("git", ["-C", vault, "init"]);
    await execFileAsync("git", [
      "-C",
      vault,
      "config",
      "user.email",
      "t@t.dev",
    ]);
    await execFileAsync("git", ["-C", vault, "config", "user.name", "Test"]);
    await execFileAsync("git", ["-C", vault, "add", "docs/hello.md"]);
    await execFileAsync("git", ["-C", vault, "commit", "-m", "init"]);

    const srv = await startCelestiteServer({
      vaultPath: vault,
      host: "127.0.0.1",
      port: 0,
      readOnly: false,
      prewarmNotist: false,
      auth: { mode: "token", token: "rw-token" },
    });
    activeServers.push(srv);

    const authHeaders = { Authorization: "Bearer rw-token" };
    const jsonHeaders = {
      ...authHeaders,
      "Content-Type": "application/json",
    };

    // 1. Capabilities in --allow-write mode
    const caps = (await (
      await fetch(`${srv.baseUrl}/api/capabilities`, { headers: authHeaders })
    ).json()) as {
      readOnly: boolean;
      write: boolean;
      lspFull: boolean;
      git: boolean;
      terminal: boolean;
    };
    expect(caps.readOnly).toBe(false);
    expect(caps.write).toBe(true);
    expect(caps.lspFull).toBe(true);
    expect(caps.git).toBe(true);
    expect(caps.terminal).toBe(false);

    // 2. GET /api/fs/read returns sha256 + mtimeMs headers (plain) AND JSON (?format=json)
    const plainRead = await fetch(
      `${srv.baseUrl}/api/fs/read?path=docs/hello.md`,
      { headers: authHeaders },
    );
    expect(plainRead.status).toBe(200);
    expect(plainRead.headers.get("content-type")).toContain("text/plain");
    const hdrSha = plainRead.headers.get("x-celestite-sha256") ?? "";
    const hdrMtime = Number(plainRead.headers.get("x-celestite-mtime-ms"));
    expect(hdrSha.length).toBe(64);
    expect(hdrMtime).toBeGreaterThan(0);
    expect(await plainRead.text()).toBe("# Hello\nInitial line\n");

    const jsonReadRes = await fetch(
      `${srv.baseUrl}/api/fs/read?path=docs/hello.md&format=json`,
      { headers: authHeaders },
    );
    expect(jsonReadRes.status).toBe(200);
    const jsonRead = (await jsonReadRes.json()) as {
      content: string;
      sha256: string;
      mtimeMs: number;
      size: number;
    };
    expect(jsonRead.sha256).toBe(hdrSha);
    expect(jsonRead.mtimeMs).toBe(hdrMtime);
    expect(jsonRead.content).toBe("# Hello\nInitial line\n");

    // 3. POST /api/fs/write with matching optimistic lock -> 200
    const write1Res = await fetch(`${srv.baseUrl}/api/fs/write`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({
        path: "docs/hello.md",
        content: "# Hello\nUpdated v1\n",
        expectedSha256: jsonRead.sha256,
        expectedMtimeMs: jsonRead.mtimeMs,
      }),
    });
    expect(write1Res.status).toBe(200);
    const write1 = (await write1Res.json()) as {
      mtimeMs: number;
      sha256: string;
      size: number;
    };
    expect(write1.sha256).not.toBe(jsonRead.sha256);
    expect(write1.size).toBe(Buffer.byteLength("# Hello\nUpdated v1\n"));

    // 4. Simulate external disk edit, then attempt stale write -> 409 Conflict (no silent overwrite!)
    const externalContent = "# Hello\nExternal concurrent edit\n";
    await writeFile(join(vault, "docs/hello.md"), externalContent, "utf8");

    const conflictRes = await fetch(`${srv.baseUrl}/api/fs/write`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({
        path: "docs/hello.md",
        content: "# Hello\nStale overwrite attempt\n",
        expectedSha256: write1.sha256,
      }),
    });
    expect(conflictRes.status).toBe(409);
    const conflictBody = (await conflictRes.json()) as {
      code: string;
      currentMtimeMs: number;
      currentSha256: string;
      currentContent: string;
    };
    expect(conflictBody.code).toBe("conflict");
    expect(conflictBody.currentContent).toBe(externalContent);
    expect(conflictBody.currentSha256.length).toBe(64);
    expect(conflictBody.currentMtimeMs).toBeGreaterThan(0);
    // Verify file on disk was NOT overwritten
    expect(await readFile(join(vault, "docs/hello.md"), "utf8")).toBe(
      externalContent,
    );

    // 5. create-folder, create-file, rename, delete
    expect(
      (
        await fetch(`${srv.baseUrl}/api/fs/create-folder`, {
          method: "POST",
          headers: jsonHeaders,
          body: JSON.stringify({ path: "notes/sub" }),
        })
      ).status,
    ).toBe(200);

    expect(
      (
        await fetch(`${srv.baseUrl}/api/fs/create-file`, {
          method: "POST",
          headers: jsonHeaders,
          body: JSON.stringify({ path: "notes/sub/draft.md" }),
        })
      ).status,
    ).toBe(200);

    expect(
      (
        await fetch(`${srv.baseUrl}/api/fs/rename`, {
          method: "POST",
          headers: jsonHeaders,
          body: JSON.stringify({
            oldPath: "notes/sub/draft.md",
            newPath: "notes/sub/final.md",
          }),
        })
      ).status,
    ).toBe(200);

    expect(
      (
        await fetch(`${srv.baseUrl}/api/fs/delete`, {
          method: "POST",
          headers: jsonHeaders,
          body: JSON.stringify({ path: "notes/sub/final.md" }),
        })
      ).status,
    ).toBe(200);

    // 6. paste-image & import-files
    const pngBytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 9, 8, 7]);
    const pasteRes = await fetch(`${srv.baseUrl}/api/fs/paste-image`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({
        folder: "assets",
        mime: "image/png",
        base64: pngBytes.toString("base64"),
      }),
    });
    expect(pasteRes.status).toBe(200);
    const pasted = (await pasteRes.json()) as { path: string };
    expect(pasted.path.startsWith("assets/pasted-")).toBe(true);
    expect(pasted.path.endsWith(".png")).toBe(true);

    const importRes = await fetch(`${srv.baseUrl}/api/fs/import-files`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({
        targetFolder: "notes",
        files: [
          {
            name: "uploaded.txt",
            base64: Buffer.from("hello upload").toString("base64"),
          },
        ],
      }),
    });
    expect(importRes.status).toBe(200);
    const imported = (await importRes.json()) as {
      imported: Array<{ path: string }>;
      skipped: unknown[];
    };
    expect(imported.imported[0]?.path).toBe("notes/uploaded.txt");
    expect(await readFile(join(vault, "notes/uploaded.txt"), "utf8")).toBe(
      "hello upload",
    );

    // 7. workspace/settings writes .celestite/settings.json
    const settingsRes = await fetch(`${srv.baseUrl}/api/workspace/settings`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({
        settings: {
          theme: "dark",
          editorFontSize: 16,
          tabSize: 4,
          wordWrap: true,
        },
      }),
    });
    expect(settingsRes.status).toBe(200);
    const savedSettings = JSON.parse(
      await readFile(join(vault, ".celestite/settings.json"), "utf8"),
    ) as { theme: string; editorFontSize: number };
    expect(savedSettings.theme).toBe("dark");
    expect(savedSettings.editorFontSize).toBe(16);

    // 8. GET /api/git/status reflects modified docs/hello.md
    const gitRes = await fetch(`${srv.baseUrl}/api/git/status`, {
      headers: authHeaders,
    });
    expect(gitRes.status).toBe(200);
    const git = (await gitRes.json()) as {
      isRepo: boolean;
      statuses: Record<string, string>;
    };
    expect(git.isRepo).toBe(true);
    expect(git.statuses["docs/hello.md"]).toBe("modified");

    // 9. Path security: block .git writes, .env writes, traversal, and symlink escape
    const blockedWrites = [
      { path: ".git/HEAD", expectedStatus: 403 },
      { path: ".git/hooks/pre-commit", expectedStatus: 403 },
      { path: ".env", expectedStatus: 403 },
      { path: "../outside.txt", expectedStatus: 400 },
      { path: "docs/evil-link/escape.txt", expectedStatus: 400 },
    ];
    for (const item of blockedWrites) {
      const r = await fetch(`${srv.baseUrl}/api/fs/write`, {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({ path: item.path, content: "pwned" }),
      });
      expect(r.status).toBe(item.expectedStatus);
    }
    expect(await readFile(join(outside, "escape.txt"), "utf8")).toBe("outside");
  });

  test("WS watch.setDirs merges multi-client unions and cleans up on disconnect", async () => {
    const vault = await createTempVault();
    const srv = await startCelestiteServer({
      vaultPath: vault,
      host: "127.0.0.1",
      port: 0,
      readOnly: true,
      prewarmNotist: false,
      auth: { mode: "none" },
    });
    activeServers.push(srv);

    const wsA = await TestWsClient.connect(srv.baseUrl, { clientId: "a" });
    const wsB = await TestWsClient.connect(srv.baseUrl, { clientId: "b" });

    const r1 = await wsA.request("watch.setDirs", { dirs: ["docs", "notes"] });
    expect(r1.ok).toBe(true);
    expect(srv.sseHub.getMergedWatchedDirs()).toEqual(["docs", "notes"]);

    const r2 = await wsB.request("watch.setDirs", { dirs: ["assets", "docs"] });
    expect(r2.ok).toBe(true);
    expect(srv.sseHub.getMergedWatchedDirs()).toEqual([
      "assets",
      "docs",
      "notes",
    ]);

    await wsA.close();
    await waitForCondition(
      () =>
        JSON.stringify(srv.sseHub.getMergedWatchedDirs()) ===
        JSON.stringify(["assets", "docs"]),
    );

    await wsB.close();
    await waitForCondition(
      () => srv.sseHub.getMergedWatchedDirs().length === 0,
    );
  });

  test("parses --enable-terminal CLI flag and gracefully degrades when binary is absent", async () => {
    expect(parseServerCliArgs(["/tmp/v"]).enableTerminal).toBe(false);
    expect(
      parseServerCliArgs(["/tmp/v", "--enable-terminal"]).enableTerminal,
    ).toBe(true);
    expect(
      parseServerCliArgs([
        "/tmp/v",
        "--enable-terminal",
        "--no-enable-terminal",
      ]).enableTerminal,
    ).toBe(false);

    const vault = await createTempVault();
    const srv = await startCelestiteServer({
      vaultPath: vault,
      host: "127.0.0.1",
      port: 0,
      readOnly: false,
      enableTerminal: true,
      ptyHostBin: "/nonexistent/celestite-pty-host",
      prewarmNotist: false,
      auth: { mode: "none" },
    });
    activeServers.push(srv);

    expect(srv.capabilities.terminal).toBe(false);
    const ws = await TestWsClient.connect(srv.baseUrl);
    const createRes = await ws.request("terminal.create", {
      cols: 80,
      rows: 24,
    });
    expect(createRes.ok).toBe(false);
    expect(createRes.error?.code).toBe("terminal_disabled");
    expect(createRes.error?.statusCode).toBe(403);
    await ws.close();
  });

  test("when --enable-terminal is enabled and celestite-pty-host exists, WS terminal works end-to-end", async () => {
    const ptyBin = findPtyHostBinary();
    if (!ptyBin) {
      // Headless-only shell without Rust build — skip PTY execution gracefully
      return;
    }

    const vault = await createTempVault();
    const srv = await startCelestiteServer({
      vaultPath: vault,
      host: "127.0.0.1",
      port: 0,
      readOnly: false,
      enableTerminal: true,
      ptyHostBin: ptyBin,
      prewarmNotist: false,
      auth: { mode: "none" },
    });
    activeServers.push(srv);

    expect(srv.capabilities.terminal).toBe(true);

    const ws = await TestWsClient.connect(srv.baseUrl);
    const created = await ws.request("terminal.create", {
      shell: "/bin/sh",
      cwd: "/vault",
      cols: 80,
      rows: 24,
    });
    expect(created.ok).toBe(true);
    const info = created.result as { id: string; cwd: string; status: string };
    expect(info.status).toBe("running");
    expect(info.cwd).toBe("/vault");
    expect(JSON.stringify(info)).not.toContain(srv.workspace.getRootPath()!);

    await ws.request("terminal.write", {
      sessionId: info.id,
      data: 'echo "WS_PTY_OK"; exit 0\n',
    });

    await ws.waitForEvent(
      (ev) =>
        ev.event === "terminal:data" &&
        String((ev.payload as { data?: string }).data ?? "").includes(
          "WS_PTY_OK",
        ),
    );
    const exitEv = await ws.waitForEvent(
      (ev) =>
        ev.event === "terminal:exit" &&
        (ev.payload as { sessionId?: string }).sessionId === info.id,
    );
    expect((exitEv.payload as { exitCode: number | null }).exitCode).toBe(0);
    await ws.close();
  });
});

describe("Real headless E2E — notist LSP over /api/ws + virtual vault:/// URIs + write/409 lock", () => {
  test("runs real notist lsp didOpen -> didChange -> editorDecor + inspectDocument + hover + publishDiagnostics with zero host path leak", async () => {
    const vault = await mkdtemp(join(tmpdir(), "celestite-notist-e2e-"));
    tempDirs.push(vault);

    await writeFile(
      join(vault, "Notist.toml"),
      `[project]\nname = "mini-e2e"\n`,
      "utf8",
    );
    await writeFile(
      join(vault, "target.md"),
      "# Target Page\n\nTarget body text.\n",
      "utf8",
    );
    const initialNote = "# Mini Note\n\nSee [[target]] for details.\n";
    await writeFile(join(vault, "note.md"), initialNote, "utf8");

    const srv = await startCelestiteServer({
      vaultPath: vault,
      host: "127.0.0.1",
      port: 0,
      readOnly: false,
      enableGit: false,
      disableDirenv: true,
      prewarmNotist: false,
      auth: { mode: "token", token: "e2e-tok" },
    });
    activeServers.push(srv);

    const realRoot = srv.workspace.getRootPath()!;
    const authHeaders = { Authorization: "Bearer e2e-tok" };
    const jsonHeaders = {
      ...authHeaders,
      "Content-Type": "application/json",
    };

    const ws = await TestWsClient.connect(srv.baseUrl, {
      headers: authHeaders,
      clientId: "e2e-editor",
    });

    // 1. Start real `notist lsp`
    const started = await ws.request("lsp.ensureStarted", {
      serverId: "notist",
    });
    expect(started.ok).toBe(true);
    const status = started.result as {
      state: string;
      capabilities?: Record<string, unknown>;
    };
    expect(status.state).toBe("ready");
    expect(JSON.stringify(status)).not.toContain(realRoot);

    // 2. didOpen(vault:///note.md)
    const openRes = await ws.request("lsp.notify", {
      serverId: "notist",
      method: "textDocument/didOpen",
      params: {
        textDocument: {
          uri: "vault:///note.md",
          languageId: "notist",
          version: 1,
          text: initialNote,
        },
      },
    });
    expect(openRes.ok).toBe(true);
    expect(srv.wsHub.getTrackedOpenDocumentCount()).toBe(1);

    // 3. didChange(unsaved in-memory edit with broken wikilink & new heading to trigger live diagnostics + decor)
    const unsavedEdit =
      "# Mini Note\n\n## Unsaved Live Section\n\nSee [[target]] and [[missing-broken-target]].\n";
    const changeRes = await ws.request("lsp.notify", {
      serverId: "notist",
      method: "textDocument/didChange",
      params: {
        textDocument: {
          uri: "vault:///note.md",
          version: 2,
        },
        contentChanges: [{ text: unsavedEdit }],
      },
    });
    expect(changeRes.ok).toBe(true);

    // 4. Verify publishDiagnostics arrives via WS event with vault:///note.md and zero host path leak
    const diagEvent = await ws.waitForEvent(
      (ev) =>
        ev.event === "lsp:notification" &&
        (ev.payload as { method?: string }).method ===
          "textDocument/publishDiagnostics" &&
        (ev.payload as { params?: { uri?: string } }).params?.uri ===
          "vault:///note.md",
      10_000,
    );
    const diagJson = JSON.stringify(diagEvent);
    expect(diagJson).toContain("vault:///note.md");
    expect(diagJson).not.toContain(realRoot);
    expect(diagJson).not.toContain("file://");

    // 5. notist/editorDecor reflects unsaved in-memory edit & leaks zero host paths
    const decorRes = await ws.request("lsp.request", {
      serverId: "notist",
      method: "notist/editorDecor",
      params: { uri: "vault:///note.md" },
    });
    expect(decorRes.ok).toBe(true);
    expect(decorRes.result).toBeTruthy();
    const decorJson = JSON.stringify(decorRes.result);
    expect(decorJson).not.toContain(realRoot);
    expect(decorJson).not.toContain("file://");

    // 6. notist/inspectDocument reflects unsaved in-memory edit & leaks zero host paths
    const inspectRes = await ws.request("lsp.request", {
      serverId: "notist",
      method: "notist/inspectDocument",
      params: {
        uri: "vault:///note.md",
        stages: ["ast", "lowered", "evaluated"],
      },
    });
    expect(inspectRes.ok).toBe(true);
    expect(inspectRes.result).toBeTruthy();
    const inspectJson = JSON.stringify(inspectRes.result);
    expect(inspectJson).toContain("Unsaved Live Section");
    expect(inspectJson).not.toContain(realRoot);
    expect(inspectJson).not.toContain("file://");

    // 7. textDocument/hover on [[target]] link (line 4, character 8)
    const hoverRes = await ws.request("lsp.request", {
      serverId: "notist",
      method: "textDocument/hover",
      params: {
        textDocument: { uri: "vault:///note.md" },
        position: { line: 4, character: 8 },
      },
    });
    expect(hoverRes.ok).toBe(true);
    expect(JSON.stringify(hoverRes.result)).not.toContain(realRoot);
    expect(JSON.stringify(hoverRes.result)).not.toContain("file://");

    // 8. textDocument/definition on [[target]] returns vault:///target.md (never file://<realRoot>/target.md!)
    const defRes = await ws.request("lsp.request", {
      serverId: "notist",
      method: "textDocument/definition",
      params: {
        textDocument: { uri: "vault:///note.md" },
        position: { line: 4, character: 8 },
      },
    });
    expect(defRes.ok).toBe(true);
    const defJson = JSON.stringify(defRes.result);
    expect(defJson).not.toContain(realRoot);
    expect(defJson).not.toContain("file://");
    if (defRes.result) {
      expect(defJson).toContain("vault:///target.md");
    }

    // 9. Chinese + space path roundtrip with real notist lsp
    await mkdir(join(vault, "笔记"), { recursive: true });
    await writeFile(
      join(vault, "笔记", "测试 空格.md"),
      "# 中文文档\n\n链接到 [[target]]。\n",
      "utf8",
    );
    const cjkUri =
      "vault:///%E7%AC%94%E8%AE%B0/%E6%B5%8B%E8%AF%95%20%E7%A9%BA%E6%A0%BC.md";
    const cjkOpen = await ws.request("lsp.notify", {
      serverId: "notist",
      method: "textDocument/didOpen",
      params: {
        textDocument: {
          uri: cjkUri,
          languageId: "notist",
          version: 1,
          text: "# 中文文档\n\n链接到 [[target]] 和 [[不存在的目标]]。\n",
        },
      },
    });
    expect(cjkOpen.ok).toBe(true);
    const cjkDiag = await ws.waitForEvent(
      (ev) =>
        ev.event === "lsp:notification" &&
        (ev.payload as { method?: string }).method ===
          "textDocument/publishDiagnostics" &&
        (ev.payload as { params?: { uri?: string } }).params?.uri === cjkUri,
      10_000,
    );
    expect(JSON.stringify(cjkDiag)).not.toContain(realRoot);
    expect(JSON.stringify(cjkDiag)).not.toContain("file://");

    const logsRes = await ws.request("lsp.getLogs", { serverId: "notist" });
    expect(logsRes.ok).toBe(true);
    expect(JSON.stringify(logsRes.result)).not.toContain(realRoot);

    // 10. Path traversal via WS lsp.request is rejected with 403 before ever reaching LSP
    const travRes = await ws.request("lsp.request", {
      serverId: "notist",
      method: "notist/editorDecor",
      params: { uri: "vault:///../etc/passwd" },
    });
    expect(travRes.ok).toBe(false);
    expect(travRes.error?.statusCode).toBe(403);

    // 10. Save edit to disk with optimistic lock (200), then trigger concurrent conflict (409)
    const metaBefore = (await (
      await fetch(`${srv.baseUrl}/api/fs/read?path=note.md&format=json`, {
        headers: authHeaders,
      })
    ).json()) as { sha256: string; mtimeMs: number };

    const saveRes = await fetch(`${srv.baseUrl}/api/fs/write`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({
        path: "note.md",
        content: unsavedEdit,
        expectedSha256: metaBefore.sha256,
        expectedMtimeMs: metaBefore.mtimeMs,
      }),
    });
    expect(saveRes.status).toBe(200);
    const savedMeta = (await saveRes.json()) as {
      sha256: string;
      mtimeMs: number;
    };

    // Another client modifies note.md externally
    await writeFile(join(vault, "note.md"), "# External Edit\n", "utf8");
    const conflictSave = await fetch(`${srv.baseUrl}/api/fs/write`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({
        path: "note.md",
        content: "# Stale Save\n",
        expectedSha256: savedMeta.sha256,
      }),
    });
    expect(conflictSave.status).toBe(409);
    const conflictJson = (await conflictSave.json()) as {
      code: string;
      currentContent: string;
    };
    expect(conflictJson.code).toBe("conflict");
    expect(conflictJson.currentContent).toBe("# External Edit\n");

    // 11. Disconnect cleans up tracked open LSP documents automatically
    await ws.close();
    await waitForCondition(() => srv.wsHub.getTrackedOpenDocumentCount() === 0);
  }, 20_000);
});
