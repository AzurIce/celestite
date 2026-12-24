#!/usr/bin/env bun
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..");
const builtEntry = resolve(repoRoot, "out/server/index.js");
const bunBin = process.versions.bun ? process.execPath : "bun";

if (!existsSync(builtEntry)) {
  console.error(
    "[celestite-server] Built bundle not found at out/server/index.js.\n" +
      "Run `bun run build:headless` first.",
  );
  process.exit(1);
}

const mod = await import(pathToFileURL(builtEntry).href);
if (typeof mod.runServerCli === "function") {
  await mod.runServerCli(process.argv.slice(2));
} else {
  const child = spawn(bunBin, [builtEntry, ...process.argv.slice(2)], {
    stdio: "inherit",
  });
  child.on("exit", (code) => process.exit(code ?? 0));
}
