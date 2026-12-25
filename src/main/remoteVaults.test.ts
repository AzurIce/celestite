import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startCelestiteServer } from "../server/httpServer";
import {
  applyOriginScopedAuthHeader,
  applyOriginScopedCorsHeaders,
  buildRemoteCspHeader,
  isAllowedRemoteRequestUrl,
  normalizeRemoteServerUrl,
  RemoteVaultController,
  RemoteVaultStore,
  shouldInjectAuthHeader,
  type TokenCipher,
} from "./remoteVaults";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe("remoteVaults URL normalization & origin-scoped security", () => {
  test("normalizes valid http/https server URLs and rejects unsafe schemes or embedded creds", () => {
    expect(normalizeRemoteServerUrl("http://100.94.77.25:4711/")).toEqual({
      origin: "http://100.94.77.25:4711",
      hostLabel: "100.94.77.25:4711",
    });
    expect(
      normalizeRemoteServerUrl("https://notes.example.ts.net/foo?bar=1"),
    ).toEqual({
      origin: "https://notes.example.ts.net",
      hostLabel: "notes.example.ts.net",
    });
    expect(normalizeRemoteServerUrl("100.94.77.25:4711")).toEqual({
      origin: "http://100.94.77.25:4711",
      hostLabel: "100.94.77.25:4711",
    });

    expect(() => normalizeRemoteServerUrl("")).toThrow();
    expect(() => normalizeRemoteServerUrl("file:///etc/passwd")).toThrow();
    expect(() => normalizeRemoteServerUrl("javascript:alert(1)")).toThrow();
    expect(() =>
      normalizeRemoteServerUrl("http://user:pass@100.94.77.25:4711"),
    ).toThrow(/Embedded credentials/i);
  });

  test("strictly scopes Authorization Bearer header injection to exact single remote origin", () => {
    const activeOrigin = "http://100.94.77.25:4711";
    const session = {
      vaultId: "remote:1",
      origin: activeOrigin,
      authMode: "token" as const,
      token: "super-secret-token",
    };

    // Matching HTTP and WS upgrade requests on exact origin
    expect(
      shouldInjectAuthHeader(
        "http://100.94.77.25:4711/api/workspace",
        activeOrigin,
      ),
    ).toBe(true);
    expect(
      shouldInjectAuthHeader(
        "ws://100.94.77.25:4711/api/ws?clientId=1",
        activeOrigin,
      ),
    ).toBe(true);
    expect(
      shouldInjectAuthHeader(
        "http://100.94.77.25:4711/api/files/_notist/rev/1/comp.js",
        activeOrigin,
      ),
    ).toBe(true);

    // Must NOT match different port, different host, different scheme, or null session
    expect(
      shouldInjectAuthHeader(
        "http://100.94.77.25:4712/api/workspace",
        activeOrigin,
      ),
    ).toBe(false);
    expect(
      shouldInjectAuthHeader(
        "https://100.94.77.25:4711/api/workspace",
        activeOrigin,
      ),
    ).toBe(false);
    expect(
      shouldInjectAuthHeader("wss://100.94.77.25:4711/api/ws", activeOrigin),
    ).toBe(false);
    expect(
      shouldInjectAuthHeader(
        "https://evil.example.com/api/workspace",
        activeOrigin,
      ),
    ).toBe(false);
    expect(
      shouldInjectAuthHeader("http://100.94.77.25:4711/api/workspace", null),
    ).toBe(false);

    const injected = applyOriginScopedAuthHeader(
      "http://100.94.77.25:4711/api/fs/read?path=a.md",
      { Accept: "text/plain" },
      session,
    );
    expect(injected["Authorization"]).toBe("Bearer super-secret-token");

    const wsInjected = applyOriginScopedAuthHeader(
      "ws://100.94.77.25:4711/api/ws",
      {},
      session,
    );
    expect(wsInjected["Authorization"]).toBe("Bearer super-secret-token");

    // External domain never receives token
    const external = applyOriginScopedAuthHeader(
      "https://cdn.jsdelivr.net/npm/katex/dist/katex.min.css",
      { Accept: "*/*" },
      session,
    );
    expect(external["Authorization"]).toBeUndefined();

    // Disconnected session injects nothing
    const afterDisconnect = applyOriginScopedAuthHeader(
      "http://100.94.77.25:4711/api/workspace",
      { Accept: "*/*" },
      null,
    );
    expect(afterDisconnect["Authorization"]).toBeUndefined();
  });

  test("enforces single-origin network filter, CORS headers, and CSP expansion", () => {
    const active = "http://100.94.77.25:4711";
    expect(
      isAllowedRemoteRequestUrl("celestite-file://workspace/a.png", null),
    ).toBe(true);
    expect(
      isAllowedRemoteRequestUrl("https://fonts.example.com/a.woff2", null),
    ).toBe(true);
    expect(
      isAllowedRemoteRequestUrl("http://100.94.77.25:4711/api/health", null),
    ).toBe(false);
    expect(
      isAllowedRemoteRequestUrl("http://100.94.77.25:4711/api/health", active),
    ).toBe(true);
    expect(
      isAllowedRemoteRequestUrl("ws://100.94.77.25:4711/api/ws", active),
    ).toBe(true);
    expect(
      isAllowedRemoteRequestUrl("http://100.94.77.25:9999/api/health", active),
    ).toBe(false);

    const cors = applyOriginScopedCorsHeaders(
      "http://100.94.77.25:4711/api/fs/read",
      { "Content-Type": ["text/plain"] },
      active,
    );
    expect(cors["Access-Control-Allow-Origin"]).toEqual(["*"]);
    expect(cors["Access-Control-Expose-Headers"]?.[0]).toContain(
      "X-Celestite-Sha256",
    );

    const untouched = applyOriginScopedCorsHeaders(
      "https://other.example.com/x",
      { "Content-Type": ["text/plain"] },
      active,
    );
    expect(untouched["Access-Control-Allow-Origin"]).toBeUndefined();

    const csp = buildRemoteCspHeader(
      "default-src 'self'; script-src 'self'; connect-src 'self'",
      active,
    );
    expect(csp).toContain("script-src 'self' http://100.94.77.25:4711");
    expect(csp).toContain(
      "connect-src 'self' http://100.94.77.25:4711 ws://100.94.77.25:4711",
    );
  });
});

