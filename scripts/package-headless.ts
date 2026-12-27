#!/usr/bin/env bun
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

const DEFAULT_OUTPUT = resolve("release/celestite-server-dev.tar.gz");
const ARCHIVE_ROOT_NAME = "celestite-server";

interface PackageOptions {
  outFile: string;
}

function parseArgs(argv: readonly string[]): PackageOptions {
  let outFile = DEFAULT_OUTPUT;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--out" || arg === "-o") {
      const next = argv[++i];
      if (!next) {
        throw new Error(`Missing value for ${arg}`);
      }
      outFile = resolve(next);
      continue;
    }
    if (arg.startsWith("--out=")) {
      outFile = resolve(arg.slice("--out=".length));
      continue;
    }
    if (arg === "-h" || arg === "--help") {
      console.log(`Usage: bun run scripts/package-headless.ts [--out <path>]

Packages the pure-Bun headless Celestite server (zero Electron, zero Rust)
into a platform-independent tarball (default: release/celestite-server-dev.tar.gz).
`);
      process.exit(0);
    }
    throw new Error(`Unknown argument: ${arg}`);
  }
  return { outFile };
}

function assertExists(path: string, label: string): void {
  if (!existsSync(path)) {
    throw new Error(
      `Missing required headless build artifact (${label}): ${path}\nRun \`bun run build:headless\` first.`,
    );
  }
}

function assertNoElectronInServerBundle(serverBundlePath: string): void {
  const code = readFileSync(serverBundlePath, "utf8");
  const patterns = [
    /\bfrom\s+["']electron(?:\/[^"']*)?["']/,
    /\brequire\(\s*["']electron(?:\/[^"']*)?["']\s*\)/,
    /\bimport\(\s*["']electron(?:\/[^"']*)?["']\s*\)/,
  ];
  for (const pattern of patterns) {
    if (pattern.test(code)) {
      throw new Error(
        `Forbidden Electron reference matching ${pattern} found in ${serverBundlePath}`,
      );
    }
  }
}

function assertWebAssetsComplete(webDir: string): void {
  assertExists(join(webDir, "index.html"), "web index.html");
  assertExists(join(webDir, "pdfjs"), "web pdfjs/");
  assertExists(join(webDir, "ooxml"), "web ooxml/");
  assertExists(
    join(webDir, "notist-wasm/notist_html_wasm_bg.wasm"),
    "web notist-wasm/notist_html_wasm_bg.wasm",
  );
  assertExists(join(webDir, "grammars"), "web grammars/");
  const assetsDir = join(webDir, "assets");
  assertExists(assetsDir, "web assets/");
  const hasKatexFont = readdirSync(assetsDir).some(
    (name) => name.startsWith("KaTeX_") && name.endsWith(".woff2"),
  );
  if (!hasKatexFont) {
    throw new Error(
      `Expected offline KaTeX .woff2 font files in ${assetsDir}, none found`,
    );
  }
}

function buildHeadlessReadme(version: string, commitSha: string): string {
  const commitLine = commitSha ? `\nCommit: \`${commitSha}\`\n` : "";
  return `# Celestite Headless Server

Pure-Bun headless HTTP/WebSocket server and web UI bundle (zero Electron, zero Rust).${commitLine}
Version: \`${version}\`

## Requirements

- [Bun](https://bun.sh) >= 1.2
- Optional: \`notist\` on \`PATH\` (or \`--notist-bin <path>\`) for Notist rendering & slide preview
- Optional: \`celestite-pty-host\` via \`CELESTITE_PTY_HOST_BIN\` if using \`--enable-terminal\`

## Quick Start

\`\`\`sh
# Unpack
tar -xzf celestite-server-dev.tar.gz
cd celestite-server

# Start read-only server with token auth (default: 127.0.0.1:4711)
bun bin/celestite-server.mjs /path/to/vault

# Or via the unified CLI wrapper
bun bin/celestite.mjs serve /path/to/vault --host 0.0.0.0 --port 4711

# Allow writes + git status + explicit token
bun bin/celestite-server.mjs /path/to/vault --allow-write --token "<secret>"

# Show all flags
bun bin/celestite-server.mjs --help
\`\`\`

## Contents

- \`bin/celestite-server.mjs\` — Direct headless server launcher
- \`bin/celestite.mjs\` — Unified CLI (\`serve <vault-dir>\` subcommand)
- \`out/server/index.js\` — Self-contained Bun server bundle
- \`out/web/\` — Prebuilt web/PWA assets (PDF.js, OOXML, Tree-sitter grammars, offline KaTeX fonts)
`;
}

