import { resolve } from "node:path";
import { defineConfig } from "vite";
import {
  createRendererPlugins,
  webHtmlCspPlugin,
} from "./scripts/rendererPlugins";

const outDir = resolve("out/web");

export default defineConfig({
  root: resolve("src/renderer"),
  base: "/",
  optimizeDeps: { include: ["web-tree-sitter"] },
  worker: { format: "es" },
  resolve: {
    alias: {
      "@renderer": resolve("src/renderer/src"),
      "@shared": resolve("src/shared"),
    },
  },
  plugins: [...createRendererPlugins(outDir), webHtmlCspPlugin()],
  build: {
    outDir,
    emptyOutDir: true,
  },
  server: {
    port: 5173,
    proxy: {
      "/api": {
        target: "http://127.0.0.1:4711",
        changeOrigin: true,
      },
      "/auth": {
        target: "http://127.0.0.1:4711",
        changeOrigin: true,
      },
    },
  },
});