describe("RemoteVaultStore & safeStorage credential isolation", () => {
  test("encrypts tokens via safeStorage cipher, never leaks raw token in listVaults, and leaves recent-workspaces.json untouched", async () => {
    const dataDir = await makeTempDir("celestite-remote-store-");
    const recentPath = join(dataDir, "recent-workspaces.json");
    const originalRecentJson = JSON.stringify({
      lastOpened: "/local/vault-1",
      recent: [{ path: "/local/vault-1", name: "vault-1", lastOpenedAt: 1 }],
      railItems: [{ kind: "vault", path: "/local/vault-1" }],
    });
    await writeFile(recentPath, originalRecentJson, "utf8");

    const mockCipher: TokenCipher = {
      isEncryptionAvailable: () => true,
      encrypt: (plain) => `ENC(${Buffer.from(plain).toString("base64")})`,
      decrypt: (cipher) =>
        Buffer.from(cipher.slice(4, -1), "base64").toString("utf8"),
    };

    const store = new RemoteVaultStore({ dataDir, cipher: mockCipher });
    const saved = await store.saveVault({
      serverUrl: "https://notes.example.ts.net/",
      authMode: "token",
      token: "my-secret-token-42",
      name: "Home Vault",
    });

    expect(saved.serverUrl).toBe("https://notes.example.ts.net");
    expect(saved.hasToken).toBe(true);
    expect(saved.tokenStorage).toBe("safeStorage");
    expect((saved as unknown as Record<string, unknown>).token).toBeUndefined();
    expect(
      (saved as unknown as Record<string, unknown>).tokenCipher,
    ).toBeUndefined();

    // Disk file must NOT contain plaintext token
    const rawOnDisk = await readFile(
      join(dataDir, "remote-vaults.json"),
      "utf8",
    );
    expect(rawOnDisk).not.toContain("my-secret-token-42");
    expect(rawOnDisk).toContain("ENC(");

    // Editing display name without supplying token preserves encrypted token
    const edited = await store.saveVault({
      id: saved.id,
      serverUrl: "https://notes.example.ts.net",
      authMode: "token",
      name: "Renamed Remote",
    });
    expect(edited.id).toBe(saved.id);
    expect(edited.name).toBe("Renamed Remote");
    expect(edited.hasToken).toBe(true);

    const loaded = await store.getVaultWithToken(saved.id);
    expect(loaded?.token).toBe("my-secret-token-42");

    // Local recent-workspaces.json is 100% untouched
    expect(await readFile(recentPath, "utf8")).toBe(originalRecentJson);
  });

  test("degrades cleanly to fallback storage when OS keychain is unavailable", async () => {
    const dataDir = await makeTempDir("celestite-remote-fallback-");
    const unavailableCipher: TokenCipher = {
      isEncryptionAvailable: () => false,
      encrypt: () => {
        throw new Error("should not be called");
      },
      decrypt: () => {
        throw new Error("should not be called");
      },
    };

    const store = new RemoteVaultStore({ dataDir, cipher: unavailableCipher });
    const saved = await store.saveVault({
      serverUrl: "http://127.0.0.1:4799",
      authMode: "token",
      token: "fallback-tok",
    });

    expect(saved.hasToken).toBe(true);
    expect(saved.tokenStorage).toBe("fallback");
    const loaded = await store.getVaultWithToken(saved.id);
    expect(loaded?.token).toBe("fallback-tok");
  });
});

