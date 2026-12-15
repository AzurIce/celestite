import { cpSync, existsSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { defineConfig } from "electron-vite";
import solid from "@solidjs/vite-plugin";

const OOXML_WASM_FILES = [
  "docx_parser_bg.wasm",
  "pptx_parser_bg.wasm",
  "xlsx_parser_bg.wasm",
] as const;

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
    resolve: {
      alias: {
        "@renderer": resolve("src/renderer/src"),
        "@shared": resolve("src/shared"),
      },
    },
    plugins: [solid(), copyPdfJsAssets(), copyOoxmlAssets()],
  },
});
