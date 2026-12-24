import {
  createHmac,
  createPublicKey,
  randomBytes,
  timingSafeEqual,
  verify as cryptoVerify,
  type KeyObject,
} from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";

export type AuthMode = "token" | "trusted-proxy" | "jwks" | "none";

export interface Ed25519Jwk {
  kty: string;
  crv: string;
  kid?: string;
  alg?: string;
  use?: string;
  x: string;
}

export interface JwkSetDocument {
  keys: Ed25519Jwk[];
}

export interface AuthConfig {
  mode: AuthMode;
  /** Bind host (used to enforce loopback requirement for trusted-proxy and auto-token generation) */
  host?: string;
  /** Static token for `--auth=token` (auto-generated if omitted) */
  token?: string;
  /** Session cookie TTL in seconds (default: 7 days) */
  sessionTtlSec?: number;
  /** Allowed Tailscale user logins for `--auth=trusted-proxy` */
  allowTailscaleUsers?: readonly string[];
  /** Explicit trusted reverse proxy IPs in addition to loopback */
  trustedProxyIps?: readonly string[];
  /** JWKS endpoint URL for `--auth=jwks` (e.g. http://127.0.0.1:8230/.well-known/jwks.json) */
  jwksUrl?: string;
  /** Expected JWT `iss` claim for `--auth=jwks` */
  jwtIssuer?: string;
  /** Expected JWT `aud` claim(s) for `--auth=jwks` */
  jwtAudience?: string | readonly string[];
  /** Optional portal login URL for `--auth=jwks` redirects */
  authPortalUrl?: string;
  /** Optional static JWKS document (for offline tests) */
  staticJwks?: JwkSetDocument;
  /** Custom fetch for JWKS loading (for tests) */
  fetchImpl?: typeof fetch;
}

export interface AuthenticatedPrincipal {
  mode: AuthMode;
  subject: string;
  displayName?: string;
  role?: string;
}

export interface AuthCheckResult {
  authenticated: boolean;
  principal?: AuthenticatedPrincipal;
  statusCode?: number;
  error?: string;
}

const SESSION_COOKIE_NAME = "celestite_session";
const DEFAULT_SESSION_TTL_SEC = 7 * 24 * 60 * 60;
const EXCHANGE_CODE_TTL_MS = 15 * 60 * 1000;
const JWKS_CACHE_TTL_MS = 5 * 60 * 1000;
const JWKS_MIN_REFRESH_MS = 10 * 1000;
const JWT_LEEWAY_SEC = 30;

export function isLoopbackAddress(addr: string | undefined | null): boolean {
  if (!addr) return false;
  const clean = addr.trim().toLowerCase();
  return (
    clean === "127.0.0.1" ||
    clean === "::1" ||
    clean === "localhost" ||
    clean === "::ffff:127.0.0.1"
  );
}

function safeEqualStrings(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

export function parseCookies(
  cookieHeader: string | undefined,
): Map<string, string> {
  const map = new Map<string, string>();
  if (!cookieHeader) return map;
  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) {
      try {
        map.set(key, decodeURIComponent(val));
      } catch {
        map.set(key, val);
      }
    }
  }
  return map;
}

function extractBearerToken(req: IncomingMessage): string | null {
  const auth = req.headers.authorization;
  if (typeof auth !== "string") return null;
  const match = /^Bearer\s+(.+)$/i.exec(auth.trim());
  return match ? match[1]!.trim() : null;
}

function isHttpsRequest(req: IncomingMessage): boolean {
  const forwardedProto = req.headers["x-forwarded-proto"];
  if (typeof forwardedProto === "string") {
    const first = forwardedProto.split(",")[0]?.trim().toLowerCase();
    if (first === "https") return true;
  }
  return Boolean((req.socket as { encrypted?: boolean }).encrypted);
}

