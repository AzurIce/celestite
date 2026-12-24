import { cpSync, existsSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";
import solid from "@solidjs/vite-plugin";
import type { Plugin, PluginOption } from "vite";
import { grammarPlugin } from "./grammarPlugin";

export const OOXML_WASM_FILES = [
  "docx_parser_bg.wasm",
  "pptx_parser_bg.wasm",
  "xlsx_parser_bg.wasm",
] as const;

export function copyPdfJsAssets(outDir: string): Plugin {
  return {
    name: "copy-pdfjs-assets",
    closeBundle() {
      const srcRoot = resolve("node_modules/pdfjs-dist");
      const outRoot = resolve(outDir, "pdfjs");
      for (const dir of ["cmaps", "standard_fonts", "wasm", "iccs"]) {
        const src = resolve(srcRoot, dir);
        if (existsSync(src)) {
          cpSync(src, resolve(outRoot, dir), { recursive: true });
        }
      }
    },
  };
}

export function copyOoxmlAssets(outDir: string): Plugin {
  return {
    name: "copy-ooxml-assets",
    closeBundle() {
      const srcRoot = resolve("node_modules/@silurus/ooxml/dist");
      const outRoot = resolve(outDir, "ooxml");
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

export function createRendererPlugins(outDir: string): PluginOption[] {
  return [
    solid(),
    grammarPlugin(),
    copyPdfJsAssets(outDir),
    copyOoxmlAssets(outDir),
  ];
}

const WEB_CSP =
  "default-src 'self'; script-src 'self' https: 'unsafe-eval' 'wasm-unsafe-eval'; style-src 'self' https: 'unsafe-inline'; font-src 'self' https: data:; img-src 'self' https: http: data: blob:; media-src 'self' https: blob:; connect-src 'self' http: https: ws: wss: data: blob:; worker-src 'self' blob:; frame-src 'self' blob:";

export function webHtmlCspPlugin(): Plugin {
  return {
    name: "celestite-web-csp",
    transformIndexHtml(html) {
      return html.replace(
        /<meta\s+http-equiv="Content-Security-Policy"\s+content="[^"]*"\s*\/>/i,
        `<meta http-equiv="Content-Security-Policy" content="${WEB_CSP}" />`,
      );
    },
  };
}

/**
 * Build-time guard that fails the server build immediately if `electron`
 * appears anywhere in the module resolution graph or emitted bundle.
 */
export function forbidElectronPlugin(): Plugin {
  return {
    name: "forbid-electron-in-server",
    resolveId(source, importer) {
      if (source === "electron" || source.startsWith("electron/")) {
        throw new Error(
          `Forbidden Electron import "${source}" detected in headless server build` +
            (importer ? ` (imported by ${importer})` : ""),
        );
      }
      return null;
    },
    generateBundle(_options, bundle) {
      for (const [fileName, chunk] of Object.entries(bundle)) {
        if (chunk.type !== "chunk") continue;
        for (const imp of chunk.imports) {
          if (imp === "electron" || imp.startsWith("electron/")) {
            throw new Error(
              `Forbidden Electron import "${imp}" found in emitted chunk "${fileName}"`,
            );
          }
        }
        if (
          /\bfrom\s+["']electron(?:\/[^"']*)?["']/.test(chunk.code) ||
          /\brequire\(\s*["']electron(?:\/[^"']*)?["']\s*\)/.test(chunk.code)
        ) {
          throw new Error(
            `Forbidden Electron reference found in emitted server bundle "${fileName}"`,
          );
        }
      }
    },
  };
}
