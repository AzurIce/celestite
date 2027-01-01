import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createWebCapabilities } from "../../../shared/capabilities";
import { NotistClient } from "../notist/client";
import type { EvaluateDocumentResponse } from "../notist/types";
import {
  createHttpAssetUrlResolver,
  getTransport,
  setTransport,
  type CelestiteTransport,
} from "../transport";

describe("MobilePackageViewHost & HTTP view discovery", () => {
  const prevWindow = (globalThis as { window?: unknown }).window;

  afterEach(() => {
    setTransport(null);
    if (prevWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = prevWindow;
    }
  });

  test("mobile package view modules never import CodeMirror, xterm, or desktop Workbench", () => {
    const mobileFiles = [
      "src/renderer/src/mobile/MobilePackageViewHost.tsx",
      "src/renderer/src/mobile/MobileDocumentView.tsx",
      "src/renderer/src/mobile/MobileReaderApp.tsx",
    ];
    for (const rel of mobileFiles) {
      const src = readFileSync(resolve(rel), "utf8");
      expect(src).not.toMatch(/from\s+["']@codemirror\//);
      expect(src).not.toMatch(/from\s+["']@xterm\//);
      expect(src).not.toMatch(/from\s+["']\.\.\/workbench\/EditorHost/);
      expect(src).not.toMatch(/from\s+["']\.\.\/workbench\/tabs/);
    }
  });

  test("discovers both notist/view::View and celestite::View over HTTP /api/notist/evaluate without WS LSP", async () => {
    (globalThis as { window?: unknown }).window = {};
    const evalResponse: EvaluateDocumentResponse = {
      version: 1,
      irVersion: 1,
      ir: {
        kind: "document",
        span: { start: 0, end: 20 },
        attrs: [
          {
            type: "struct",
            module: "notist/view/lib.not",
            name: "View",
            structKind: "named",
            fields: [
              ["id", { type: "string", value: "demo" }],
              ["title", { type: "string", value: "Demo View" }],
              [
                "entry",
                {
                  type: "path",
                  value: {
                    root: "package",
                    package: "path+/pkg/demo-view",
                    rel: "dist/view.js",
                  },
                },
              ],
            ],
          },
        ],
        body: {
          kind: "paragraph",
          span: { start: 0, end: 20 },
          content: { kind: "text", value: "Hello", span: { start: 0, end: 5 } },
        },
      },
      title: "Demo",
      manifest: {
        dependencies: { demo: "path+/pkg/demo-view#lib.not" },
        verifiedPackageMounts: [
          {
            packageId: "path+/pkg/demo-view",
            rel: "dist/view.js",
            mountRel: "_notist/pkgs/demo-view-abcdef12/dist/view.js",
          },
        ],
      },
      error: null,
      missingImports: [],
      missingData: [],
    };

    const base = getTransport();
    const httpOnlyTransport: CelestiteTransport = {
      ...base,
      capabilities: createWebCapabilities({
        readOnly: true,
        lspFull: false,
        notistRender: true,
      }),
      assets: createHttpAssetUrlResolver(""),
      evaluateNotistDocument: async () => evalResponse,
    };
    setTransport(httpOnlyTransport);

    const importedUrls: string[] = [];
    const client = new NotistClient({
      importModule: async (url) => {
        importedUrls.push(url);
        return {
          celestiteView: {
            id: "demo",
            title: "Demo View",
            mount: () => ({ dispose() {} }),
          },
        };
      },
    });

    const views = await client.discoverDocumentViews("/vault", "notes/demo.md");
    expect(views).toHaveLength(1);
    expect(views[0]?.definition.title).toBe("Demo View");
    expect(views[0]?.editorId).toBe("notist-pkg-view:view:demo");
    expect(importedUrls).toEqual([
      "/api/files/_notist/pkgs/demo-view-abcdef12/dist/view.js",
    ]);
  });

  test("probeDocumentViews distinguishes authoritative view removal from evaluation errors", async () => {
    (globalThis as { window?: unknown }).window = {};
    let evalImpl: () => Promise<EvaluateDocumentResponse | null> =
      async () => ({
        version: 1,
        irVersion: 1,
        ir: {
          kind: "document",
          span: { start: 0, end: 5 },
          attrs: [],
          body: {
            kind: "paragraph",
            span: { start: 0, end: 5 },
            content: {
              kind: "text",
              value: "Plain",
              span: { start: 0, end: 5 },
            },
          },
        },
        title: "Plain",
        manifest: {},
        error: null,
        missingImports: [],
        missingData: [],
      });

    const base = getTransport();
    setTransport({
      ...base,
      capabilities: createWebCapabilities({
        readOnly: true,
        lspFull: false,
        notistRender: true,
      }),
      assets: createHttpAssetUrlResolver(""),
      evaluateNotistDocument: async () => evalImpl(),
    });

    const client = new NotistClient();

    // Clean evaluation with no @!View -> authoritative: true (safe to fall back & clear stale view)
    const removedRes = await client.probeDocumentViews("/vault", "notes/a.md");
    expect(removedRes).toEqual({
      views: [],
      authoritative: true,
      declaredEditorIds: [],
    });

    // Evaluation error -> authoritative: false (preserve persisted view preference)
    evalImpl = async () => ({
      version: 1,
      irVersion: 1,
      ir: null,
      title: null,
      manifest: {},
      error: "Transient parse error",
      missingImports: [],
      missingData: [],
    });
    const errorRes = await client.probeDocumentViews("/vault", "notes/b.md");
    expect(errorRes.authoritative).toBe(false);

    // Network/transport rejection -> authoritative: false
    evalImpl = async () => {
      throw new Error("Offline");
    };
    const netErrRes = await client.probeDocumentViews("/vault", "notes/c.md");
    expect(netErrRes.authoritative).toBe(false);
  });
});
