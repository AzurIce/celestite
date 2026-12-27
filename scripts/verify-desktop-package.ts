#!/usr/bin/env bun
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

function resolveResourcesDir(explicitPath?: string): {
  resourcesDir: string;
  platform: NodeJS.Platform;
} {
  if (explicitPath) {
    const abs = resolve(explicitPath);
    // Accept either the app root (linux-unpacked / win-unpacked / Celestite.app)
    // or the resources directory directly.
    const candidates: Array<{ dir: string; platform: NodeJS.Platform }> = [
      { dir: join(abs, "Contents", "Resources"), platform: "darwin" },
      { dir: join(abs, "resources"), platform: process.platform },
      { dir: abs, platform: process.platform },
    ];
    for (const c of candidates) {
      if (existsSync(join(c.dir, "app", "package.json"))) {
        return { resourcesDir: c.dir, platform: c.platform };
      }
    }
    throw new Error(
      `Could not find unpacked resources/app/package.json under: ${abs}`,
    );
  }

  const autoCandidates: Array<{ dir: string; platform: NodeJS.Platform }> = [
    {
      dir: resolve("release/mac-arm64/Celestite.app/Contents/Resources"),
      platform: "darwin",
    },
    {
      dir: resolve("release/mac/Celestite.app/Contents/Resources"),
      platform: "darwin",
    },
    { dir: resolve("release/linux-unpacked/resources"), platform: "linux" },
    { dir: resolve("release/win-unpacked/resources"), platform: "win32" },
  ];

  for (const c of autoCandidates) {
    if (existsSync(c.dir)) {
      return { resourcesDir: c.dir, platform: c.platform };
    }
  }

  throw new Error(
    "No unpacked desktop build found under release/ (expected mac-arm64/Celestite.app, linux-unpacked, or win-unpacked).",
  );
}

function assertFile(path: string, label: string): void {
  if (!existsSync(path) || !statSync(path).isFile()) {
    throw new Error(`Missing required desktop file (${label}): ${path}`);
  }
}

function assertDir(path: string, label: string): void {
  if (!existsSync(path) || !statSync(path).isDirectory()) {
    throw new Error(`Missing required desktop directory (${label}): ${path}`);
  }
}

function main(): void {
  const targetArg = process.argv[2];
  const { resourcesDir, platform } = resolveResourcesDir(targetArg);
  const appDir = join(resourcesDir, "app");

  // 1. Package manifest (must preserve ESM type + main entry)
  const pkgPath = join(appDir, "package.json");
  assertFile(pkgPath, "app/package.json");
  const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as {
    type?: string;
    main?: string;
  };
  if (pkg.type !== "module") {
    throw new Error(
      `Expected packaged package.json to have "type": "module", got ${JSON.stringify(pkg.type)}`,
    );
  }
  if (pkg.main !== "./out/main/index.js") {
    throw new Error(
      `Expected packaged package.json to have "main": "./out/main/index.js", got ${JSON.stringify(pkg.main)}`,
    );
  }

  // 2. Main, preload, renderer bundles
  assertFile(join(appDir, "out/main/index.js"), "out/main/index.js");
  assertFile(join(appDir, "out/preload/index.cjs"), "out/preload/index.cjs");
  assertFile(
    join(appDir, "out/renderer/index.html"),
    "out/renderer/index.html",
  );
  assertDir(join(appDir, "out/renderer/pdfjs"), "out/renderer/pdfjs");
  assertDir(join(appDir, "out/renderer/ooxml"), "out/renderer/ooxml");
  assertFile(
    join(appDir, "out/renderer/notist-wasm/notist_html_wasm_bg.wasm"),
    "out/renderer/notist-wasm/notist_html_wasm_bg.wasm",
  );
  assertDir(join(appDir, "out/renderer/grammars"), "out/renderer/grammars");

  const assetsDir = join(appDir, "out/renderer/assets");
  assertDir(assetsDir, "out/renderer/assets");
  const hasKatexFont = readdirSync(assetsDir).some(
    (name) => name.startsWith("KaTeX_") && name.endsWith(".woff2"),
  );
  if (!hasKatexFont) {
    throw new Error(`Missing offline KaTeX .woff2 font assets in ${assetsDir}`);
  }

  // 3. MCP bridge script at join(import.meta.dirname, "../bin/celestite-mcp-bridge.mjs")
  //    matching src/core/orcaBridge.ts#resolveMcpBridgeScriptPath()
  const mcpBridgePath = join(appDir, "out/bin/celestite-mcp-bridge.mjs");
  assertFile(mcpBridgePath, "out/bin/celestite-mcp-bridge.mjs");

  // 4. Rust PTY host sidecar at join(process.resourcesPath, "bin", binName)
  //    matching src/core/terminal.ts#resolvePtyHostBinaryCandidates()
  const ptyHostName =
    platform === "win32" ? "celestite-pty-host.exe" : "celestite-pty-host";
  const ptyHostPath = join(resourcesDir, "bin", ptyHostName);
  assertFile(ptyHostPath, `resources/bin/${ptyHostName}`);
  if (platform !== "win32") {
    const mode = statSync(ptyHostPath).mode;
    if ((mode & 0o111) === 0) {
      throw new Error(
        `PTY host binary is not executable (mode ${mode.toString(8)}): ${ptyHostPath}`,
      );
    }
  }

  // 5. Ensure node_modules is not needlessly bundled into resources/app
  const bundledNodeModules = join(appDir, "node_modules");
  if (existsSync(bundledNodeModules)) {
    throw new Error(
      `Unexpected node_modules directory inside packaged app (should be excluded): ${bundledNodeModules}`,
    );
  }

  console.log(
    `[verify-desktop-package] OK (${platform}): ${resourcesDir}\n` +
      `  - main: ${join(appDir, "out/main/index.js")}\n` +
      `  - preload: ${join(appDir, "out/preload/index.cjs")}\n` +
      `  - renderer: pdfjs/, ooxml/, grammars/, KaTeX fonts present\n` +
      `  - mcp-bridge: ${mcpBridgePath}\n` +
      `  - pty-host: ${ptyHostPath}`,
  );
}

main();
