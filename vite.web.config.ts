import { existsSync, renameSync } from "node:fs";
import { resolve } from "node:path";
import { defineConfig, type Plugin } from "vite";
import {
  createRendererPlugins,
  webHtmlCspPlugin,
} from "./scripts/rendererPlugins";

const outDir = resolve("out/web");

/**
 * Uses `src/renderer/index.web.html` as the web/PWA entry while emitting
 * `out/web/index.html` (leaving `src/renderer/index.html` untouched for Electron).
 */
function renameWebHtmlPlugin(): Plugin {
  return {
    name: "celestite-rename-web-html",
    configureServer(server) {
      server.middlewares.use((req, _res, next) => {
        if (req.url === "/" || req.url?.startsWith("/?")) {
          req.url = req.url.replace(/^\/(\?|$)/, "/index.web.html$1");
        }
        next();
      });
    },
    closeBundle() {
      const src = resolve(outDir, "index.web.html");
      const dest = resolve(outDir, "index.html");
      if (existsSync(src)) {
        renameSync(src, dest);
      }
    },
  };
}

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
  plugins: [
    ...createRendererPlugins(outDir),
    webHtmlCspPlugin(),
    renameWebHtmlPlugin(),
  ],
  build: {
    outDir,
    emptyOutDir: true,
    rollupOptions: {
      input: resolve("src/renderer/index.web.html"),
    },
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
