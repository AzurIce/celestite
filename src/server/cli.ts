#!/usr/bin/env bun
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { AuthMode } from "./auth";
import {
  startCelestiteServer,
  type CelestiteServerOptions,
} from "./httpServer";

export interface ParsedCliArgs {
  help: boolean;
  vaultPath: string | null;
  host: string;
  port: number;
  readOnly: boolean;
  enableGit: boolean;
  enableOrca: boolean;
  enableTerminal: boolean;
  disableDirenv: boolean;
  notistBin?: string;
  webRoot?: string;
  dataDir?: string;
  authMode: AuthMode;
  token?: string;
  trustedProxyIps: string[];
  allowTailscaleUsers: string[];
  jwksUrl?: string;
  jwtIssuer?: string;
  jwtAudience?: string;
  authPortalUrl?: string;
}

export function printServerUsage(): void {
  console.log(`Usage: celestite-server <vault-dir> [options]
       celestite serve <vault-dir> [options]
       bun out/server/index.js <vault-dir> [options]

Options:
  --host <addr>                    Bind address (default: 127.0.0.1)
  --port <num>                     Listen port (default: 4711; 0 for ephemeral)
  --read-only                      Mount vault read-only (default: true)
  --allow-write                    Allow write operations (default: false)
  --git                            Enable git status & watcher (default: false in read-only)
  --no-git                         Disable git status & watcher
  --enable-orca                    Enable headless Orca Bot bridge & /api/orca/* endpoints (default: false)
  --enable-terminal                Enable remote PTY terminal over /api/ws when celestite-pty-host is available (default: false)
  --no-direnv                      Skip direnv env resolution for LSP servers
  --notist-bin <path>              Explicit path to the notist binary
  --web-root <dir>                 Path to built web bundle (default: auto-detect out/web)
  --data-dir <dir>                 Optional state directory
  --auth <mode>                    Auth mode: token (default) | trusted-proxy | jwks | none
  --token <secret>                 Static bearer/login token (or env CELESTITE_AUTH_TOKEN)
  --trusted-proxy-ip <ip>          Additional trusted reverse-proxy IP (repeatable)
  --allow-tailscale-user <login>   Allowed Tailscale-User-Login (repeatable)
  --jwks-url <url>                 Ed25519 JWKS URL for --auth=jwks
  --jwt-issuer <iss>               Expected JWT iss claim for --auth=jwks
  --jwt-audience <aud>             Expected JWT aud claim(s), comma-separated
  --auth-portal-url <url>          Login portal redirect URL for --auth=jwks
  -h, --help                       Show this help message
`);
}

