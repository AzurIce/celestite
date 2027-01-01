import { afterEach, describe, expect, test } from "bun:test";
import { extractHeadingsFromWireIr } from "../../../shared/notistWireHeadings";
import {
  codeHighlightCache,
  makeCodeHighlightKey,
} from "../highlighting/codeBlocks";
import {
  createElectronAssetUrlResolver,
  createHttpAssetUrlResolver,
} from "../transport/assets";
import { HttpStatusError, isAuthStatusError } from "../transport/httpTransport";
import {
  createCelestiteViewHost,
  extractDeclaredViewsFromEvaluate,
  resolvePackageViewResourcePath,
} from "./packageViews";
import type {
  BlockWire,
  EvaluateDocumentResponse,
  RenderManifest,
} from "./types";
import {
  buildTagOverrideHook,
  fetchNotistWasmResponse,
  getBundledNotistHtmlWasmUrl,
  getNotistHtmlWasm,
  renderEvaluatedDocumentWithWasm,
  renderEvaluatedWidgetWithWasm,
  resolveBrowserNotistWasmInput,
} from "./wasmRenderer";

function sampleDocWire(): BlockWire {
  return {
    kind: "document",
    span: { start: 0, end: 80 },
    attrs: [
      {
        type: "struct",
        module: "notist/view/lib.not",
        name: "View",
        structKind: "named",
        fields: [
          ["id", { type: "string", value: "slides" }],
          ["title", { type: "string", value: "Slides" }],
          [
            "entry",
            {
              type: "path",
              value: {
                root: "package",
                package: "path+/pkg/notist-slides",
                rel: "dist/slides-view.js",
              },
            },
          ],
        ],
      },
      {
        type: "struct",
        module: "path+/pkg/celestite#lib.not",
        name: "View",
        structKind: "named",
        fields: [
          ["id", { type: "string", value: "timeline" }],
          ["title", { type: "string", value: "Timeline" }],
          [
            "entry",
            {
              type: "path",
              value: {
                root: "workspace",
                rel: "views/timeline.js",
              },
            },
          ],
        ],
      },
    ],
    body: {
      kind: "fragment",
      span: { start: 0, end: 80 },
      children: [
        {
          kind: "heading",
          level: 1,
          span: { start: 0, end: 12 },
          title: {
            kind: "text",
            value: "Hello World",
            span: { start: 2, end: 12 },
          },
        },
        {
          kind: "codeBlock",
          lang: "rust",
          text: "fn main() {}",
          span: { start: 14, end: 38 },
        },
        {
          kind: "custom",
          module: "components/card.not",
          name: "Card",
          span: { start: 40, end: 70 },
          props: [["title", { kind: "string", value: "Demo" }]],
        },
      ],
    },
  };
}

