import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  renameSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { defineConfig } from "electron-vite";
import { grammarPlugin } from "./scripts/grammarPlugin";
import solid from "@solidjs/vite-plugin";

const OOXML_WASM_FILES = [
  "docx_parser_bg.wasm",
  "pptx_parser_bg.wasm",
  "xlsx_parser_bg.wasm",
] as const;

function copyPtyHostBinary() {
  return {
    name: "copy-pty-host-binary",
    closeBundle() {
      const binName =
        process.platform === "win32"
          ? "celestite-pty-host.exe"
          : "celestite-pty-host";
      const candidates = [
        process.env.CARGO_TARGET_DIR
          ? join(process.env.CARGO_TARGET_DIR, "release", binName)
          : "",
        resolve("target/release", binName),
        join(homedir(), ".cache/celestite-target/release", binName),
        process.env.CARGO_TARGET_DIR
          ? join(process.env.CARGO_TARGET_DIR, "debug", binName)
          : "",
        resolve("target/debug", binName),
      ].filter(Boolean);

      const src = candidates.find((p) => existsSync(p));
      if (!src) return;
      const outDir = resolve("out/bin");
      mkdirSync(outDir, { recursive: true });
      const dest = join(outDir, binName);
      const tmpDest = `${dest}.tmp-${process.pid}`;
      copyFileSync(src, tmpDest);
      renameSync(tmpDest, dest);
    },
  };
}

function copyMcpBridgeScript() {
  return {
    name: "copy-mcp-bridge-script",
    closeBundle() {
      const src = resolve("scripts/celestite-mcp-bridge.mjs");
      if (!existsSync(src)) return;
      const outDir = resolve("out/bin");
      mkdirSync(outDir, { recursive: true });
      const dest = join(outDir, "celestite-mcp-bridge.mjs");
      const tmpDest = `${dest}.tmp-${process.pid}`;
      copyFileSync(src, tmpDest);
      chmodSync(tmpDest, 0o755);
      renameSync(tmpDest, dest);
    },
  };
}

function copyPdfJsAssets() {
  return {
    name: "copy-pdfjs-assets",
    closeBundle() {
      const srcRoot = resolve("node_modules/pdfjs-dist");
      const outRoot = resolve("out/renderer/pdfjs");
      for (const dir of ["cmaps", "standard_fonts", "wasm", "iccs"]) {
        const src = resolve(srcRoot, dir);
        if (existsSync(src)) {
          cpSync(src, resolve(outRoot, dir), { recursive: true });
        }
      }
    },
  };
}

function copyOoxmlAssets() {
  return {
    name: "copy-ooxml-assets",
    closeBundle() {
      const srcRoot = resolve("node_modules/@silurus/ooxml/dist");
      const outRoot = resolve("out/renderer/ooxml");
      mkdirSync(outRoot, { recursive: true });
      for (const file of OOXML_WASM_FILES) {
        const src = resolve(srcRoot, file);
        if (existsSync(src)) {
          cpSync(src, resolve(outRoot, file));
        }
      }
    },
  };
}

export default defineConfig({
  main: {
    resolve: {
      alias: {
        "@shared": resolve("src/shared"),
      },
    },
    plugins: [copyPtyHostBinary(), copyMcpBridgeScript()],
  },
  preload: {
    resolve: {
      alias: {
        "@shared": resolve("src/shared"),
      },
    },
    build: {
      rollupOptions: {
        output: {
          format: "cjs",
          entryFileNames: "[name].cjs",
        },
      },
    },
  },
  renderer: {
    // The first import comes from a lazy worker. Discover it at startup so
    // opening the first text editor does not trigger a dev-server reload.
    optimizeDeps: { include: ["web-tree-sitter"] },
    worker: { format: "es" },
    resolve: {
      alias: {
        "@renderer": resolve("src/renderer/src"),
        "@shared": resolve("src/shared"),
      },
    },
    plugins: [solid(), grammarPlugin(), copyPdfJsAssets(), copyOoxmlAssets()],
  },
});