export function parseServerCliArgs(argv: readonly string[]): ParsedCliArgs {
  const result: ParsedCliArgs = {
    help: false,
    vaultPath: null,
    host: process.env.CELESTITE_HOST ?? "127.0.0.1",
    port: process.env.CELESTITE_PORT
      ? Number.parseInt(process.env.CELESTITE_PORT, 10)
      : 4711,
    readOnly: true,
    enableGit: false,
    enableOrca:
      process.env.CELESTITE_ENABLE_ORCA === "1" ||
      process.env.CELESTITE_ENABLE_ORCA === "true",
    enableTerminal:
      process.env.CELESTITE_ENABLE_TERMINAL === "1" ||
      process.env.CELESTITE_ENABLE_TERMINAL === "true",
    disableDirenv: process.env.CELESTITE_LSP_USE_DIRENV === "0",
    notistBin: process.env.CELESTITE_NOTIST_BIN || undefined,
    webRoot: process.env.CELESTITE_WEB_ROOT || undefined,
    dataDir: process.env.CELESTITE_DATA_DIR || undefined,
    authMode: (process.env.CELESTITE_AUTH_MODE as AuthMode) || "token",
    token: process.env.CELESTITE_AUTH_TOKEN || undefined,
    trustedProxyIps: [],
    allowTailscaleUsers: [],
    jwksUrl: process.env.CELESTITE_JWKS_URL || undefined,
    jwtIssuer: process.env.CELESTITE_JWT_ISSUER || undefined,
    jwtAudience: process.env.CELESTITE_JWT_AUDIENCE || undefined,
    authPortalUrl: process.env.CELESTITE_AUTH_PORTAL_URL || undefined,
  };

  let explicitGit: boolean | null = null;

  const takeValue = (
    args: readonly string[],
    idx: number,
    flag: string,
  ): [string, number] => {
    const eq = args[idx]!.indexOf("=");
    if (eq !== -1) {
      return [args[idx]!.slice(eq + 1), idx];
    }
    const next = args[idx + 1];
    if (next === undefined) {
      throw new Error(`Missing value for ${flag}`);
    }
    return [next, idx + 1];
  };

  for (let i = 0; i < argv.length; i++) {
    const raw = argv[i]!;
    if (raw === "-h" || raw === "--help") {
      result.help = true;
      continue;
    }
    if (raw === "--read-only" || raw === "--read-only=true") {
      result.readOnly = true;
      continue;
    }
    if (raw === "--read-only=false" || raw === "--allow-write") {
      result.readOnly = false;
      continue;
    }
    if (raw === "--git") {
      explicitGit = true;
      continue;
    }
    if (raw === "--no-git") {
      explicitGit = false;
      continue;
    }
    if (raw === "--enable-orca" || raw === "--enable-orca=true") {
      result.enableOrca = true;
      continue;
    }
    if (raw === "--enable-orca=false" || raw === "--no-enable-orca") {
      result.enableOrca = false;
      continue;
    }
    if (raw === "--enable-terminal" || raw === "--enable-terminal=true") {
      result.enableTerminal = true;
      continue;
    }
    if (raw === "--enable-terminal=false" || raw === "--no-enable-terminal") {
      result.enableTerminal = false;
      continue;
    }
    if (raw === "--no-direnv") {
      result.disableDirenv = true;
      continue;
    }
    if (raw === "--host" || raw.startsWith("--host=")) {
      const [val, nextIdx] = takeValue(argv, i, "--host");
      result.host = val;
      i = nextIdx;
      continue;
    }
    if (raw === "--port" || raw.startsWith("--port=")) {
      const [val, nextIdx] = takeValue(argv, i, "--port");
      const parsed = Number.parseInt(val, 10);
      if (Number.isNaN(parsed) || parsed < 0 || parsed > 65535) {
        throw new Error(`Invalid port: ${val}`);
      }
      result.port = parsed;
      i = nextIdx;
      continue;
    }
    if (raw === "--notist-bin" || raw.startsWith("--notist-bin=")) {
      const [val, nextIdx] = takeValue(argv, i, "--notist-bin");
      result.notistBin = val;
      i = nextIdx;
      continue;
    }
    if (raw === "--web-root" || raw.startsWith("--web-root=")) {
      const [val, nextIdx] = takeValue(argv, i, "--web-root");
      result.webRoot = val;
      i = nextIdx;
      continue;
    }
    if (raw === "--data-dir" || raw.startsWith("--data-dir=")) {
      const [val, nextIdx] = takeValue(argv, i, "--data-dir");
      result.dataDir = val;
      i = nextIdx;
      continue;
    }
    if (raw === "--auth" || raw.startsWith("--auth=")) {
      const [val, nextIdx] = takeValue(argv, i, "--auth");
      if (
        val !== "token" &&
        val !== "trusted-proxy" &&
        val !== "jwks" &&
        val !== "none"
      ) {
        throw new Error(
          `Invalid --auth mode "${val}". Expected token | trusted-proxy | jwks | none`,
        );
      }
      result.authMode = val;
      i = nextIdx;
      continue;
    }
    if (raw === "--token" || raw.startsWith("--token=")) {
      const [val, nextIdx] = takeValue(argv, i, "--token");
      result.token = val;
      i = nextIdx;
      continue;
    }
    if (raw === "--trusted-proxy-ip" || raw.startsWith("--trusted-proxy-ip=")) {
      const [val, nextIdx] = takeValue(argv, i, "--trusted-proxy-ip");
      result.trustedProxyIps.push(val);
      i = nextIdx;
      continue;
    }
    if (
      raw === "--allow-tailscale-user" ||
      raw.startsWith("--allow-tailscale-user=")
    ) {
      const [val, nextIdx] = takeValue(argv, i, "--allow-tailscale-user");
      result.allowTailscaleUsers.push(val);
      i = nextIdx;
      continue;
    }
    if (raw === "--jwks-url" || raw.startsWith("--jwks-url=")) {
      const [val, nextIdx] = takeValue(argv, i, "--jwks-url");
      result.jwksUrl = val;
      i = nextIdx;
      continue;
    }
    if (raw === "--jwt-issuer" || raw.startsWith("--jwt-issuer=")) {
      const [val, nextIdx] = takeValue(argv, i, "--jwt-issuer");
      result.jwtIssuer = val;
      i = nextIdx;
      continue;
    }
    if (raw === "--jwt-audience" || raw.startsWith("--jwt-audience=")) {
      const [val, nextIdx] = takeValue(argv, i, "--jwt-audience");
      result.jwtAudience = val;
      i = nextIdx;
      continue;
    }
    if (raw === "--auth-portal-url" || raw.startsWith("--auth-portal-url=")) {
      const [val, nextIdx] = takeValue(argv, i, "--auth-portal-url");
      result.authPortalUrl = val;
      i = nextIdx;
      continue;
    }
    if (raw.startsWith("-")) {
      throw new Error(`Unknown flag: ${raw}`);
    }
    if (!result.vaultPath) {
      result.vaultPath = resolve(raw);
    }
  }

  result.enableGit = explicitGit ?? !result.readOnly;
  return result;
}