describe("@notist/html-wasm singleton renderer & tag override", () => {
  afterEach(() => {
    codeHighlightCache.clear();
  });

  test("renders lossless Wire IR with sourceMap, hot-reload tagMap, and synchronous LRU highlight hit", async () => {
    const ir = sampleDocWire();
    const manifest: RenderManifest = {
      components: [
        {
          tag: "notist-components-card",
          modulePath: "components/card.not",
          name: "Card",
          entryPath: "components/card.js",
          scriptCandidates: ["components/card.js"],
        },
      ],
      componentTags: {
        "components/card.not::Card": "notist-components-card",
      },
    };
    const tagMap = new Map([
      ["notist-components-card", "notist-components-card-r3"],
    ]);

    const key = makeCodeHighlightKey("rust", "fn main() {}");
    codeHighlightCache.set(
      key,
      '<span class="cm-hl-keyword">fn</span> <span class="cm-hl-function">main</span>() {}',
    );

    const source =
      '# Hello World\n\n```rust\nfn main() {}\n```\n#Card("Demo")\n';
    const res = await renderEvaluatedDocumentWithWasm({
      ir,
      manifest,
      docPath: "notes/demo.md",
      assetBaseUrl: "celestite-file://workspace/",
      source,
      sourceMap: true,
      tagMap,
    });

    expect(res.headings.length).toBe(1);
    expect(res.headings[0]?.text).toBe("Hello World");
    expect(res.headings[0]?.id).toBe("hello-world");
    expect(res.html).toContain("data-notist-line=");
    expect(res.html).toContain('<span class="cm-hl-keyword">fn</span>');
    // Tag rewritten directly in Rust via hooks.webComponentTag
    expect(res.html).toContain("<notist-components-card-r3");
    expect(res.html).not.toContain("<notist-components-card ");
  });

  test("renders inline and block widget IR slots via renderEvaluatedWidgetWithWasm", async () => {
    const html = await renderEvaluatedWidgetWithWasm({
      ir: {
        level: "inline",
        value: {
          kind: "wikiLink",
          target: "guide#intro",
          span: { start: 0, end: 15 },
          label: { kind: "text", value: "Guide", span: { start: 2, end: 7 } },
        },
      },
      manifest: {
        wikilinkHrefs: { "guide#intro": "docs/guide.md#intro" },
      },
      docPath: "notes/demo.md",
      assetBaseUrl: "celestite-file://workspace/",
    });

    expect(html).toContain("docs/guide.md#intro");
    expect(html).toContain("Guide");
  });

  test("buildTagOverrideHook respects custom user hook before hot-reload tagMap", () => {
    const manifest: RenderManifest = {
      componentTags: { "ui.not::Box": "notist-ui-box" },
    };
    const tagMap = new Map([["notist-ui-box", "notist-ui-box-r2"]]);
    const hook = buildTagOverrideHook(manifest, tagMap, (_mod, name) =>
      name === "Special" ? "custom-special" : null,
    );
    expect(hook?.("ui.not", "Box")).toBe("notist-ui-box-r2");
    expect(hook?.("ui.not", "Special")).toBe("custom-special");
    expect(hook?.("ui.not", "Unknown")).toBeNull();
  });

  test("resolves local celestite-file WASM only for Electron/localBundledAssets and uses bundled hashed URL + 401 auth detection for web/mobile", async () => {
    const electronAssets = createElectronAssetUrlResolver();
    expect(electronAssets.notistHtmlWasmUrl()).toBe(
      "celestite-file://notist-wasm/notist_html_wasm_bg.wasm",
    );

    const desktopRemoteAssets = createHttpAssetUrlResolver(
      "https://vault.example",
      { localBundledAssets: true },
    );
    expect(desktopRemoteAssets.notistHtmlWasmUrl()).toBe(
      "celestite-file://notist-wasm/notist_html_wasm_bg.wasm",
    );

    const webAssets = createHttpAssetUrlResolver("");
    expect(webAssets.notistHtmlWasmUrl()).toBeUndefined();
    expect(getBundledNotistHtmlWasmUrl()).toContain("notist_html_wasm_bg.wasm");

    // Electron celestite-file:// URL bypasses HTTP fetch helper
    let fetchCalls = 0;
    const electronInput = await resolveBrowserNotistWasmInput({
      assetUrl: "celestite-file://notist-wasm/notist_html_wasm_bg.wasm",
      fetchImpl: (async () => {
        fetchCalls += 1;
        return new Response(null, { status: 200 });
      }) as typeof fetch,
    });
    expect(electronInput).toBe(
      "celestite-file://notist-wasm/notist_html_wasm_bg.wasm",
    );
    expect(fetchCalls).toBe(0);

    // Web/mobile fetch sends credentials: "include" and converts 401 to HttpStatusError(401)
    let seenCredentials: RequestCredentials | undefined;
    let err401: unknown;
    try {
      await fetchNotistWasmResponse(
        "/assets/notist_html_wasm_bg-abc123.wasm",
        (async (_input: RequestInfo | URL, init?: RequestInit) => {
          seenCredentials = init?.credentials;
          return new Response(JSON.stringify({ error: "Unauthorized" }), {
            status: 401,
            headers: { "Content-Type": "application/json" },
          });
        }) as typeof fetch,
      );
    } catch (err) {
      err401 = err;
    }
    expect(seenCredentials).toBe("include");
    expect(err401).toBeInstanceOf(HttpStatusError);
    expect(isAuthStatusError(err401)).toBe(true);

    // Non-401 error preserves HTTP status
    let err500: unknown;
    try {
      await fetchNotistWasmResponse(
        "/assets/notist_html_wasm_bg-abc123.wasm",
        (async () =>
          new Response("Server Error", {
            status: 500,
            statusText: "Internal Server Error",
          })) as typeof fetch,
      );
    } catch (err) {
      err500 = err;
    }
    expect(err500).toBeInstanceOf(HttpStatusError);
    expect((err500 as HttpStatusError).status).toBe(500);
    expect(isAuthStatusError(err500)).toBe(false);

    // Successful 200 returns the Response for streaming WASM instantiation
    const okRes = await resolveBrowserNotistWasmInput({
      assetUrl: "/assets/notist_html_wasm_bg-abc123.wasm",
      fetchImpl: (async () =>
        new Response(new Uint8Array([0, 97, 115, 109]), {
          status: 200,
          headers: { "Content-Type": "application/wasm" },
        })) as typeof fetch,
    });
    expect(okRes).toBeInstanceOf(Response);
  });
});

