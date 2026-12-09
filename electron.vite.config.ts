import { cpSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import { defineConfig } from "electron-vite";
import solid from "@solidjs/vite-plugin";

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
    plugins: [solid(), copyPdfJsAssets()],
  },
});