function main(): void {
  const { outFile } = parseArgs(process.argv.slice(2));
  const repoRoot = resolve(".");
  const serverEntry = join(repoRoot, "out/server/index.js");
  const webDir = join(repoRoot, "out/web");
  const serverBin = join(repoRoot, "bin/celestite-server.mjs");
  const cliBin = join(repoRoot, "bin/celestite.mjs");
  const rootPkgPath = join(repoRoot, "package.json");

  assertExists(serverEntry, "out/server/index.js");
  assertExists(webDir, "out/web");
  assertExists(serverBin, "bin/celestite-server.mjs");
  assertExists(cliBin, "bin/celestite.mjs");
  assertNoElectronInServerBundle(serverEntry);
  assertWebAssetsComplete(webDir);

  const rootPkg = JSON.parse(readFileSync(rootPkgPath, "utf8")) as {
    version?: string;
  };
  const version = rootPkg.version ?? "0.1.0";
  const commitSha = process.env.GITHUB_SHA?.trim() ?? "";

  const stageParent = mkdtempSync(join(tmpdir(), "celestite-headless-stage-"));
  try {
    const stageDir = join(stageParent, ARCHIVE_ROOT_NAME);
    mkdirSync(join(stageDir, "bin"), { recursive: true });
    mkdirSync(join(stageDir, "out/server"), { recursive: true });

    cpSync(serverEntry, join(stageDir, "out/server/index.js"));
    chmodSync(join(stageDir, "out/server/index.js"), 0o755);

    cpSync(webDir, join(stageDir, "out/web"), { recursive: true });

    cpSync(serverBin, join(stageDir, "bin/celestite-server.mjs"));
    chmodSync(join(stageDir, "bin/celestite-server.mjs"), 0o755);

    cpSync(cliBin, join(stageDir, "bin/celestite.mjs"));
    chmodSync(join(stageDir, "bin/celestite.mjs"), 0o755);

    const minimalPkg = {
      name: "celestite-server",
      version,
      private: true,
      type: "module",
      description: "Celestite pure-Bun headless server bundle",
      bin: {
        celestite: "./bin/celestite.mjs",
        "celestite-server": "./bin/celestite-server.mjs",
      },
    };
    writeFileSync(
      join(stageDir, "package.json"),
      `${JSON.stringify(minimalPkg, null, 2)}\n`,
      "utf8",
    );
    writeFileSync(
      join(stageDir, "README.md"),
      buildHeadlessReadme(version, commitSha),
      "utf8",
    );

    mkdirSync(dirname(outFile), { recursive: true });
    const tmpTar = `${outFile}.tmp-${process.pid}`;
    const tar = spawnSync(
      "tar",
      ["-czf", tmpTar, "-C", stageParent, ARCHIVE_ROOT_NAME],
      { stdio: "inherit" },
    );
    if (tar.error) {
      rmSync(tmpTar, { force: true });
      throw tar.error;
    }
    if (tar.status !== 0) {
      rmSync(tmpTar, { force: true });
      throw new Error(`tar exited with code ${tar.status}`);
    }

    rmSync(outFile, { force: true });
    cpSync(tmpTar, outFile);
    rmSync(tmpTar, { force: true });

    const sizeBytes = statSync(outFile).size;
    const sizeMiB = (sizeBytes / (1024 * 1024)).toFixed(2);
    console.log(
      `[package-headless] Wrote ${basename(outFile)} (${sizeMiB} MiB) -> ${outFile}`,
    );
  } finally {
    rmSync(stageParent, { recursive: true, force: true });
  }
}

main();
