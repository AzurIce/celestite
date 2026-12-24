#!/usr/bin/env bun
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..");
const args = process.argv.slice(2);
const bunBin = process.versions.bun ? process.execPath : "bun";

async function runHeadlessServer(serverArgs) {
  const builtEntry = resolve(repoRoot, "out/server/index.js");
  if (existsSync(builtEntry)) {
    const mod = await import(pathToFileURL(builtEntry).href);
    if (typeof mod.runServerCli === "function") {
      await mod.runServerCli(serverArgs);
      return;
    }
    // Fallback: spawn bun directly on the built bundle
    const child = spawn(bunBin, [builtEntry, ...serverArgs], {
      stdio: "inherit",
    });
    child.on("exit", (code) => process.exit(code ?? 0));
    return;
  }

  console.error(
    "[celestite] Headless server bundle not found at out/server/index.js.\n" +
      "Run `bun run build:headless` (or `bun run dev:server -- <vault>`) first.",
  );
  process.exit(1);
}

function runDesktopElectron(desktopArgs) {
  const mainEntry = resolve(repoRoot, "out/main/index.js");
  const explicitElectronBin = process.env.ELECTRON_EXEC_PATH?.trim() || "";
  const localElectronBin = resolve(repoRoot, "node_modules/.bin/electron");

  if (!existsSync(mainEntry)) {
    console.error(
      "[celestite] Desktop Electron shell is not installed or built in this headless-only environment.\n" +
        "Use `bun bin/celestite.mjs serve <vault-dir>` (or `celestite serve <vault-dir>`) to start the headless web server, or build desktop with `bun run build:electron`.",
    );
    process.exit(1);
  }

  if (explicitElectronBin) {
    if (!existsSync(explicitElectronBin)) {
      console.error(
        `[celestite] ELECTRON_EXEC_PATH does not exist: ${explicitElectronBin}`,
      );
      process.exit(1);
    }
    const child = spawn(explicitElectronBin, [mainEntry, ...desktopArgs], {
      stdio: "inherit",
    });
    child.on("exit", (code) => process.exit(code ?? 0));
    return;
  }

  if (!existsSync(localElectronBin)) {
    console.error(
      "[celestite] Desktop Electron shell is not installed or built in this headless-only environment.\n" +
        "Use `bun bin/celestite.mjs serve <vault-dir>` (or `celestite serve <vault-dir>`) to start the headless web server, or build desktop with `bun run build:electron`.",
    );
    process.exit(1);
  }

  const child = spawn(bunBin, [localElectronBin, mainEntry, ...desktopArgs], {
    stdio: "inherit",
  });
  child.on("exit", (code) => process.exit(code ?? 0));
}

if (args[0] === "serve") {
  void runHeadlessServer(args.slice(1)).catch((err) => {
    console.error(
      `[celestite] ${err instanceof Error ? err.message : String(err)}`,
    );
    process.exit(1);
  });
} else {
  runDesktopElectron(args);
}
