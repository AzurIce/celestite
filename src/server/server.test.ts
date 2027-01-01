import { afterEach, describe, expect, test } from "bun:test";
import { generateKeyPairSync, sign as cryptoSign } from "node:crypto";
import { createServer, type Server } from "node:http";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ServerAuthManager, type JwkSetDocument } from "./auth";
import { parseServerCliArgs } from "./cli";
import {
  DEFAULT_HTTP_ATTACHMENT_URL_PREFIX,
  OrcaBridgeService,
} from "../core/orcaBridge";
import { OrcaCardStore } from "../core/orcaCardStore";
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
    await mkdir(join(vault, ".hidden"), { recursive: true });
    await writeFile(
      join(vault, ".hidden/secret-note.md"),
      "HiddenNeedle456 cat category\n",
    );

    const indexRes = await fetch(`${srv.baseUrl}/api/fs/index`, {
      headers: authHeaders,
    });
    expect(indexRes.status).toBe(200);
    expect(await indexRes.json()).toEqual(["docs/data.txt", "docs/hello.md"]);

    const indexHiddenRes = await fetch(
      `${srv.baseUrl}/api/fs/index?includeHidden=1`,
      { headers: authHeaders },
    );
    expect(indexHiddenRes.status).toBe(200);
    expect(await indexHiddenRes.json()).toContain(".hidden/secret-note.md");

    const searchRes = await fetch(
      `${srv.baseUrl}/api/search?q=SearchableNeedle123`,
      { headers: authHeaders },
    );
    expect(searchRes.status).toBe(200);
    const searchJson = (await searchRes.json()) as {
      matches: Array<{ path: string; line: number }>;
      fileCount: number;
    };
    expect(searchJson.matches.length).toBe(1);
    expect(searchJson.fileCount).toBe(1);
    expect(searchJson.matches[0]?.path).toBe("docs/hello.md");

    const hiddenSearchRes = await fetch(
      `${srv.baseUrl}/api/search?q=HiddenNeedle456&includeHidden=1`,
      { headers: authHeaders },
    );
    expect(hiddenSearchRes.status).toBe(200);
    const hiddenSearchJson = (await hiddenSearchRes.json()) as {
      matches: Array<{ path: string }>;
    };
    expect(hiddenSearchJson.matches.map((m) => m.path)).toEqual([
      ".hidden/secret-note.md",
    ]);

    const wordSearchRes = await fetch(
      `${srv.baseUrl}/api/search?q=cat&includeHidden=1&wholeWord=1`,
      { headers: authHeaders },
    );
    expect(wordSearchRes.status).toBe(200);
    const wordSearchJson = (await wordSearchRes.json()) as {
      matches: Array<{ path: string }>;
    };
    expect(wordSearchJson.matches.length).toBe(1);

    const invalidRxRes = await fetch(
      `${srv.baseUrl}/api/search?q=${encodeURIComponent("[bad")}&regex=1`,
      { headers: authHeaders },
    );
    expect(invalidRxRes.status).toBe(200);
    const invalidRxJson = (await invalidRxRes.json()) as {
      invalidRegex?: string;
      matches: unknown[];
    };
    expect(typeof invalidRxJson.invalidRegex).toBe("string");
    expect(invalidRxJson.matches).toEqual([]);

    const rangeRes = await fetch(`${srv.baseUrl}/api/files/docs/data.txt`, {
      headers: { ...authHeaders, Range: "bytes=4-9" },
    });
    expect(rangeRes.status).toBe(206);
    expect(rangeRes.headers.get("content-range")).toBe("bytes 4-9/20");
    expect(await rangeRes.text()).toBe("456789");

    // 8. /api/files/*.mp4 serves video/mp4 with 206 Range + auth enforcement, and CSP media-src permits https/http/self/blob
    const mp4Bytes = Buffer.from("00000018ftypmp4200000000mp42isom", "ascii");
    await writeFile(join(vault, "docs", "clip.mp4"), mp4Bytes);

    const unauthMp4 = await fetch(`${srv.baseUrl}/api/files/docs/clip.mp4`);
    expect(unauthMp4.status).toBe(401);

    const mp4RangeRes = await fetch(`${srv.baseUrl}/api/files/docs/clip.mp4`, {
      headers: { ...authHeaders, Range: "bytes=0-11" },
    });
    expect(mp4RangeRes.status).toBe(206);
    expect(mp4RangeRes.headers.get("content-type")).toBe("video/mp4");
    expect(mp4RangeRes.headers.get("accept-ranges")).toBe("bytes");
    expect(mp4RangeRes.headers.get("content-range")).toBe(
      `bytes 0-11/${mp4Bytes.length}`,
    );
    expect(Buffer.from(await mp4RangeRes.arrayBuffer()).toString("ascii")).toBe(
      "00000018ftyp",
    );

    const loginHtmlRes = await fetch(`${srv.baseUrl}/`, {
      headers: { Accept: "text/html" },
    });
    const csp = loginHtmlRes.headers.get("content-security-policy") ?? "";
    expect(csp).toContain("media-src 'self' https: http: blob:");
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

    // Broadcast git:changed and verify it also arrives on SSE
    srv.sseHub.broadcastGitChanged();
    const third = await reader.read();
    const gitText = decoder.decode(third.value);
    expect(gitText).toContain("event: git:changed");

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
    expect(swText).toContain('CACHE_VERSION = "v2"');
    // Unhashed /notist-wasm/ must never be blindly cache-first cached by sw.js
    const staticFnMatch = swText.match(
      /function isStaticAssetPath[\s\S]*?\n\}/,
    );
    expect(staticFnMatch?.[0]).not.toContain("/notist-wasm/");
    const neverFnMatch = swText.match(/function isNeverCachedPath[\s\S]*?\n\}/);
    expect(neverFnMatch?.[0]).toContain("/notist-wasm/");

    // Unhashed /notist-wasm/* must NOT be served with immutable Cache-Control
    const wasmDir = join(webDir, "notist-wasm");
    await mkdir(wasmDir, { recursive: true });
    await writeFile(
      join(wasmDir, "notist_html_wasm_bg.wasm"),
      new Uint8Array([0x00, 0x61, 0x73, 0x6d]),
    );
    const wasmRes = await fetch(
      `${srv.baseUrl}/notist-wasm/notist_html_wasm_bg.wasm`,
    );
    expect(wasmRes.status).toBe(200);
    expect(wasmRes.headers.get("content-type")).toBe("application/wasm");
    expect(wasmRes.headers.get("cache-control")).toBe("no-cache");

    // Content-hashed /assets/* stays immutable
    const assetsDir = join(webDir, "assets");
    await mkdir(assetsDir, { recursive: true });
    await writeFile(
      join(assetsDir, "notist_html_wasm_bg-deadbeef.wasm"),
      new Uint8Array([0x00, 0x61, 0x73, 0x6d]),
    );
    const hashedWasmRes = await fetch(
      `${srv.baseUrl}/assets/notist_html_wasm_bg-deadbeef.wasm`,
    );
    expect(hashedWasmRes.status).toBe(200);
    expect(hashedWasmRes.headers.get("cache-control")).toContain("immutable");
  });
});