describe("RemoteVaultController live probe & connect lifecycle", () => {
  test("probes capabilities, connects with auth, rejects bad token, and disconnects cleanly", async () => {
    const vaultDir = await makeTempDir("celestite-remote-vault-");
    const dataDir = await makeTempDir("celestite-remote-ctrl-");
    await writeFile(join(vaultDir, "hello.md"), "# Hello Remote\n", "utf8");

    const srv = await startCelestiteServer({
      vaultPath: vaultDir,
      host: "127.0.0.1",
      port: 0,
      readOnly: false,
      enableGit: false,
      enableOrca: false,
      disableDirenv: true,
      prewarmNotist: false,
      dataDir,
      auth: { mode: "token", token: "valid-p2b-token" },
    });

    try {
      const store = new RemoteVaultStore({ dataDir });
      const controller = new RemoteVaultController({ store });

      // Invalid token fails testConnection with 401
      const badProbe = await controller.testConnection({
        serverUrl: srv.baseUrl,
        authMode: "token",
        token: "wrong-token",
      });
      expect(badProbe.ok).toBe(false);
      expect(badProbe.statusCode).toBe(401);

      // Valid token succeeds and detects write capability + vault name
      const goodProbe = await controller.testConnection({
        serverUrl: srv.baseUrl,
        authMode: "token",
        token: "valid-p2b-token",
      });
      expect(goodProbe.ok).toBe(true);
      expect(goodProbe.capabilities?.write).toBe(true);
      expect(goodProbe.capabilities?.mode).toBe("desktop-remote");
      expect(goodProbe.vaultName).toBeTruthy();

      const saved = await controller.saveVault({
        serverUrl: srv.baseUrl,
        authMode: "token",
        token: "valid-p2b-token",
      });

      const connected = await controller.connectVault(saved.id);
      expect(connected.ok).toBe(true);
      expect(controller.getActiveSession()?.origin).toBe(srv.baseUrl);
      expect(controller.getActiveSession()?.token).toBe("valid-p2b-token");

      controller.disconnectVault();
      expect(controller.getActiveSession()).toBeNull();
    } finally {
      await srv.close();
    }
  });
});
