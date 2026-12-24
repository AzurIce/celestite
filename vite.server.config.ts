import { chmodSync, existsSync } from "node:fs";
import { builtinModules } from "node:module";
import { resolve } from "node:path";
import { defineConfig, type Plugin } from "vite";
import { forbidElectronPlugin } from "./scripts/rendererPlugins";

const runtimeExternals = new Set([
  ...builtinModules,
  ...builtinModules.map((m) => `node:${m}`),
  "bun",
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
    target: "es2022",
    sourcemap: false,
    minify: false,
    rollupOptions: {
      external: (id) => runtimeExternals.has(id) || id.startsWith("bun:"),
      output: {
        format: "es",
        entryFileNames: "index.js",
      },
    },
  },
});