describe("extractDeclaredViewsFromEvaluate (notist/view::View + legacy celestite::View)", () => {
  test("extracts both built-in notist/view::View and legacy celestite::View with ResourcePathWire", () => {
    const evalRes: EvaluateDocumentResponse = {
      version: 1,
      irVersion: 1,
      ir: sampleDocWire(),
      title: "Hello World",
      manifest: {
        dependencies: {
          celestite: "path+/pkg/celestite#lib.not",
          slides: "path+/pkg/notist-slides#lib.not",
        },
        verifiedPackageMounts: [
          {
            packageId: "path+/pkg/notist-slides",
            rel: "dist/slides-view.js",
            mountRel: "_notist/pkgs/notist-slides-12345678/dist/slides-view.js",
          },
        ],
        vrootPrefix: "subvault",
      },
      error: null,
      missingImports: [],
      missingData: [],
    };

    const views = extractDeclaredViewsFromEvaluate(evalRes);
    expect(views).toHaveLength(2);
    expect(views[0]).toMatchObject({
      id: "slides",
      title: "Slides",
      viewKey: "view:slides",
      assetPath: "_notist/pkgs/notist-slides-12345678/dist/slides-view.js",
      packageId: "path+/pkg/notist-slides",
      packageRelPath: "dist/slides-view.js",
    });
    expect(views[1]).toMatchObject({
      id: "timeline",
      title: "Timeline",
      viewKey: "view:timeline",
      assetPath: "subvault/views/timeline.js",
    });
  });

  test("resolves workspace and package ResourcePathWire accurately", () => {
    const manifest: RenderManifest = {
      vrootPrefix: "docs",
      verifiedPackageMounts: [
        {
          packageId: "pkg-a",
          rel: "assets/bg.svg",
          mountRel: "_notist/pkgs/pkg-a-deadbeef/assets/bg.svg",
        },
      ],
    };
    const electron = createElectronAssetUrlResolver();
    const web = createHttpAssetUrlResolver("");

    expect(
      resolvePackageViewResourcePath(
        { root: "workspace", rel: "img/hero.png" },
        manifest,
        electron,
      ),
    ).toBe("celestite-file://workspace/docs/img/hero.png");
    expect(
      resolvePackageViewResourcePath(
        { root: "package", package: "pkg-a", rel: "assets/bg.svg" },
        manifest,
        web,
      ),
    ).toBe("/api/files/_notist/pkgs/pkg-a-deadbeef/assets/bg.svg");
    expect(
      resolvePackageViewResourcePath(
        { root: "package", package: "pkg-a", rel: "unauthorized.js" },
        manifest,
        web,
      ),
    ).toBe("");
  });
});

