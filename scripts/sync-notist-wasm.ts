#!/usr/bin/env bun
import { execSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const sourceDir = resolve(
  process.argv[2] ||
    process.env.NOTIST_HTML_WASM_DIR ||
    resolve("..", "notist", "crates", "notist-html-wasm"),
);
const distDir = join(sourceDir, "dist");
const targetDir = resolve("vendor/notist-html-wasm");
const targetDistDir = join(targetDir, "dist");

const requiredFiles = [
  "index.js",
  "index.d.ts",
  "types.d.ts",
  "notist_html_wasm_bg.wasm",
];

if (!existsSync(join(sourceDir, "package.json"))) {
  throw new Error(
    `Missing package.json in ${sourceDir}. Pass the path to notist/crates/notist-html-wasm or set NOTIST_HTML_WASM_DIR.`,
  );
}
for (const file of requiredFiles) {
  if (!existsSync(join(distDir, file))) {
    throw new Error(
      `Missing ${join(distDir, file)}. Run \`bun run build\` inside ${sourceDir} first.`,
    );
  }
}

mkdirSync(targetDistDir, { recursive: true });
cpSync(join(sourceDir, "package.json"), join(targetDir, "package.json"));
for (const file of requiredFiles) {
  cpSync(join(distDir, file), join(targetDistDir, file));
}

try {
  const rev = execSync("git rev-parse HEAD", {
    cwd: sourceDir,
    encoding: "utf8",
  }).trim();
  if (rev) {
    writeFileSync(join(targetDir, "REVISION"), `${rev}\n`, "utf8");
  }
} catch {
  // Ignore if sourceDir is not inside a git checkout
}

console.log(`[sync-notist-wasm] Synced ${sourceDir} -> ${targetDir}`);