describe("Headless server — --enable-orca flag, auth, 403 disabled state, attachments, cards & SSE", () => {
  test("parses --enable-orca CLI flag with default false", () => {
    expect(parseServerCliArgs(["/tmp/v"]).enableOrca).toBe(false);
    expect(parseServerCliArgs(["/tmp/v", "--enable-orca"]).enableOrca).toBe(
      true,
    );
    expect(
      parseServerCliArgs(["/tmp/v", "--enable-orca", "--no-enable-orca"])
        .enableOrca,
    ).toBe(false);
  });

  test("returns orca: false and 403 on /api/orca/* when --enable-orca is disabled", async () => {
    const vault = await createTempVault();
    const srv = await startCelestiteServer({
      vaultPath: vault,
      host: "127.0.0.1",
      port: 0,
      readOnly: true,
      enableOrca: false,
      prewarmNotist: false,
      auth: { mode: "token", token: "tok-disabled" },
    });
    activeServers.push(srv);

    const unauth = await fetch(`${srv.baseUrl}/api/orca/status`);
    expect(unauth.status).toBe(401);

    const headers = { Authorization: "Bearer tok-disabled" };
    const capsRes = await fetch(`${srv.baseUrl}/api/capabilities`, { headers });
    expect(capsRes.status).toBe(200);
    expect(((await capsRes.json()) as { orca: boolean }).orca).toBe(false);

    const orcaStatus = await fetch(`${srv.baseUrl}/api/orca/status`, {
      headers,
    });
    expect(orcaStatus.status).toBe(403);
  });

  test("serves full /api/orca/* endpoints, enforces auth & attachment traversal guards, and broadcasts SSE events", async () => {
    const vault = await createTempVault();
    const dataDir = await mkdtemp(join(tmpdir(), "celestite-orca-data-"));
    tempDirs.push(dataDir);

    const sentPrompts: string[] = [];
    const bridge = new OrcaBridgeService({
      dataDir,
      attachmentUrlPrefix: DEFAULT_HTTP_ATTACHMENT_URL_PREFIX,
      resolveCliCommand: async () => "/usr/bin/mock-orca",
      pollIntervalMs: 10,
      waitTimeoutSecs: 2,
      runCli: async (_cmd, args) => {
        const key = args.slice(0, 2).join(" ");
        if (args[0] === "status") {
          return {
            stdout: JSON.stringify({ ok: true, result: { running: true } }),
            stderr: "",
            exitCode: 0,
          };
        }
        if (key === "bot list") {
          return {
            stdout: JSON.stringify({
              ok: true,
              result: {
                bots: [{ name: "Life", agent: "antigravity", online: true }],
              },
            }),
            stderr: "",
            exitCode: 0,
          };
        }
        if (key === "bot tools") {
          return {
            stdout: JSON.stringify({
              ok: true,
              result: {
                agent: "antigravity",
                hostMcpWorkspaceKey: "folder:life-ws",
                own: [],
              },
            }),
            stderr: "",
            exitCode: 0,
          };
        }
        if (key === "bot chats" && args[2] === "open") {
          return {
            stdout: JSON.stringify({ ok: true }),
            stderr: "",
            exitCode: 0,
          };
        }
        if (key === "bot chats") {
          return {
            stdout: JSON.stringify({
              ok: true,
              result: {
                chats: [
                  {
                    id: "sess-home",
                    title: "Home",
                    lastActivityAt: 1700000000000,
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
        if (key === "agent launch") {
          return {
            stdout: JSON.stringify({
              ok: true,
              result: { outcome: { kind: "chat", sessionId: "sess-new-1" } },
            }),
            stderr: "",
            exitCode: 0,
          };
        }
        if (key === "chat rename") {
          return {
            stdout: JSON.stringify({ ok: true }),
            stderr: "",
            exitCode: 0,
          };
        }
        if (key === "agent send") {
          sentPrompts.push(args[3] ?? "");
          return {
            stdout: JSON.stringify({
              ok: true,
              result: { requestId: "req-1", state: "working" },
            }),
            stderr: "",
            exitCode: 0,
          };
        }
        if (key === "agent wait") {
          return {
            stdout: JSON.stringify({ ok: true, result: { status: "done" } }),
            stderr: "",
            exitCode: 0,
          };
        }
        if (key === "agent read") {
          const entries: Array<{ id: string; role: string; text: string }> = [
            { id: "m1", role: "user", text: "Hello Life" },
            { id: "m2", role: "assistant", text: "Hi from Life!" },
          ];
          if (sentPrompts.length > 0) {
            entries.push({
              id: "m3",
              role: "user",
              text: sentPrompts[sentPrompts.length - 1]!,
            });
          }
          return {
            stdout: JSON.stringify({
              ok: true,
              result: {
                state: "idle",
                entries,
              },
            }),
            stderr: "",
            exitCode: 0,
          };
        }
        return {
          stdout: JSON.stringify({ ok: true }),
          stderr: "",
          exitCode: 0,
        };
      },
    });
    const cardStore = new OrcaCardStore(join(dataDir, "orca-cards"));

    const srv = await startCelestiteServer({
      vaultPath: vault,
      host: "127.0.0.1",
      port: 0,
      readOnly: true,
      enableOrca: true,
      dataDir,
      orcaBridge: bridge,
      orcaCardStore: cardStore,
      prewarmNotist: false,
      auth: { mode: "token", token: "tok-orca-secret" },
    });
    activeServers.push(srv);

    const headers = { Authorization: "Bearer tok-orca-secret" };
    const jsonHeaders = {
      ...headers,
      "Content-Type": "application/json",
    };

    // Unauthenticated rejected
    expect((await fetch(`${srv.baseUrl}/api/orca/status`)).status).toBe(401);

    // Capabilities advertises orca: true
    const caps = (await (
      await fetch(`${srv.baseUrl}/api/capabilities`, { headers })
    ).json()) as { orca: boolean };
    expect(caps.orca).toBe(true);

    // Status, bot, chats
    const status = (await (
      await fetch(`${srv.baseUrl}/api/orca/status`, { headers })
    ).json()) as { running: boolean; defaultBot: string };
    expect(status.running).toBe(true);
    expect(status.defaultBot).toBe("Life");

    const botInfo = (await (
      await fetch(`${srv.baseUrl}/api/orca/bot?name=Life`, { headers })
    ).json()) as { botName: string; agent: string };
    expect(botInfo.botName).toBe("Life");
    expect(botInfo.agent).toBe("antigravity");

    const chats = (await (
      await fetch(`${srv.baseUrl}/api/orca/bot-chats?bot=Life`, { headers })
    ).json()) as Array<{ id: string; home: boolean }>;
    expect(chats[0]?.id).toBe("sess-home");
    expect(chats[0]?.home).toBe(true);

    // Sessions lifecycle + last-session
    const created = (await (
      await fetch(`${srv.baseUrl}/api/orca/sessions`, {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({
          botName: "Life",
          vaultRoot: "/vault",
          title: "Mobile Test",
        }),
      })
    ).json()) as { sessionId: string; vaultRoot: string };
    expect(created.sessionId).toBe("sess-new-1");
    expect(created.vaultRoot).toBe("/vault");

    const sessions = (await (
      await fetch(
        `${srv.baseUrl}/api/orca/sessions?bot=Life&vaultRoot=/vault`,
        {
          headers,
        },
      )
    ).json()) as Array<{ sessionId: string }>;
    expect(sessions.some((s) => s.sessionId === "sess-new-1")).toBe(true);

    await fetch(`${srv.baseUrl}/api/orca/last-session`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({
        botName: "Life",
        vaultRoot: "/vault",
        sessionId: "sess-home",
      }),
    });
    const lastSel = (await (
      await fetch(
        `${srv.baseUrl}/api/orca/last-session?bot=Life&vaultRoot=/vault`,
        { headers },
      )
    ).json()) as { sessionId: string | null };
    expect(lastSel.sessionId).toBe("sess-home");

    // Ensure-open + read messages
    const openRes = await fetch(
      `${srv.baseUrl}/api/orca/sessions/sess-new-1/ensure-open`,
      {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({ botName: "Life" }),
      },
    );
    expect(openRes.status).toBe(200);

    const readRes = (await (
      await fetch(`${srv.baseUrl}/api/orca/sessions/sess-new-1/messages`, {
        headers,
      })
    ).json()) as { messages: Array<{ text: string }> };
    expect(readRes.messages.length).toBe(2);

    // SSE stream captures orca:turn-update and orca:card-created
    const sseController = new AbortController();
    const sseRes = await fetch(
      `${srv.baseUrl}/api/events?clientId=test-orca-sse`,
      { headers, signal: sseController.signal },
    );
    expect(sseRes.status).toBe(200);
    const sseReader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    await sseReader.read(); // connected comment

    // Send message with virtual /vault header + multiline selection containing blank lines
    // (rewritten to real host root for Life, and sanitized back to /vault on read/SSE)
    const contextPrompt = [
      "[Celestite Context]",
      "vault: /vault (scope: scopes/default)",
      "active_file: docs/hello.md (language: notist_markdown, dirty: false)",
      "selection (L1-L4, 16 chars):",
      "```notist_markdown",
      "",
      "$$x = 1$$",
      "```",
      "(Use `celestite_*` MCP tools to inspect unsaved buffers, LSP symbols/references, or Notist AST/IR.)",
      "",
      "Explain line 2",
    ].join("\n");
    const sendRes = await fetch(
      `${srv.baseUrl}/api/orca/sessions/sess-new-1/messages`,
      {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({
          botName: "Life",
          text: contextPrompt,
        }),
      },
    );
    expect(sendRes.status).toBe(200);
    expect(sentPrompts[0]).toContain(
      `vault: ${srv.workspace.getRootPath()} (scope: scopes/default)`,
    );
    expect(sentPrompts[0]).toContain("Explain line 2");

    // Save a Notist card and verify REST + SSE card-created
    await cardStore.saveCard({
      cardId: "card_abc12345",
      title: "Demo Card",
      source: "# Demo",
      relPath: ".celestite-chat-card.md",
      vaultRoot: srv.workspace.getRootPath()!,
      createdAt: Date.now(),
      sessionId: "sess-new-1",
    });

    let sseBuffer = "";
    for (let i = 0; i < 12; i++) {
      const chunk = await Promise.race([
        sseReader.read(),
        new Promise<{ done: true; value: undefined }>((r) =>
          setTimeout(() => r({ done: true, value: undefined }), 400),
        ),
      ]);
      if (chunk.value) {
        sseBuffer += decoder.decode(chunk.value, { stream: true });
      }
      if (
        sseBuffer.includes("event: orca:turn-update") &&
        sseBuffer.includes("event: orca:card-created")
      ) {
        break;
      }
    }
    sseController.abort();
    sseReader.releaseLock();
    expect(sseBuffer).toContain("event: orca:turn-update");
    expect(sseBuffer).toContain("event: orca:card-created");
    expect(sseBuffer).toContain("card_abc12345");
    // Host realpath inside user [Celestite Context] is sanitized back to /vault on SSE & read
    expect(sseBuffer).toContain("vault: /vault (scope: scopes/default)");
    expect(sseBuffer).not.toContain(`vault: ${srv.workspace.getRootPath()}`);

    const readAfterSend = (await (
      await fetch(`${srv.baseUrl}/api/orca/sessions/sess-new-1/messages`, {
        headers,
      })
    ).json()) as { messages: Array<{ role: string; text: string }> };
    expect(readAfterSend.messages[2]?.text).toContain(
      "vault: /vault (scope: scopes/default)",
    );
    expect(readAfterSend.messages[2]?.text).not.toContain(
      `vault: ${srv.workspace.getRootPath()}`,
    );

    const cardsList = (await (
      await fetch(`${srv.baseUrl}/api/orca/cards?vaultRoot=/vault`, { headers })
    ).json()) as Array<{ cardId: string; vaultRoot: string }>;
    expect(cardsList.length).toBe(1);
    expect(cardsList[0]?.vaultRoot).toBe("/vault");

    const singleCard = (await (
      await fetch(`${srv.baseUrl}/api/orca/cards/card_abc12345`, { headers })
    ).json()) as { cardId: string };
    expect(singleCard.cardId).toBe("card_abc12345");
    expect(
      (await fetch(`${srv.baseUrl}/api/orca/cards/bad..id`, { headers }))
        .status,
    ).toBe(400);

    // Attachments upload, fetch, MIME check & path traversal guard
    const pngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]);
    const uploadRes = await fetch(`${srv.baseUrl}/api/orca/attachments`, {
      method: "POST",
      headers: {
        ...headers,
        "Content-Type": "image/png",
        "X-Filename": "shot.png",
      },
      body: pngBytes,
    });
    expect(uploadRes.status).toBe(200);
    const uploaded = (await uploadRes.json()) as {
      filename: string;
      path: string;
      previewUrl: string;
      mime: string;
    };
    expect(uploaded.mime).toBe("image/png");
    expect(uploaded.path.startsWith(dataDir)).toBe(true);
    expect(uploaded.previewUrl).toBe(
      `/api/orca/attachments/${encodeURIComponent(uploaded.filename)}`,
    );

    const fetchImg = await fetch(`${srv.baseUrl}${uploaded.previewUrl}`, {
      headers,
    });
    expect(fetchImg.status).toBe(200);
    expect(fetchImg.headers.get("content-type")).toBe("image/png");
    expect(new Uint8Array(await fetchImg.arrayBuffer())).toEqual(pngBytes);

    // Reject unsupported MIME
    const badMime = await fetch(`${srv.baseUrl}/api/orca/attachments`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "text/plain" },
      body: "not an image",
    });
    expect(badMime.status).toBe(400);

    // Block path traversal & non-image filename
    const trav1 = await fetch(
      `${srv.baseUrl}/api/orca/attachments/%2e%2e%2forca-sessions.json`,
      { headers },
    );
    expect(trav1.status).toBe(403);
    const trav2 = await fetch(
      `${srv.baseUrl}/api/orca/attachments/sub%2Ffile.png`,
      { headers },
    );
    expect(trav2.status).toBe(403);
    const trav3 = await fetch(`${srv.baseUrl}/api/orca/attachments/notes.txt`, {
      headers,
    });
    expect(trav3.status).toBe(403);

    // Delete local session
    const delRes = await fetch(`${srv.baseUrl}/api/orca/sessions/sess-new-1`, {
      method: "DELETE",
      headers,
    });
    expect(delRes.status).toBe(200);
  });
});

describe("Headless server — workspace/didChangeWatchedFiles invalidation for notist LSP", () => {
  test("invalidates notist/evaluateDocument cache on external disk edits for both watched root files and unwatched subdirectories", async () => {
    const vault = await createTempVault();
    await writeFile(join(vault, "README.md"), "# Original Root\n\n$a + b$\n");
    await writeFile(
      join(vault, "docs/nested.md"),
      "# Original Nested\n\n$x + y$\n",
    );

    // Create a deterministic mock `notist` binary that caches files by URI
    // until `workspace/didChangeWatchedFiles` invalidates them (mirroring real
    // `notist lsp` project-graph caching).
    const mockBinDir = await mkdtemp(join(tmpdir(), "celestite-mock-notist-"));
    tempDirs.push(mockBinDir);
    const mockNotistPath = join(mockBinDir, "mock-notist.sh");
    const mockScriptPath = join(mockBinDir, "mock-notist.ts");
    await writeFile(
      mockScriptPath,
      [
        'import { readFileSync } from "node:fs";',
        'import { fileURLToPath } from "node:url";',
        "",
        "const cache = new Map<string, string>();",
        "let watchedNotifyCount = 0;",
        "let buffer = Buffer.alloc(0);",
        "",
        "function send(msg: unknown): void {",
        "  const json = JSON.stringify(msg);",
        '  const payload = `Content-Length: ${Buffer.byteLength(json, "utf8")}\\r\\n\\r\\n${json}`;',
        "  process.stdout.write(payload);",
        "}",
        "",
        "function handleMessage(msg: any): void {",
        '  if (msg.method === "initialize") {',
        "    send({",
        '      jsonrpc: "2.0",',
        "      id: msg.id,",
        "      result: {",
        "        capabilities: {",
        "          experimental: {",
        "            notist: {",
        "              evaluateDocument: true,",
        "              evalWidgets: true,",
        "              editorDecor: true,",
        "            },",
        "          },",
        "        },",
        "      },",
        "    });",
        "    return;",
        "  }",
        '  if (msg.method === "workspace/didChangeWatchedFiles") {',
        "    watchedNotifyCount += 1;",
        "    const changes = Array.isArray(msg.params?.changes) ? msg.params.changes : [];",
        "    for (const c of changes) {",
        '      if (typeof c?.uri === "string") {',
        "        cache.delete(c.uri);",
        "        for (const key of Array.from(cache.keys())) {",
        "          if (key.startsWith(`${c.uri}/`)) cache.delete(key);",
        "        }",
        "      }",
        "    }",
        "    return;",
        "  }",
        '  if (msg.method === "notist/evaluateDocument") {',
        '    const uri = String(msg.params?.uri ?? "");',
        '    const text = typeof msg.params?.text === "string" ? msg.params.text : undefined;',
        "    let content = text;",
        "    if (content === undefined) {",
        "      if (!cache.has(uri)) {",
        '        cache.set(uri, readFileSync(fileURLToPath(uri), "utf8"));',
        "      }",
        '      content = cache.get(uri) ?? "";',
        "    }",
        "    send({",
        '      jsonrpc: "2.0",',
        "      id: msg.id,",
        "      result: {",
        "        irVersion: 1,",
        "        title: content,",
        "        ir: {",
        "          span: { start: 0, end: content.length },",
        '          kind: "document",',
        "          body: {",
        "            span: { start: 0, end: content.length },",
        '            kind: "paragraph",',
        '            content: { span: { start: 0, end: content.length }, kind: "text", value: content },',
        "          },",
        "        },",
        "        manifest: { components: [] },",
        "        error: null,",
        "        missingImports: [],",
        "        missingData: [],",
        "        notifies: watchedNotifyCount,",
        "      },",
        "    });",
        "    return;",
        "  }",
        '  if (msg.method === "shutdown") {',
        '    send({ jsonrpc: "2.0", id: msg.id, result: null });',
        "    return;",
        "  }",
        '  if (msg.method === "exit") {',
        "    process.exit(0);",
        "  }",
        "}",
        "",
        'process.stdin.on("data", (chunk: Buffer) => {',
        "  buffer = Buffer.concat([buffer, chunk]);",
        "  while (true) {",
        '    const sep = buffer.indexOf("\\r\\n\\r\\n");',
        "    if (sep === -1) break;",
        '    const header = buffer.subarray(0, sep).toString("utf8");',
        "    const m = /Content-Length:\\s*(\\d+)/i.exec(header);",
        "    if (!m) break;",
        "    const len = Number.parseInt(m[1]!, 10);",
        "    const total = sep + 4 + len;",
        "    if (buffer.length < total) break;",
        '    const body = buffer.subarray(sep + 4, total).toString("utf8");',
        "    buffer = buffer.subarray(total);",
        "    handleMessage(JSON.parse(body));",
        "  }",
        "});",
      ].join("\n"),
      "utf8",
    );
    await writeFile(
      mockNotistPath,
      `#!/usr/bin/env bash\nexec "${process.execPath}" "${mockScriptPath}" "$@"\n`,
      { mode: 0o755 },
    );

    const srv = await startCelestiteServer({
      vaultPath: vault,
      host: "127.0.0.1",
      port: 0,
      readOnly: true,
      enableGit: false,
      disableDirenv: true,
      notistBin: mockNotistPath,
      prewarmNotist: false,
      auth: { mode: "none" },
    });
    activeServers.push(srv);

    const evaluateDoc = async (relPath: string): Promise<{ title: string }> => {
      const res = await fetch(`${srv.baseUrl}/api/notist/evaluate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ relPath }),
      });
      expect(res.status).toBe(200);
      return (await res.json()) as { title: string };
    };

    // 1. Prime cache for watched root file README.md
    const rootV1 = await evaluateDoc("README.md");
    expect(rootV1.title).toContain("Original Root");

    // External edit on disk inserts 230+ CJK chars in front of README.md
    const cjkPrefix =
      "外部进程修改磁盘文件以验证服务端转发了变更通知给语言服务器。".repeat(9);
    await writeFile(
      join(vault, "README.md"),
      `${cjkPrefix}\n\n# Updated Root\n\n$a + b$\n`,
    );

    // Wait for WorkspaceWatcher debounce to forward workspace/didChangeWatchedFiles
    let rootTitle = "";
    for (let i = 0; i < 15; i++) {
      await new Promise((r) => setTimeout(r, 80));
      rootTitle = (await evaluateDoc("README.md")).title;
      if (rootTitle.includes("Updated Root")) break;
    }
    expect(rootTitle).toContain("Updated Root");
    expect(rootTitle).not.toContain("Original Root");

    // 2. Prime cache for unwatched subdirectory file docs/nested.md
    const nestedV1 = await evaluateDoc("docs/nested.md");
    expect(nestedV1.title).toContain("Original Nested");

    // Modify docs/nested.md externally while `docs/` is NOT watched
    await new Promise((r) => setTimeout(r, 25));
    await writeFile(
      join(vault, "docs/nested.md"),
      `${cjkPrefix}\n\n# Updated Nested\n\n$x + y$\n`,
    );

    // Next /api/notist/evaluate detects changed (mtimeMs, size) and sends
    // workspace/didChangeWatchedFiles before notist/evaluateDocument!
    const nestedV2 = await evaluateDoc("docs/nested.md");
    expect(nestedV2.title).toContain("Updated Nested");
    expect(nestedV2.title).not.toContain("Original Nested");
  });
});
