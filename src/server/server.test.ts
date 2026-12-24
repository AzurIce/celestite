import { afterEach, describe, expect, test } from "bun:test";
import { generateKeyPairSync, sign as cryptoSign } from "node:crypto";
import { createServer, type Server } from "node:http";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ServerAuthManager, type JwkSetDocument } from "./auth";
import {
  scrubHostPathsFromPayload,
  startCelestiteServer,
  type RunningCelestiteServer,
} from "./httpServer";
import { SseHub } from "./sseHub";

const tempDirs: string[] = [];
const activeServers: Array<{ close: () => Promise<void> }> = [];

async function createTempVault(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "celestite-server-test-"));
  tempDirs.push(dir);
  await mkdir(join(dir, "docs"), { recursive: true });
  await mkdir(join(dir, ".git"), { recursive: true });
  await writeFile(join(dir, "docs/hello.md"), "# Hello\nSearchableNeedle123\n");
  await writeFile(join(dir, "docs/data.txt"), "0123456789abcdefghij");
  await writeFile(join(dir, ".env"), "SECRET=super-secret-value\n");
  await writeFile(join(dir, ".git/HEAD"), "ref: refs/heads/main\n");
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

function createEd25519KeypairAndJwt() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const pubJwk = publicKey.export({ format: "jwk" }) as {
    kty: string;
    crv: string;
    x: string;
  };
  const kid = "test-ed25519-key-1";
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

  const signJwt = (
    payload: Record<string, unknown>,
    headerOverrides: Record<string, unknown> = {},
  ): string => {
    const header = { alg: "EdDSA", typ: "JWT", kid, ...headerOverrides };
    const h = base64Url(JSON.stringify(header));
    const p = base64Url(JSON.stringify(payload));
    const sig = cryptoSign(null, Buffer.from(`${h}.${p}`, "ascii"), privateKey);
    return `${h}.${p}.${base64Url(sig)}`;
  };

  return { jwks, signJwt };
}