export async function runServerCli(argv: readonly string[]): Promise<void> {
  const parsed = parseServerCliArgs(argv);
  if (parsed.help || !parsed.vaultPath) {
    printServerUsage();
    if (!parsed.help && !parsed.vaultPath) {
      process.exitCode = 1;
    }
    return;
  }

  if (parsed.authMode === "none") {
    console.warn(
      "[celestite-server] WARNING: Running with --auth=none disables authentication. Use only for local development.",
    );
    if (parsed.enableOrca) {
      console.warn(
        "[celestite-server] WARNING: --enable-orca is active with --auth=none! Anyone who can reach this server can send messages to your local Orca bots.",
      );
    }
  }

  const serverOptions: CelestiteServerOptions = {
    vaultPath: parsed.vaultPath,
    host: parsed.host,
    port: parsed.port,
    readOnly: parsed.readOnly,
    enableGit: parsed.enableGit,
    enableOrca: parsed.enableOrca,
    enableTerminal: parsed.enableTerminal,
    disableDirenv: parsed.disableDirenv,
    notistBin: parsed.notistBin,
    webRoot: parsed.webRoot,
    dataDir: parsed.dataDir,
    auth: {
      mode: parsed.authMode,
      token: parsed.token,
      trustedProxyIps: parsed.trustedProxyIps,
      allowTailscaleUsers: parsed.allowTailscaleUsers,
      jwksUrl: parsed.jwksUrl,
      jwtIssuer: parsed.jwtIssuer,
      jwtAudience: parsed.jwtAudience,
      authPortalUrl: parsed.authPortalUrl,
    },
  };

  const running = await startCelestiteServer(serverOptions);
  console.log(
    `[celestite-server] Listening on ${running.baseUrl} (read-only=${running.capabilities.readOnly}, auth=${running.auth.mode}, orca=${running.capabilities.orca}, terminal=${running.capabilities.terminal})`,
  );

  if (running.auth.mode === "token" && running.auth.token) {
    if (running.auth.tokenAutoGenerated) {
      console.log(`[celestite-server] Access token: ${running.auth.token}`);
    }
    const code = running.auth.issueExchangeCode();
    console.log(
      `[celestite-server] One-time login link: ${running.baseUrl}/auth/exchange?code=${code}`,
    );
  }

  const shutdown = () => {
    void running.close().finally(() => {
      process.exit(0);
    });
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

const isMainModule =
  typeof process !== "undefined" &&
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isMainModule) {
  void runServerCli(process.argv.slice(2)).catch((err) => {
    console.error(
      `[celestite-server] ${err instanceof Error ? err.message : String(err)}`,
    );
    process.exit(1);
  });
}