describe("CelestiteViewHost v2", () => {
  test("exposes evaluateDocument, pre-bound htmlRenderer, resolveResourcePath, ensureComponents, and readPackageAsset", async () => {
    const wasmModule = await getNotistHtmlWasm();
    const ir = sampleDocWire();
    const manifest: RenderManifest = {
      components: [
        {
          tag: "notist-components-card",
          modulePath: "components/card.not",
          name: "Card",
          entryPath: "components/card.js",
          scriptCandidates: ["components/card.js"],
        },
      ],
      componentTags: {
        "components/card.not::Card": "notist-components-card",
      },
      verifiedPackageMounts: [
        {
          packageId: "path+/pkg/notist-slides",
          rel: "dist/slides-view.js",
          mountRel: "_notist/pkgs/notist-slides-12345678/dist/slides-view.js",
        },
      ],
    };

    const evalRes: EvaluateDocumentResponse = {
      version: 3,
      irVersion: 1,
      ir,
      title: "Hello World",
      manifest,
      error: null,
      missingImports: [],
      missingData: [],
    };

    let ensuredCount = 0;
    const controller = createCelestiteViewHost({
      docId: "doc-v2",
      getDocPath: () => "notes/demo.md",
      getDocumentText: () => "# Hello World\n",
      componentModulePath: "path+/pkg/notist-slides#lib.not",
      wasmModule,
      evaluateDocument: async () => evalRes,
      ensureComponents: async () => {
        ensuredCount += 1;
        return new Map([
          ["notist-components-card", "notist-components-card-r5"],
        ]);
      },
      readPackageAsset: async (assetPath) => ({
        assetPath,
        mimeType: "text/css",
        encoding: "base64",
        content: "Ym9keSB7fQ==",
      }),
      openLocation: () => {},
      setHoverHighlight: () => {},
      subscribeDocumentChange: () => () => {},
      assetResolver: createElectronAssetUrlResolver(),
      assetBaseUrl: () => "celestite-file://workspace/",
    });

    const { host } = controller;
    expect(host.protocolVersion).toBe(2);

    const evaluated = await host.evaluateDocument();
    expect(evaluated?.ir?.kind).toBe("document");
    expect(ensuredCount).toBe(1);

    // Pre-bound htmlRenderer inherits manifest & hot-reload tagMap automatically
    const rendered = host.htmlRenderer.renderDocument(evaluated!.ir!);
    expect(rendered.html).toContain("<notist-components-card-r5");
    expect(rendered.headings[0]?.text).toBe("Hello World");

    // resolveResourcePath uses latest manifest mounts
    expect(
      host.resolveResourcePath({
        root: "package",
        package: "path+/pkg/notist-slides",
        rel: "dist/slides-view.js",
      }),
    ).toBe(
      "celestite-file://workspace/_notist/pkgs/notist-slides-12345678/dist/slides-view.js",
    );

    // readPackageAsset delegates cleanly
    const asset = await host.readPackageAsset("_notist/pkgs/x/a.css");
    expect(asset?.mimeType).toBe("text/css");

    controller.dispose();
  });
});

describe("extractHeadingsFromWireIr (server/MCP pure JS outline)", () => {
  test("extracts deduplicated heading slugs and 0-based line numbers", () => {
    const source = "# Intro\n\n## Intro\n";
    const ir: BlockWire = {
      kind: "document",
      span: { start: 0, end: source.length },
      body: {
        kind: "fragment",
        span: { start: 0, end: source.length },
        children: [
          {
            kind: "heading",
            level: 1,
            span: { start: 0, end: 7 },
            title: { kind: "text", value: "Intro", span: { start: 2, end: 7 } },
          },
          {
            kind: "heading",
            level: 2,
            span: { start: 9, end: 17 },
            title: {
              kind: "text",
              value: "Intro",
              span: { start: 12, end: 17 },
            },
          },
        ],
      },
    };

    expect(extractHeadingsFromWireIr(ir, source)).toEqual([
      { level: 1, id: "intro", text: "Intro", line: 0 },
      { level: 2, id: "intro-1", text: "Intro", line: 2 },
    ]);
  });
});