afterEach(async () => {
  while (activeServers.length > 0) {
    const srv = activeServers.pop()!;
    await srv.close().catch(() => undefined);
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe("Headless server — token auth, cookie exchange, read-only & sensitive path guards", () => {
  test("enforces Bearer token, cookie login/logout, one-time exchange link, read-only 403, Range 206, and .git/.env blocking", async () => {
    const vault = await createTempVault();
    const srv: RunningCelestiteServer = await startCelestiteServer({
      vaultPath: vault,
      host: "127.0.0.1",
      port: 0,
      readOnly: true,
      enableGit: false,
      prewarmNotist: false,
      auth: { mode: "token", token: "my-secret-token-xyz" },
    });
    activeServers.push(srv);

    // 1. Public health & unauthenticated checks
    const health = await fetch(`${srv.baseUrl}/api/health`);
    expect(health.status).toBe(200);
    const healthJson = (await health.json()) as {
      ok: boolean;
      runtime: string;
      bun: string | null;
    };
    expect(healthJson.ok).toBe(true);
    expect(healthJson.runtime).toBe("bun");
    expect(typeof healthJson.bun).toBe("string");

    const unauthApi = await fetch(`${srv.baseUrl}/api/workspace`);
    expect(unauthApi.status).toBe(401);

    const unauthHtml = await fetch(`${srv.baseUrl}/`, {
      headers: { Accept: "text/html" },
    });
    expect(unauthHtml.status).toBe(401);
    expect(await unauthHtml.text()).toContain("Sign in to access this vault");

    // 2. Bearer token access & sanitized workspace (no host path leak)
    const authHeaders = { Authorization: "Bearer my-secret-token-xyz" };
    const wsRes = await fetch(`${srv.baseUrl}/api/workspace`, {
      headers: authHeaders,
    });
    expect(wsRes.status).toBe(200);
    const wsJson = (await wsRes.json()) as {
      workspace: { rootPath: string; entries: Array<{ name: string }> };
    };
    expect(wsJson.workspace.rootPath).toBe("/vault");
    expect(JSON.stringify(wsJson)).not.toContain(vault);
    expect(wsJson.workspace.entries.map((e) => e.name)).toEqual(["docs"]);

    // 3. POST /api/auth/login -> HttpOnly SameSite=Lax cookie -> authenticated -> logout
    const badLogin = await fetch(`${srv.baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: "wrong-token" }),
    });
    expect(badLogin.status).toBe(401);

    const goodLogin = await fetch(`${srv.baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: "my-secret-token-xyz" }),
    });
    expect(goodLogin.status).toBe(200);
    const setCookie = goodLogin.headers.get("set-cookie") ?? "";
    expect(setCookie).toContain("celestite_session=");
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("SameSite=Lax");
    const cookiePair = setCookie.split(";")[0]!;

    const cookieCaps = await fetch(`${srv.baseUrl}/api/capabilities`, {
      headers: { Cookie: cookiePair },
    });
    expect(cookieCaps.status).toBe(200);
    const caps = (await cookieCaps.json()) as {
      mode: string;
      readOnly: boolean;
      write: boolean;
      search: boolean;
    };
    expect(caps.mode).toBe("web");
    expect(caps.readOnly).toBe(true);
    expect(caps.write).toBe(false);
    expect(caps.search).toBe(true);

    // 4. One-time /auth/exchange?code=... sets cookie, 302s to /, and cannot be replayed
    const code = srv.auth.issueExchangeCode();
    const exch1 = await fetch(`${srv.baseUrl}/auth/exchange?code=${code}`, {
      redirect: "manual",
    });
    expect(exch1.status).toBe(302);
    expect(exch1.headers.get("location")).toBe("/");
    const exchCookie = (exch1.headers.get("set-cookie") ?? "").split(";")[0]!;
    expect(exchCookie).toContain("celestite_session=");

    const exchCheck = await fetch(`${srv.baseUrl}/api/auth/status`, {
      headers: { Cookie: exchCookie },
    });
    expect((await exchCheck.json()).authenticated).toBe(true);

    const exchReplay = await fetch(
      `${srv.baseUrl}/auth/exchange?code=${code}`,
      { redirect: "manual" },
    );
    expect(exchReplay.status).toBe(401);

    // 5. Hard read-only 403 interception
    for (const [method, path] of [
      ["POST", "/api/fs/write"],
      ["POST", "/api/fs/create"],
      ["DELETE", "/api/fs/delete"],
      ["POST", "/api/workspace/settings"],
    ] as const) {
      const writeRes = await fetch(`${srv.baseUrl}${path}`, {
        method,
        headers: { ...authHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({ path: "docs/new.md", content: "hack" }),
      });
      expect(writeRes.status).toBe(403);
    }

    // Read-only LSP whitelist blocks write/rename LSP methods
    const blockedLsp = await fetch(`${srv.baseUrl}/api/lsp/request`, {
      method: "POST",
      headers: { ...authHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({
        serverId: "notist",
        method: "textDocument/rename",
        params: {},
      }),
    });
    expect(blockedLsp.status).toBe(403);

    // 6. Sensitive .git and .env blocking across fs/read, fs/stat, and /api/files/*
    for (const badUrl of [
      "/api/fs/read?path=.env",
      "/api/fs/read?path=.git/HEAD",
      "/api/fs/stat?path=.env",
      "/api/files/.env",
      "/api/files/.git/HEAD",
    ]) {
      const r = await fetch(`${srv.baseUrl}${badUrl}`, {
        headers: authHeaders,
      });
      expect(r.status).toBe(403);
    }

    // 7. Search, file index, and 206 Range streaming
    const indexRes = await fetch(`${srv.baseUrl}/api/fs/index`, {
      headers: authHeaders,
    });
    expect(indexRes.status).toBe(200);
    expect(await indexRes.json()).toEqual(["docs/data.txt", "docs/hello.md"]);

    const searchRes = await fetch(
      `${srv.baseUrl}/api/search?q=SearchableNeedle123`,
      { headers: authHeaders },
    );
    expect(searchRes.status).toBe(200);
    const searchJson = (await searchRes.json()) as {
      matches: Array<{ path: string; line: number }>;
    };
    expect(searchJson.matches.length).toBe(1);
    expect(searchJson.matches[0]?.path).toBe("docs/hello.md");

    const rangeRes = await fetch(`${srv.baseUrl}/api/files/docs/data.txt`, {
      headers: { ...authHeaders, Range: "bytes=4-9" },
    });
    expect(rangeRes.status).toBe(206);
    expect(rangeRes.headers.get("content-range")).toBe("bytes 4-9/20");
    expect(await rangeRes.text()).toBe("456789");
  });
});

describe("Headless server — trusted-proxy & Ed25519 JWKS authentication", () => {
  test("trusted-proxy rejects non-loopback bind without trustedProxyIps and validates Tailscale-User-Login", async () => {
    expect(
      () =>
        new ServerAuthManager({
          mode: "trusted-proxy",
          host: "0.0.0.0",
          allowTailscaleUsers: ["alice@example.com"],
        }),
    ).toThrow(/loopback/i);

    const vault = await createTempVault();
    const srv = await startCelestiteServer({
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
    activeServers.push(srv);

    const noHeader = await fetch(`${srv.baseUrl}/api/capabilities`);
    expect(noHeader.status).toBe(401);

    const wrongUser = await fetch(`${srv.baseUrl}/api/capabilities`, {
      headers: { "Tailscale-User-Login": "bob@example.com" },
    });
    expect(wrongUser.status).toBe(403);

    const okUser = await fetch(`${srv.baseUrl}/api/capabilities`, {
      headers: { "tailscale-user-login": "Alice@Example.com" },
    });
    expect(okUser.status).toBe(200);
  });

  test("jwks mode fetches Ed25519 JWKS over HTTP and verifies real EdDSA JWTs (iss/aud/exp/sig)", async () => {
    const { jwks, signJwt } = createEd25519KeypairAndJwt();

    // Spin up a real local mock authd JWKS endpoint
    const jwksServer: Server = createServer((req, res) => {
      if (req.url === "/.well-known/jwks.json") {
        const payload = JSON.stringify(jwks);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(payload);
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) =>
      jwksServer.listen(0, "127.0.0.1", () => resolve()),
    );
    activeServers.push({
      close: () =>
        new Promise<void>((resolve) => jwksServer.close(() => resolve())),
    });
    const jwksAddr = jwksServer.address();
    const jwksPort =
      jwksAddr && typeof jwksAddr === "object" ? jwksAddr.port : 0;
    const jwksUrl = `http://127.0.0.1:${jwksPort}/.well-known/jwks.json`;

    const vault = await createTempVault();
    const srv = await startCelestiteServer({
      vaultPath: vault,
      host: "127.0.0.1",
      port: 0,
      readOnly: true,
      prewarmNotist: false,
      auth: {
        mode: "jwks",
        jwksUrl,
        jwtIssuer: "azur-auth",
        jwtAudience: "celestite",
      },
    });
    activeServers.push(srv);

    const nowSec = Math.floor(Date.now() / 1000);
    const validJwt = signJwt({
      sub: "user-123",
      handle: "alice",
      display_name: "Alice",
      role: "admin",
      iss: "azur-auth",
      aud: ["graphe", "celestite"],
      iat: nowSec,
      exp: nowSec + 600,
    });

    const okRes = await fetch(`${srv.baseUrl}/api/auth/status`, {
      headers: { Authorization: `Bearer ${validJwt}` },
    });
    expect(okRes.status).toBe(200);
    const statusJson = (await okRes.json()) as {
      authenticated: boolean;
      user?: { subject: string; displayName?: string };
    };
    expect(statusJson.authenticated).toBe(true);
    expect(statusJson.user?.subject).toBe("alice");

    // Cookie exchange via /api/auth/login also works with valid JWT
    const cookieLogin = await fetch(`${srv.baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: validJwt }),
    });
    expect(cookieLogin.status).toBe(200);
    const cookiePair = (cookieLogin.headers.get("set-cookie") ?? "").split(
      ";",
    )[0]!;
    const withCookie = await fetch(`${srv.baseUrl}/api/capabilities`, {
      headers: { Cookie: cookiePair },
    });
    expect(withCookie.status).toBe(200);

    // Expired JWT rejected
    const expiredJwt = signJwt({
      sub: "user-123",
      iss: "azur-auth",
      aud: "celestite",
      exp: nowSec - 120,
    });
    expect(
      (
        await fetch(`${srv.baseUrl}/api/capabilities`, {
          headers: { Authorization: `Bearer ${expiredJwt}` },
        })
      ).status,
    ).toBe(401);

    // Wrong issuer rejected
    const wrongIssJwt = signJwt({
      sub: "user-123",
      iss: "other-issuer",
      aud: "celestite",
      exp: nowSec + 600,
    });
    expect(
      (
        await fetch(`${srv.baseUrl}/api/capabilities`, {
          headers: { Authorization: `Bearer ${wrongIssJwt}` },
        })
      ).status,
    ).toBe(401);

    // Wrong audience rejected
    const wrongAudJwt = signJwt({
      sub: "user-123",
      iss: "azur-auth",
      aud: "other-app",
      exp: nowSec + 600,
    });
    expect(
      (
        await fetch(`${srv.baseUrl}/api/capabilities`, {
          headers: { Authorization: `Bearer ${wrongAudJwt}` },
        })
      ).status,
    ).toBe(401);

    // Tampered signature rejected
    const tampered = `${validJwt.slice(0, -4)}AAAA`;
    expect(
      (
        await fetch(`${srv.baseUrl}/api/capabilities`, {
          headers: { Authorization: `Bearer ${tampered}` },
        })
      ).status,
    ).toBe(401);
  });
});

describe("SseHub multi-client watched dirs union & live SSE events", () => {
  test("maintains per-client watched dir union without overwriting other clients", async () => {
    const snapshots: string[][] = [];
    const hub = new SseHub({
      onMergedWatchedDirsChanged: (merged) => {
        snapshots.push(merged);
      },
      heartbeatMs: 60_000,
    });
    try {
      await hub.setClientWatchedDirs("client-a", ["notes", "docs/sub"]);
      await hub.setClientWatchedDirs("client-b", ["projects", "notes"]);
      expect(hub.getMergedWatchedDirs()).toEqual([
        "docs/sub",
        "notes",
        "projects",
      ]);

      await hub.setClientWatchedDirs("client-a", ["archive"]);
      expect(hub.getMergedWatchedDirs()).toEqual([
        "archive",
        "notes",
        "projects",
      ]);

      await hub.removeClientWatchedDirs("client-b");
      expect(hub.getMergedWatchedDirs()).toEqual(["archive"]);
      expect(snapshots.length).toBe(4);
    } finally {
      hub.dispose();
    }
  });

  test("scrubHostPathsFromPayload strips real root paths and file:// URIs", () => {
    const scrubbed = scrubHostPathsFromPayload(
      {
        uri: "file:///home/user/Vault/notes/hello%20world.not",
        nested: [{ path: "/home/user/Vault/notes/a.not" }],
      },
      "/home/user/Vault",
      "relPath",
    ) as { uri: string; nested: Array<{ path: string }> };

    expect(scrubbed.uri).toBe("notes/hello world.not");
    expect(scrubbed.nested[0]?.path).toBe("notes/a.not");
    expect(JSON.stringify(scrubbed)).not.toContain("/home/user/Vault");
  });

  test("GET /api/events streams workspace:changed events over SSE", async () => {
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

    const controller = new AbortController();
    const res = await fetch(`${srv.baseUrl}/api/events?clientId=sse-test-1`, {
      signal: controller.signal,
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");

    const reader = res.body!.getReader();
    const decoder = new TextDecoder();

    // Read initial connected comment
    const first = await reader.read();
    expect(decoder.decode(first.value)).toContain("connected");

    // Broadcast an event and verify it arrives on the stream
    srv.sseHub.broadcastWorkspaceChanged({
      changes: [{ path: "docs/hello.md", kind: "changed" }],
      hasUnknownChanges: false,
    });

    const second = await reader.read();
    const text = decoder.decode(second.value);
    expect(text).toContain("event: workspace:changed");
    expect(text).toContain("docs/hello.md");

    controller.abort();
    reader.releaseLock();
  });

  test("serves PWA manifest.webmanifest and sw.js with proper MIME types, no-cache, and strict SW exclusion rules", async () => {
    const vault = await createTempVault();
    const webDir = await mkdtemp(join(tmpdir(), "celestite-pwa-web-"));
    tempDirs.push(webDir);
    await writeFile(join(webDir, "index.html"), "<!doctype html><div id=root>");
    const manifestSrc = await Bun.file(
      join(process.cwd(), "src/renderer/public/manifest.webmanifest"),
    ).text();
    const swSrc = await Bun.file(
      join(process.cwd(), "src/renderer/public/sw.js"),
    ).text();
    await writeFile(join(webDir, "manifest.webmanifest"), manifestSrc);
    await writeFile(join(webDir, "sw.js"), swSrc);

    const srv = await startCelestiteServer({
      vaultPath: vault,
      webRoot: webDir,
      host: "127.0.0.1",
      port: 0,
      readOnly: true,
      prewarmNotist: false,
      auth: { mode: "none" },
    });
    activeServers.push(srv);

    const manifestRes = await fetch(`${srv.baseUrl}/manifest.webmanifest`);
    expect(manifestRes.status).toBe(200);
    expect(manifestRes.headers.get("content-type")).toContain(
      "application/manifest+json",
    );
    expect(manifestRes.headers.get("cache-control")).toBe("no-cache");
    const manifest = (await manifestRes.json()) as {
      display: string;
      icons: unknown[];
    };
    expect(manifest.display).toBe("standalone");
    expect(manifest.icons.length).toBeGreaterThanOrEqual(2);

    const swRes = await fetch(`${srv.baseUrl}/sw.js`);
    expect(swRes.status).toBe(200);
    expect(swRes.headers.get("content-type")).toContain("text/javascript");
    expect(swRes.headers.get("cache-control")).toBe("no-cache");
    expect(swRes.headers.get("service-worker-allowed")).toBe("/");
    const swText = await swRes.text();
    expect(swText).toContain("/api/events");
    expect(swText).toContain("/api/auth/");
    expect(swText).toContain("CLEAR_CACHES");
    expect(swText).toContain("X-Celestite-Offline-Cache");
  });
});