function buildSessionCookieHeader(
  value: string,
  maxAgeSec: number,
  secure: boolean,
): string {
  const parts = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(value)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${Math.max(0, Math.floor(maxAgeSec))}`,
  ];
  if (secure) {
    parts.push("Secure");
  }
  return parts.join("; ");
}

function base64UrlDecodeToBuffer(input: string): Buffer {
  const padded = input.replace(/-/g, "+").replace(/_/g, "/");
  const padLen = (4 - (padded.length % 4)) % 4;
  return Buffer.from(padded + "=".repeat(padLen), "base64");
}

function base64UrlEncode(input: Buffer | string): string {
  const buf = typeof input === "string" ? Buffer.from(input, "utf8") : input;
  return buf
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

function parseEd25519JwkSet(doc: JwkSetDocument): Map<string, KeyObject> {
  const keys = new Map<string, KeyObject>();
  if (!doc || !Array.isArray(doc.keys)) {
    throw new Error("Invalid JWKS payload: missing keys array");
  }
  for (const jwk of doc.keys) {
    if (!jwk || typeof jwk !== "object") continue;
    if (jwk.kty !== "OKP" || jwk.crv !== "Ed25519") continue;
    if (jwk.alg && jwk.alg !== "EdDSA") continue;
    if (typeof jwk.x !== "string" || !jwk.x) continue;
    const rawKey = base64UrlDecodeToBuffer(jwk.x);
    if (rawKey.length !== 32) continue;
    const keyObj = createPublicKey({
      key: {
        kty: "OKP",
        crv: "Ed25519",
        x: jwk.x,
      },
      format: "jwk",
    });
    const kid =
      typeof jwk.kid === "string" && jwk.kid ? jwk.kid : "__default__";
    keys.set(kid, keyObj);
  }
  return keys;
}

export class ServerAuthManager {
  readonly mode: AuthMode;
  readonly token: string | null;
  readonly tokenAutoGenerated: boolean;
  readonly authPortalUrl: string | null;

  private readonly sessionSecret: Buffer;
  private readonly sessionTtlSec: number;
  private readonly exchangeCodes = new Map<string, number>();
  private readonly allowTailscaleUsers: Set<string>;
  private readonly trustedProxyIps: Set<string>;
  private readonly jwksUrl: string | null;
  private readonly jwtIssuer: string | null;
  private readonly jwtAudiences: string[];
  private readonly fetchFn: typeof fetch;
  private jwksKeys = new Map<string, KeyObject>();
  private jwksFetchedAt = 0;
  private jwksStatic = false;
  private jwksRefreshInflight: Promise<void> | null = null;

  constructor(config: AuthConfig) {
    this.mode = config.mode;
    this.sessionSecret = randomBytes(32);
    this.sessionTtlSec = config.sessionTtlSec ?? DEFAULT_SESSION_TTL_SEC;
    this.authPortalUrl = config.authPortalUrl?.trim() || null;
    this.allowTailscaleUsers = new Set(
      (config.allowTailscaleUsers ?? [])
        .map((u) => u.trim().toLowerCase())
        .filter(Boolean),
    );
    this.trustedProxyIps = new Set(
      (config.trustedProxyIps ?? [])
        .map((ip) => ip.trim().toLowerCase())
        .filter(Boolean),
    );
    this.fetchFn =
      config.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));

    if (this.mode === "trusted-proxy") {
      const bindHost = config.host ?? "127.0.0.1";
      if (!isLoopbackAddress(bindHost) && this.trustedProxyIps.size === 0) {
        throw new Error(
          `--auth=trusted-proxy requires binding to loopback (127.0.0.1/::1) or specifying --trusted-proxy-ip; refusing to bind "${bindHost}" directly`,
        );
      }
      this.token = null;
      this.tokenAutoGenerated = false;
      this.jwksUrl = null;
      this.jwtIssuer = null;
      this.jwtAudiences = [];
    } else if (this.mode === "token") {
      const provided = config.token?.trim() || "";
      if (provided) {
        this.token = provided;
        this.tokenAutoGenerated = false;
      } else {
        this.token = randomBytes(32).toString("hex");
        this.tokenAutoGenerated = true;
      }
      this.jwksUrl = null;
      this.jwtIssuer = null;
      this.jwtAudiences = [];
    } else if (this.mode === "jwks") {
      this.token = null;
      this.tokenAutoGenerated = false;
      this.jwtIssuer = config.jwtIssuer?.trim() || null;
      this.jwtAudiences = Array.isArray(config.jwtAudience)
        ? config.jwtAudience.map((a) => a.trim()).filter(Boolean)
        : typeof config.jwtAudience === "string" && config.jwtAudience.trim()
          ? config.jwtAudience
              .split(",")
              .map((a) => a.trim())
              .filter(Boolean)
          : [];
      if (config.staticJwks) {
        this.jwksKeys = parseEd25519JwkSet(config.staticJwks);
        this.jwksFetchedAt = Date.now();
        this.jwksStatic = true;
        this.jwksUrl = config.jwksUrl?.trim() || null;
      } else {
        const rawUrl = config.jwksUrl?.trim() || "";
        if (!rawUrl) {
          throw new Error("--auth=jwks requires --jwks-url");
        }
        this.jwksUrl = rawUrl;
      }
    } else {
      // mode === "none"
      this.token = null;
      this.tokenAutoGenerated = false;
      this.jwksUrl = null;
      this.jwtIssuer = null;
      this.jwtAudiences = [];
    }
  }

  /**
   * Creates a one-time exchange code for `--auth=token` so a user can open
   * `/auth/exchange?code=...`, receive an HttpOnly session cookie, and get
   * 302-redirected to `/` with the query parameter stripped.
   */
  issueExchangeCode(): string {
    const code = randomBytes(24).toString("base64url");
    this.exchangeCodes.set(code, Date.now() + EXCHANGE_CODE_TTL_MS);
    return code;
  }

  consumeExchangeCode(code: string): boolean {
    if (!code) return false;
    const now = Date.now();
    for (const [k, exp] of this.exchangeCodes.entries()) {
      if (exp <= now) {
        this.exchangeCodes.delete(k);
      }
    }
    for (const [stored, exp] of this.exchangeCodes.entries()) {
      if (safeEqualStrings(stored, code)) {
        this.exchangeCodes.delete(stored);
        return exp > now;
      }
    }
    return false;
  }

  signSessionCookie(principal: AuthenticatedPrincipal): string {
    const payload = base64UrlEncode(
      JSON.stringify({
        v: 1,
        mode: principal.mode,
        sub: principal.subject,
        name: principal.displayName,
        role: principal.role,
        exp: Math.floor(Date.now() / 1000) + this.sessionTtlSec,
        nonce: randomBytes(8).toString("hex"),
      }),
    );
    const sig = createHmac("sha256", this.sessionSecret)
      .update(payload)
      .digest();
    return `${payload}.${base64UrlEncode(sig)}`;
  }

  verifySessionCookie(raw: string | undefined): AuthenticatedPrincipal | null {
    if (!raw) return null;
    const dot = raw.indexOf(".");
    if (dot <= 0 || dot === raw.length - 1) return null;
    const payloadB64 = raw.slice(0, dot);
    const sigB64 = raw.slice(dot + 1);
    const expectedSig = base64UrlEncode(
      createHmac("sha256", this.sessionSecret).update(payloadB64).digest(),
    );
    if (!safeEqualStrings(sigB64, expectedSig)) return null;
    try {
      const parsed = JSON.parse(
        base64UrlDecodeToBuffer(payloadB64).toString("utf8"),
      ) as {
        v?: number;
        mode?: AuthMode;
        sub?: string;
        name?: string;
        role?: string;
        exp?: number;
      };
      if (parsed.v !== 1 || typeof parsed.exp !== "number") return null;
      if (parsed.exp <= Math.floor(Date.now() / 1000)) return null;
      if (parsed.mode !== this.mode) return null;
      return {
        mode: this.mode,
        subject: parsed.sub || "session",
        displayName: parsed.name,
        role: parsed.role,
      };
    } catch {
      return null;
    }
  }

  setSessionCookie(
    req: IncomingMessage,
    res: ServerResponse,
    principal: AuthenticatedPrincipal,
  ): void {
    const value = this.signSessionCookie(principal);
    res.setHeader(
      "Set-Cookie",
      buildSessionCookieHeader(value, this.sessionTtlSec, isHttpsRequest(req)),
    );
  }

  clearSessionCookie(req: IncomingMessage, res: ServerResponse): void {
    res.setHeader(
      "Set-Cookie",
      buildSessionCookieHeader("", 0, isHttpsRequest(req)),
    );
  }

  verifyRawToken(candidate: string): boolean {
    if (this.mode !== "token" || !this.token) return false;
    return safeEqualStrings(candidate, this.token);
  }

  private async refreshJwks(force = false): Promise<void> {
    if (this.jwksStatic || !this.jwksUrl) return;
    const now = Date.now();
    if (
      !force &&
      this.jwksFetchedAt > 0 &&
      now - this.jwksFetchedAt < JWKS_CACHE_TTL_MS
    ) {
      return;
    }
    if (
      force &&
      this.jwksFetchedAt > 0 &&
      now - this.jwksFetchedAt < JWKS_MIN_REFRESH_MS
    ) {
      return;
    }
    if (this.jwksRefreshInflight) {
      return this.jwksRefreshInflight;
    }

    const task = (async () => {
      const res = await this.fetchFn(this.jwksUrl!, {
        headers: { Accept: "application/json" },
      });
      if (!res.ok) {
        throw new Error(`JWKS fetch failed with HTTP ${res.status}`);
      }
      const doc = (await res.json()) as JwkSetDocument;
      this.jwksKeys = parseEd25519JwkSet(doc);
      this.jwksFetchedAt = Date.now();
    })().finally(() => {
      this.jwksRefreshInflight = null;
    });

    this.jwksRefreshInflight = task;
    return task;
  }

  async verifyEd25519Jwt(jwt: string): Promise<AuthenticatedPrincipal> {
    const parts = jwt.split(".");
    if (parts.length !== 3) {
      throw new Error("Malformed JWT");
    }
    const [headerB64, payloadB64, sigB64] = parts as [string, string, string];
    if (!headerB64 || !payloadB64 || !sigB64) {
      throw new Error("Malformed JWT");
    }

    let header: { alg?: string; kid?: string };
    let payload: {
      sub?: string;
      handle?: string;
      display_name?: string;
      role?: string;
      iss?: string;
      aud?: string | string[];
      exp?: number;
      nbf?: number;
    };
    try {
      header = JSON.parse(base64UrlDecodeToBuffer(headerB64).toString("utf8"));
      payload = JSON.parse(
        base64UrlDecodeToBuffer(payloadB64).toString("utf8"),
      );
    } catch {
      throw new Error("Malformed JWT JSON");
    }

    if (header.alg !== "EdDSA") {
      throw new Error(`Unsupported JWT algorithm: ${String(header.alg)}`);
    }

    await this.refreshJwks(false);
    const kid =
      typeof header.kid === "string" && header.kid ? header.kid : "__default__";
    let keyObj = this.jwksKeys.get(kid);
    if (!keyObj && !this.jwksStatic) {
      await this.refreshJwks(true);
      keyObj = this.jwksKeys.get(kid);
    }
    if (!keyObj && kid === "__default__" && this.jwksKeys.size === 1) {
      keyObj = Array.from(this.jwksKeys.values())[0];
    }
    if (!keyObj) {
      throw new Error(`Unknown JWT kid: ${kid}`);
    }

    const signingInput = Buffer.from(`${headerB64}.${payloadB64}`, "ascii");
    const signature = base64UrlDecodeToBuffer(sigB64);
    const valid = cryptoVerify(null, signingInput, keyObj, signature);
    if (!valid) {
      throw new Error("Invalid JWT signature");
    }

    const nowSec = Math.floor(Date.now() / 1000);
    if (
      typeof payload.exp !== "number" ||
      payload.exp + JWT_LEEWAY_SEC < nowSec
    ) {
      throw new Error("JWT has expired");
    }
    if (
      typeof payload.nbf === "number" &&
      payload.nbf - JWT_LEEWAY_SEC > nowSec
    ) {
      throw new Error("JWT is not yet valid");
    }

    if (this.jwtIssuer && payload.iss !== this.jwtIssuer) {
      throw new Error("Invalid JWT issuer");
    }

    if (this.jwtAudiences.length > 0) {
      const tokenAuds = Array.isArray(payload.aud)
        ? payload.aud
        : typeof payload.aud === "string"
          ? [payload.aud]
          : [];
      const audMatch = this.jwtAudiences.some((expected) =>
        tokenAuds.includes(expected),
      );
      if (!audMatch) {
        throw new Error("Invalid JWT audience");
      }
    }

    return {
      mode: "jwks",
      subject: payload.handle || payload.sub || "jwt-user",
      displayName: payload.display_name,
      role: payload.role,
    };
  }

  async authenticate(req: IncomingMessage): Promise<AuthCheckResult> {
    if (this.mode === "none") {
      return {
        authenticated: true,
        principal: { mode: "none", subject: "local-dev" },
      };
    }

    if (this.mode === "token") {
      const bearer = extractBearerToken(req);
      if (bearer && this.verifyRawToken(bearer)) {
        return {
          authenticated: true,
          principal: { mode: "token", subject: "token-user" },
        };
      }
      const cookies = parseCookies(req.headers.cookie);
      const session = this.verifySessionCookie(
        cookies.get(SESSION_COOKIE_NAME),
      );
      if (session) {
        return { authenticated: true, principal: session };
      }
      return { authenticated: false, statusCode: 401, error: "Unauthorized" };
    }

    if (this.mode === "trusted-proxy") {
      const remoteAddr = req.socket.remoteAddress ?? "";
      const normRemote = remoteAddr.trim().toLowerCase();
      const trusted =
        isLoopbackAddress(normRemote) || this.trustedProxyIps.has(normRemote);
      if (!trusted) {
        return {
          authenticated: false,
          statusCode: 403,
          error: "Direct non-proxy connection rejected",
        };
      }

      const rawHeader = req.headers["tailscale-user-login"];
      const userLogin = (
        Array.isArray(rawHeader) ? rawHeader[0] : rawHeader
      )?.trim();
      if (!userLogin) {
        return {
          authenticated: false,
          statusCode: 401,
          error: "Missing Tailscale-User-Login header",
        };
      }
      if (
        this.allowTailscaleUsers.size > 0 &&
        !this.allowTailscaleUsers.has(userLogin.toLowerCase())
      ) {
        return {
          authenticated: false,
          statusCode: 403,
          error: "Tailscale user is not in allowlist",
        };
      }
      const rawName = req.headers["tailscale-user-name"];
      const displayName = (
        Array.isArray(rawName) ? rawName[0] : rawName
      )?.trim();
      return {
        authenticated: true,
        principal: {
          mode: "trusted-proxy",
          subject: userLogin,
          displayName,
        },
      };
    }

    if (this.mode === "jwks") {
      const bearer = extractBearerToken(req);
      if (bearer) {
        try {
          const principal = await this.verifyEd25519Jwt(bearer);
          return { authenticated: true, principal };
        } catch (err) {
          return {
            authenticated: false,
            statusCode: 401,
            error: err instanceof Error ? err.message : "Invalid JWT",
          };
        }
      }
      const cookies = parseCookies(req.headers.cookie);
      const sessionCookie = cookies.get(SESSION_COOKIE_NAME);
      if (sessionCookie) {
        const hmacPrincipal = this.verifySessionCookie(sessionCookie);
        if (hmacPrincipal) {
          return { authenticated: true, principal: hmacPrincipal };
        }
        // Also allow raw JWT stored directly in session cookie
        try {
          const jwtPrincipal = await this.verifyEd25519Jwt(sessionCookie);
          return { authenticated: true, principal: jwtPrincipal };
        } catch {
          // Fall through to 401
        }
      }
      return { authenticated: false, statusCode: 401, error: "Unauthorized" };
    }

    return { authenticated: false, statusCode: 401, error: "Unauthorized" };
  }
}

export function renderLoginPageHtml(options: {
  mode: AuthMode;
  error?: string;
  authPortalUrl?: string | null;
}): string {
  const escapedError = options.error
    ? options.error
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
    : "";
  const portalLink = options.authPortalUrl
    ? `<p class="hint"><a href="${options.authPortalUrl.replace(/"/g, "&quot;")}">Open Auth Portal</a></p>`
    : "";
  const placeholder =
    options.mode === "jwks" ? "Paste JWT access token" : "Enter access token";

  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover" />
    <title>Celestite — Sign in</title>
    <style>
      :root { color-scheme: light dark; }
      body {
        margin: 0;
        min-height: 100dvh;
        display: grid;
        place-items: center;
        padding: 20px 16px;
        box-sizing: border-box;
        font-family: "Inter", -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", sans-serif;
        background: #f7f7f6;
        color: #18181b;
      }
      @media (prefers-color-scheme: dark) {
        body { background: #121213; color: #ececee; }
        .card { background: #161617; border-color: rgba(255, 255, 255, 0.09); }
        .mark { background: #1c1c1e; border-color: rgba(255, 255, 255, 0.16); color: #ececee; }
        input { background: #121213; color: #ececee; border-color: rgba(255, 255, 255, 0.16); }
        button { background: #ececee; color: #161617; }
      }
      .card {
        width: min(360px, 100%);
        background: #ffffff;
        border: 1px solid rgba(24, 24, 27, 0.09);
        border-radius: 10px;
        padding: 24px 22px;
        box-sizing: border-box;
      }
      .mark {
        width: 34px;
        height: 34px;
        border-radius: 6px;
        border: 1px solid rgba(24, 24, 27, 0.14);
        background: #f7f7f6;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        font-size: 15px;
        font-weight: 650;
        margin-bottom: 10px;
      }
      h1 { margin: 0 0 6px; font-size: 19px; font-weight: 650; letter-spacing: -0.015em; }
      p.sub { margin: 0 0 18px; font-size: 13.5px; opacity: 0.72; }
      form { display: flex; flex-direction: column; gap: 10px; }
      input {
        width: 100%;
        height: 44px;
        box-sizing: border-box;
        padding: 0 12px;
        border-radius: 6px;
        border: 1px solid rgba(24, 24, 27, 0.16);
        font-size: 15px;
      }
      button {
        height: 44px;
        padding: 0 14px;
        border: 0;
        border-radius: 6px;
        background: #18181b;
        color: #ffffff;
        font-size: 14.5px;
        font-weight: 550;
        cursor: pointer;
      }
      button:disabled { opacity: 0.5; cursor: default; }
      .err { color: #b83737; font-size: 13px; min-height: 18px; }
      .hint { margin-top: 14px; font-size: 13px; }
    </style>
  </head>
  <body>
    <main class="card">
      <div class="mark" aria-hidden="true">C</div>
      <h1>Celestite</h1>
      <p class="sub">Sign in to access this vault.</p>
      <form id="login-form">
        <input id="token-input" type="password" autocomplete="current-password" placeholder="${placeholder}" required autofocus />
        <button id="submit-btn" type="submit">Continue</button>
        <div id="err" class="err">${escapedError}</div>
      </form>
      ${portalLink}
    </main>
    <script>
      const form = document.getElementById("login-form");
      const input = document.getElementById("token-input");
      const btn = document.getElementById("submit-btn");
      const err = document.getElementById("err");
      form.addEventListener("submit", async (e) => {
        e.preventDefault();
        err.textContent = "";
        btn.disabled = true;
        try {
          const res = await fetch("/api/auth/login", {
            method: "POST",
            credentials: "include",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ token: input.value.trim() }),
          });
          if (res.ok) {
            window.location.reload();
            return;
          }
          const body = await res.json().catch(() => ({}));
          err.textContent = body.error || "Invalid credentials";
        } catch {
          err.textContent = "Network error";
        } finally {
          btn.disabled = false;
        }
      });
    </script>
  </body>
</html>`;
}
