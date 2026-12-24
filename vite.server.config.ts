import { chmodSync, existsSync } from "node:fs";
import { builtinModules } from "node:module";
import { resolve } from "node:path";
import { defineConfig, type Plugin } from "vite";
import { forbidElectronPlugin } from "./scripts/rendererPlugins";

const nodeExternals = new Set([
  ...builtinModules,
  ...builtinModules.map((m) => `node:${m}`),
]);

function makeServerExecutablePlugin(outFile: string): Plugin {
  return {
    name: "chmod-server-bundle",
    closeBundle() {
      if (existsSync(outFile)) {
        chmodSync(outFile, 0o755);
      }
    },
  };
}

const outDir = resolve("out/server");
const outFile = resolve(outDir, "index.js");

export default defineConfig({
  resolve: {
    alias: {
      "@shared": resolve("src/shared"),
    },
  },
  plugins: [forbidElectronPlugin(), makeServerExecutablePlugin(outFile)],
  build: {
    outDir,
    emptyOutDir: true,
    ssr: resolve("src/server/cli.ts"),
    target: "node22",
    sourcemap: false,
    minify: false,
    rollupOptions: {
      external: (id) => nodeExternals.has(id),
      output: {
        format: "es",
        entryFileNames: "index.js",
      },
    },
  },
});
