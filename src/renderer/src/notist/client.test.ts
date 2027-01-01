import { afterEach, describe, expect, test } from "bun:test";
import type { CelestiteApi, WorkspaceChangeEvent } from "../../../shared/ipc";
import type { LspServerStatus } from "../../../shared/lsp";
import { getLspClient } from "../lsp/client";
import { NotistClient } from "./client";
import {
  buildNotistComponentCandidates,
  extractNotistLivePreviewCaps,
  isNotistDependencyPath,
  WORKSPACE_ASSET_BASE_URL,
} from "./protocol";
import type {
  EvaluateDocumentResponse,
  EvalWidgetsResponse,
  InspectDocumentResponse,
  RequiredComponent,
} from "./types";

describe("extractNotistLivePreviewCaps", () => {
  test("extracts all Notist experimental capabilities when ready", () => {
    const status: LspServerStatus = {
      serverId: "notist",
      name: "Notist",
      state: "ready",
      command: "notist",
      capabilities: {
        experimental: {
          notist: {
            protocolVersion: 1,
            editorDecor: true,
            evalWidgets: true,
            evaluateDocument: true,
            inspectDocument: true,
            readPackageAsset: true,
            readVirtualDocument: true,
          },
        },
      },
    };

    expect(extractNotistLivePreviewCaps(status)).toEqual({
      protocolVersion: 1,
      editorDecor: true,
      evalWidgets: true,
      evaluateDocument: true,
      inspectDocument: true,
      readPackageAsset: true,
      readVirtualDocument: true,
    });
  });

  test("degrades inspectDocument cleanly when legacy server omits it", () => {
    const legacyStatus: LspServerStatus = {
      serverId: "notist",
      name: "Notist",
      state: "ready",
      command: "notist",
      capabilities: {
        experimental: {
          notist: {
            protocolVersion: 1,
            editorDecor: true,
            evalWidgets: true,
          },
        },
      },
    };

    expect(extractNotistLivePreviewCaps(legacyStatus)).toEqual({
      protocolVersion: 1,
      editorDecor: true,
      evalWidgets: true,
      evaluateDocument: false,
      inspectDocument: false,
      readPackageAsset: false,
      readVirtualDocument: false,
    });
  });

  test("returns null when server is not ready or lacks notist capabilities", () => {
    expect(
      extractNotistLivePreviewCaps({
        serverId: "notist",
        name: "Notist",
        state: "starting",
        command: "notist",
      }),
    ).toBeNull();
    expect(
      extractNotistLivePreviewCaps({
        serverId: "notist",
        name: "Notist",
        state: "ready",
        command: "notist",
        capabilities: { experimental: {} },
      }),
    ).toBeNull();
  });
});

describe("Notist component candidate resolution", () => {
  test("uses safe celestite-file://workspace/ assetBaseUrl", () => {
    expect(WORKSPACE_ASSET_BASE_URL).toBe("celestite-file://workspace/");
  });

  test("prioritizes _notist/pkgs package component entries without prefixing componentsDir", () => {
    const candidates = buildNotistComponentCandidates(
      {
        tag: "notist-pele-diagram",
        modulePath: "pkg:notist-components/pele/lib.not",
        name: "diagram",
        entryPath: "_notist/pkgs/notist-components-abc123/pele/diagram.js",
        scriptCandidates: [
          "_notist/pkgs/notist-components-abc123/pele/diagram.js",
        ],
      },
      "components",
    );

    expect(candidates[0]).toBe(
      "_notist/pkgs/notist-components-abc123/pele/diagram.js",
    );
    expect(
      candidates.some((c) => c.startsWith("components/_notist/pkgs/")),
    ).toBe(false);
  });

  test("filters out package-spec IDs, URI schemes, and traversal paths from scriptCandidates", () => {
    const candidates = buildNotistComponentCandidates(
      {
        tag: "notist-demo-helper",
        modulePath: "path+/abs/dir/pkg#lib.not",
        name: "Helper",
        entryPath: null,
        scriptCandidates: [
          "path+/abs/dir/Helper.js",
          "path+/abs/dir/Helper/index.js",
          "git+https://example.com/pkg/Helper.js",
          "pkg:demo/Helper.js",
          "../outside/Helper.js",
          "local/valid/Helper.js",
        ],
      },
      "",
    );

    expect(candidates).toEqual(["local/valid/Helper.js"]);
  });

  test("classifies Notist dependency paths accurately", () => {
    expect(isNotistDependencyPath("lib.not")).toBe(true);
    expect(isNotistDependencyPath("Notist.toml")).toBe(true);
    expect(isNotistDependencyPath("__Notist/components/Notist.toml")).toBe(
      true,
    );
    expect(isNotistDependencyPath("__Notist/components/pacing/index.js")).toBe(
      true,
    );
    expect(isNotistDependencyPath("components/mod.mjs")).toBe(true);
    expect(isNotistDependencyPath("components/style.css")).toBe(true);
    expect(isNotistDependencyPath("components/engine.wasm")).toBe(true);
    expect(isNotistDependencyPath("components/config.json")).toBe(true);
    expect(isNotistDependencyPath("notes/readme.md")).toBe(false);
    expect(isNotistDependencyPath("assets/photo.png")).toBe(false);
  });
});

describe("NotistClient hot-reload lifecycle", () => {
  const originalWindow = (globalThis as { window?: unknown }).window;
  const originalCustomElements = (
    globalThis as { customElements?: CustomElementRegistry }
  ).customElements;

  afterEach(() => {
    getLspClient().resetWorkspace();
    if (originalWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = originalWindow;
    }
    if (originalCustomElements === undefined) {
      delete (globalThis as { customElements?: unknown }).customElements;
    } else {
      (
        globalThis as { customElements?: CustomElementRegistry }
      ).customElements = originalCustomElements;
    }
  });

  function setupEnvironment(opts?: { inspectDocumentCap?: boolean }) {
    const registry = new Map<string, CustomElementConstructor>();
    const definedTags: string[] = [];
    const importedUrls: string[] = [];
    const lspRequests: Array<{ method: string; params: unknown }> = [];
    let workspaceListener: ((event?: WorkspaceChangeEvent) => void) | null =
      null;
    let statusListener: ((status: LspServerStatus) => void) | null = null;

    let evalWidgetsResult: EvalWidgetsResponse | null = null;
    let evaluateDocResult: EvaluateDocumentResponse | null = null;
    let inspectDocResult: InspectDocumentResponse | null = null;

    const fakeCustomElements = {
      get: (name: string) => registry.get(name),
      define: (name: string, ctor: CustomElementConstructor) => {
        if (registry.has(name)) {
          throw new Error(`Already defined: ${name}`);
        }
        registry.set(name, ctor);
        definedTags.push(name);
      },
    } as unknown as CustomElementRegistry;
    (globalThis as { customElements?: CustomElementRegistry }).customElements =
      fakeCustomElements;

    const readyStatus: LspServerStatus = {
      serverId: "notist",
      name: "Notist",
      state: "ready",
      command: "notist",
      capabilities: {
        experimental: {
          notist: {
            protocolVersion: 1,
            editorDecor: true,
            evalWidgets: true,
            evaluateDocument: true,
            inspectDocument: opts?.inspectDocumentCap ?? true,
            readPackageAsset: true,
            readVirtualDocument: true,
          },
        },
      },
    };

    const api = {
      onWorkspaceChanged: (cb: (event?: WorkspaceChangeEvent) => void) => {
        workspaceListener = cb;
        return () => {
          if (workspaceListener === cb) workspaceListener = null;
        };
      },
      lsp: {
        listStatus: async () => [readyStatus],
        ensureStarted: async () => readyStatus,
        request: async (
          _serverId: string,
          method: string,
          params?: unknown,
        ) => {
          lspRequests.push({ method, params });
          if (method === "notist/evalWidgets") return evalWidgetsResult;
          if (method === "notist/evaluateDocument") return evaluateDocResult;
          if (method === "notist/inspectDocument") return inspectDocResult;
          return null;
        },
        notify: async () => undefined,
        onNotification: () => () => undefined,
        onStatusChanged: (cb: (status: LspServerStatus) => void) => {
          statusListener = cb;
          return () => {
            if (statusListener === cb) statusListener = null;
          };
        },
        onLog: () => () => undefined,
      },
    } as unknown as CelestiteApi;

    (globalThis as { window?: unknown }).window = { celestite: api };
    const lsp = getLspClient();
    lsp.resetWorkspace();

    const client = new NotistClient({
      importModule: async (url: string) => {
        importedUrls.push(url);
        return {
          default:
            class MockComponent {} as unknown as CustomElementConstructor,
        };
      },
    });

    return {
      client,
      registry,
      definedTags,
      importedUrls,
      lspRequests,
      initLsp: async () => {
        await lsp.init();
      },
      emitWorkspaceChanged: (event?: WorkspaceChangeEvent) => {
        workspaceListener?.(event);
      },
      setEvalWidgetsResult: (res: EvalWidgetsResponse | null) => {
        evalWidgetsResult = res;
      },
      setInspectDocumentResult: (res: InspectDocumentResponse | null) => {
        inspectDocResult = res;
      },
      setEvaluateDocResult: (res: EvaluateDocumentResponse | null) => {
        evaluateDocResult = res;
      },
    };
  }

  const pacingComp: RequiredComponent = {
    tag: "notist-vault-components-pacing",
    modulePath: "pkg:components/lib.not",
    name: "pacing",
    entryPath: "_notist/pkgs/vault-components/components/pacing/index.js",
    scriptCandidates: [
      "_notist/pkgs/vault-components/components/pacing/index.js",
    ],
  };

  const contentIrComp: RequiredComponent = {
    tag: "notist-vault-components-content-ir",
    modulePath: "pkg:components/lib.not",
    name: "content_ir",
    entryPath: "_notist/pkgs/vault-components/components/content_ir/index.js",
    scriptCandidates: [
      "_notist/pkgs/vault-components/components/content_ir/index.js",
    ],
  };

  const makeComponentWidgetIr = (
    comp: RequiredComponent,
    props: Array<
      [string, { kind: "data"; value: { type: "string"; value: string } }]
    > = [],
  ) => ({
    level: "block" as const,
    value: {
      span: { start: 0, end: 10 },
      kind: "custom" as const,
      module: comp.modulePath,
      name: comp.name,
      props,
    },
  });

  const makeManifest = (components: RequiredComponent[]) => ({
    components,
    componentTags: Object.fromEntries(
      components.map((c) => [`${c.modulePath}::${c.name}`, c.tag]),
    ),
  });

  test("registers original tag on first load, bumps rev and rewrites HTML via WASM hooks on component file change, and ignores .md/.not edits", async () => {
    const env = setupEnvironment();
    await env.initLsp();

    let notifiedCount = 0;
    const unsub = env.client.onDependencyChanged(() => {
      notifiedCount += 1;
    });

    env.setEvalWidgetsResult({
      widgets: [
        {
          slotId: 1,
          kind: "notist-block-expr",
          isBlock: true,
          from: 0,
          to: 10,
          ir: makeComponentWidgetIr(pacingComp, [
            [
              "speed",
              { kind: "data", value: { type: "string", value: "fast" } },
            ],
          ]),
          error: null,
        },
        {
          slotId: 2,
          kind: "notist-block-expr",
          isBlock: true,
          from: 11,
          to: 20,
          ir: makeComponentWidgetIr(contentIrComp),
          error: null,
        },
      ],
      manifest: makeManifest([pacingComp, contentIrComp]),
    });

    // 1. Initial load: registers original tags without rev prefix, awaits registration
    const first = await env.client.evalWidgets("/vault", "note.not");
    expect(first).not.toBeNull();
    expect(
      env.lspRequests.find((r) => r.method === "notist/evalWidgets")?.params,
    ).toEqual({ uri: "file:///vault/note.not" });
    expect(env.definedTags).toEqual([
      "notist-vault-components-pacing",
      "notist-vault-components-content-ir",
    ]);
    expect(env.importedUrls).toEqual([
      "celestite-file://workspace/_notist/pkgs/vault-components/components/pacing/index.js",
      "celestite-file://workspace/_notist/pkgs/vault-components/components/content_ir/index.js",
    ]);
    expect(first!.widgets[0]!.html).toContain(
      "<notist-vault-components-pacing ",
    );
    expect(first!.widgets[0]!.html).toContain(
      "</notist-vault-components-pacing>",
    );

    // 2. Ordinary .md and .not changes do NOT dirty components or bump rev
    env.emitWorkspaceChanged({
      changes: [
        { path: "notes/readme.md", kind: "changed" },
        { path: "__Notist/components/lib.not", kind: "changed" },
      ],
      hasUnknownChanges: false,
    });
    expect(notifiedCount).toBe(1);
    const afterMd = await env.client.evalWidgets("/vault", "note.not");
    expect(env.importedUrls).toHaveLength(2);
    expect(afterMd!.widgets[0]!.html).toContain(
      `<notist-vault-components-pacing `,
    );

    // 3. Editing pacing/helper.js dirties ONLY pacing (not content_ir)
    env.emitWorkspaceChanged({
      changes: [
        {
          path: "__Notist/components/components/pacing/helper.js",
          kind: "changed",
        },
      ],
      hasUnknownChanges: false,
    });
    expect(env.client.getComponentState(pacingComp.tag)?.dirty).toBe(true);
    expect(env.client.getComponentState(contentIrComp.tag)?.dirty).toBe(false);

    const afterReload = await env.client.evalWidgets("/vault", "note.not");
    expect(env.definedTags).toEqual([
      "notist-vault-components-pacing",
      "notist-vault-components-content-ir",
      "notist-vault-components-pacing-r1",
    ]);
    expect(env.importedUrls[2]).toBe(
      "celestite-file://workspace/_notist/rev/1/_notist/pkgs/vault-components/components/pacing/index.js",
    );
    expect(afterReload!.widgets[0]!.html).toContain(
      "<notist-vault-components-pacing-r1 ",
    );
    expect(afterReload!.widgets[0]!.html).toContain(
      "</notist-vault-components-pacing-r1>",
    );
    // Unchanged content_ir stays at rev 0
    expect(afterReload!.widgets[1]!.html).toContain(
      "<notist-vault-components-content-ir ",
    );

    // 4. Subsequent renderDocument keeps activeTag -r1 via WASM hooks without reloading again
    env.setEvaluateDocResult({
      version: 1,
      irVersion: 1,
      ir: {
        span: { start: 0, end: 10 },
        kind: "document",
        body: makeComponentWidgetIr(pacingComp, [
          ["speed", { kind: "data", value: { type: "string", value: "slow" } }],
        ]).value,
      },
      title: null,
      manifest: makeManifest([pacingComp]),
      error: null,
      missingImports: [],
      missingData: [],
    });
    const rendered = await env.client.renderDocument("/vault", "note.not");
    expect(env.importedUrls).toHaveLength(3);
    expect(rendered!.html).toContain("<notist-vault-components-pacing-r1 ");
    expect(rendered!.html).toContain("</notist-vault-components-pacing-r1>");

    // 5. Running evalWidgets invalidates cached evaluateDocument for the same path
    // so subsequent evaluateDocument re-authorizes document-level package assets
    const evalCountBefore = env.lspRequests.filter(
      (r) => r.method === "notist/evaluateDocument",
    ).length;
    await env.client.evalWidgets("/vault", "note.not");
    await env.client.evaluateDocument("/vault", "note.not");
    const evalCountAfter = env.lspRequests.filter(
      (r) => r.method === "notist/evaluateDocument",
    ).length;
    expect(evalCountAfter).toBe(evalCountBefore + 1);

    unsub();
  });

  test("reloads only components whose assetHash changed even after broad events or focus fallback", async () => {
    const env = setupEnvironment();
    await env.initLsp();

    const makeTwoWidgetOutput = (
      pHash: string,
      cHash: string,
    ): EvalWidgetsResponse => {
      const comps = [
        { ...pacingComp, assetHash: pHash },
        { ...contentIrComp, assetHash: cHash },
      ];
      return {
        widgets: [
          {
            slotId: 1,
            kind: "notist-block-expr",
            isBlock: true,
            from: 0,
            to: 5,
            ir: makeComponentWidgetIr(pacingComp),
            error: null,
          },
          {
            slotId: 2,
            kind: "notist-block-expr",
            isBlock: true,
            from: 6,
            to: 10,
            ir: makeComponentWidgetIr(contentIrComp),
            error: null,
          },
        ],
        manifest: makeManifest(comps),
      };
    };

    env.setEvalWidgetsResult(makeTwoWidgetOutput("hash-p1", "hash-c1"));

    await env.client.evalWidgets("/vault", "note.not");
    expect(env.definedTags).toEqual([
      "notist-vault-components-pacing",
      "notist-vault-components-content-ir",
    ]);

    // Broad unknown event dirties everything, but LSP reports only pacing hash changed
    env.client.handleWorkspaceChanged({
      changes: [],
      hasUnknownChanges: true,
    });
    env.setEvalWidgetsResult(makeTwoWidgetOutput("hash-p2", "hash-c1"));

    const res1 = await env.client.evalWidgets("/vault", "note.not");
    expect(env.client.getComponentState(pacingComp.tag)?.rev).toBe(1);
    expect(env.client.getComponentState(contentIrComp.tag)?.rev).toBe(0);
    expect(env.client.getComponentState(contentIrComp.tag)?.dirty).toBe(false);
    expect(res1!.widgets[0]!.html).toContain(
      "<notist-vault-components-pacing-r1 ",
    );
    expect(res1!.widgets[1]!.html).toContain(
      "<notist-vault-components-content-ir ",
    );

    // Focus fallback (notifyExternalChange, no watcher event): content_ir hash changes externally
    env.client.notifyExternalChange();
    env.setEvalWidgetsResult(makeTwoWidgetOutput("hash-p2", "hash-c2"));

    const res2 = await env.client.evalWidgets("/vault", "note.not");
    expect(env.client.getComponentState(pacingComp.tag)?.rev).toBe(1);
    expect(env.client.getComponentState(contentIrComp.tag)?.rev).toBe(1);
    expect(env.importedUrls.at(-1)).toBe(
      "celestite-file://workspace/_notist/rev/1/_notist/pkgs/vault-components/components/content_ir/index.js",
    );
    expect(res2!.widgets[0]!.html).toContain(
      "<notist-vault-components-pacing-r1 ",
    );
    expect(res2!.widgets[1]!.html).toContain(
      "<notist-vault-components-content-ir-r1 ",
    );
  });

  test("avoids already-registered global custom element tags after resetWorkspace() across vault switches", async () => {
    const env = setupEnvironment();
    await env.initLsp();

    env.setEvalWidgetsResult({
      widgets: [
        {
          slotId: 1,
          kind: "notist-block-expr",
          isBlock: true,
          from: 0,
          to: 5,
          ir: makeComponentWidgetIr(pacingComp),
          error: null,
        },
      ],
      manifest: makeManifest([pacingComp]),
    });

    // Vault 1 takes original tag
    const v1 = await env.client.evalWidgets("/vault-1", "a.not");
    expect(v1!.widgets[0]!.html).toContain("<notist-vault-components-pacing ");
    expect(env.definedTags).toEqual(["notist-vault-components-pacing"]);

    // Switch to Vault 2 -> resetWorkspace clears per-vault state, avoids occupied tag
    env.client.resetWorkspace();
    const v2 = await env.client.evalWidgets("/vault-2", "b.not");
    expect(v2!.widgets[0]!.html).toContain(
      "<notist-vault-components-pacing-r1 ",
    );
    expect(env.definedTags).toEqual([
      "notist-vault-components-pacing",
      "notist-vault-components-pacing-r1",
    ]);
    expect(env.importedUrls[1]).toBe(
      "celestite-file://workspace/_notist/rev/1/_notist/pkgs/vault-components/components/pacing/index.js",
    );

    // Switch to Vault 3 -> skips both occupied tags and allocates -r2
    env.client.resetWorkspace();
    const v3 = await env.client.evalWidgets("/vault-3", "c.not");
    expect(v3!.widgets[0]!.html).toContain(
      "<notist-vault-components-pacing-r2 ",
    );
    expect(env.importedUrls[2]).toBe(
      "celestite-file://workspace/_notist/rev/2/_notist/pkgs/vault-components/components/pacing/index.js",
    );
  });

  test("inspectDocument sends Layer 2/3 params and degrades cleanly when capability is absent", async () => {
    const env = setupEnvironment({ inspectDocumentCap: true });
    await env.initLsp();
    expect(env.client.supportsInspectDocument()).toBe(true);

    const mockResp: InspectDocumentResponse = {
      version: 3,
      projectRoot: "/vault",
      stages: {
        lowered: {
          attrs: [],
          blocks: [],
          symbols: { "10": "components::demo" },
        },
      },
      diagnostics: [],
      truncated: false,
    };
    env.setInspectDocumentResult(mockResp);

    const l2 = await env.client.inspectDocument("/vault", "notes/a.md", {
      stages: ["lowered", "evaluated"],
      lineRange: { startLine: 10, endLine: 40 },
      selector: "ctor:list",
      maxNodes: 400,
    });
    expect(l2).toEqual(mockResp);
    expect(env.lspRequests.at(-1)).toEqual({
      method: "notist/inspectDocument",
      params: {
        uri: "file:///vault/notes/a.md",
        stages: ["lowered", "evaluated"],
        lineRange: { startLine: 10, endLine: 40 },
        selector: "ctor:list",
        maxNodes: 400,
      },
    });

    // Layer 3 transient text
    await env.client.inspectDocument("/vault", "notes/a.md", {
      text: "# transient\n",
      stages: ["ast"],
    });
    expect(env.lspRequests.at(-1)).toEqual({
      method: "notist/inspectDocument",
      params: {
        uri: "file:///vault/notes/a.md",
        text: "# transient\n",
        stages: ["ast"],
      },
    });

    // Capability degradation: legacy server without inspectDocument
    const legacy = setupEnvironment({ inspectDocumentCap: false });
    await legacy.initLsp();
    expect(legacy.client.supportsInspectDocument()).toBe(false);
    const degraded = await legacy.client.inspectDocument(
      "/vault",
      "notes/a.md",
    );
    expect(degraded).toBeNull();
    expect(legacy.lspRequests.length).toBe(0);
  });

  test("logs a single console.warn with tag, attempted URLs, and last error when all component candidates fail", async () => {
    const env = setupEnvironment();
    await env.initLsp();

    const warnings: unknown[][] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warnings.push(args);
    };

    try {
      const failingClient = new NotistClient({
        importModule: async (url: string) => {
          if (url.includes("fallback.js")) {
            throw new Error("SyntaxError: unexpected token");
          }
          throw new Error("404 Not Found");
        },
      });

      const comp: RequiredComponent = {
        tag: "notist-member-broken-card",
        modulePath: "packages/docs/lib.not",
        name: "broken_card",
        entryPath: "packages/docs/components/broken_card/index.js",
        scriptCandidates: [
          "packages/docs/components/broken_card/index.js",
          "packages/docs/components/broken_card/fallback.js",
        ],
      };

      await failingClient.ensureComponentsRegistered([comp]);

      expect(warnings).toHaveLength(1);
      const message = String(warnings[0]![0]);
      expect(message).toContain("notist-member-broken-card");
      expect(message).toContain(
        "celestite-file://workspace/packages/docs/components/broken_card/index.js",
      );
      expect(message).toContain(
        "celestite-file://workspace/packages/docs/components/broken_card/fallback.js",
      );
      expect(message).toContain("SyntaxError: unexpected token");

      // Also warns once when module loads without defining the custom element
      warnings.length = 0;
      const undefinedClient = new NotistClient({
        importModule: async () => ({}),
      });
      await undefinedClient.ensureComponentsRegistered([
        {
          tag: "notist-member-empty-export",
          modulePath: "packages/docs/lib.not",
          name: "empty_export",
          entryPath: "packages/docs/components/empty_export/index.js",
          scriptCandidates: [],
        },
      ]);
      expect(warnings).toHaveLength(1);
      expect(String(warnings[0]![0])).toContain("notist-member-empty-export");
      expect(String(warnings[0]![0])).toContain(
        "packages/docs/components/empty_export/index.js",
      );
      expect(String(warnings[0]![0])).toContain("did not define");

      // Does NOT warn when an earlier candidate fails but a later candidate succeeds
      warnings.length = 0;
      const fallbackClient = new NotistClient({
        importModule: async (url: string) => {
          if (url.includes("primary.js")) {
            throw new Error("404 Not Found");
          }
          return {
            default:
              class RecoveredComponent {} as unknown as CustomElementConstructor,
          };
        },
      });
      await fallbackClient.ensureComponentsRegistered([
        {
          tag: "notist-member-recovered-card",
          modulePath: "packages/docs/lib.not",
          name: "recovered_card",
          entryPath: "packages/docs/components/recovered_card/primary.js",
          scriptCandidates: [
            "packages/docs/components/recovered_card/fallback.js",
          ],
        },
      ]);
      expect(warnings).toHaveLength(0);
      expect(env.registry.has("notist-member-recovered-card")).toBe(true);
    } finally {
      console.warn = originalWarn;
    }
  });

  test("evaluateDocument propagates LSP request errors instead of swallowing them to null while discoverDocumentViews degrades cleanly", async () => {
    const readyStatus: LspServerStatus = {
      serverId: "notist",
      name: "Notist",
      state: "ready",
      command: "notist",
      capabilities: {
        experimental: {
          notist: {
            protocolVersion: 1,
            editorDecor: true,
            evalWidgets: true,
            evaluateDocument: true,
            inspectDocument: false,
            readPackageAsset: false,
            readVirtualDocument: false,
          },
        },
      },
    };
    const api = {
      onWorkspaceChanged: () => () => undefined,
      lsp: {
        listStatus: async () => [readyStatus],
        ensureStarted: async () => readyStatus,
        request: async (_serverId: string, method: string) => {
          if (method === "notist/evaluateDocument") {
            throw new Error("LSP evaluateDocument failed: 503");
          }
          return null;
        },
        notify: async () => undefined,
        onNotification: () => () => undefined,
        onStatusChanged: () => () => undefined,
        onLog: () => () => undefined,
      },
    } as unknown as CelestiteApi;

    (globalThis as { window?: unknown }).window = { celestite: api };
    const lsp = getLspClient();
    lsp.resetWorkspace();
    await lsp.init();

    const client = new NotistClient();
    await expect(
      client.evaluateDocument("/vault", "notes/broken.md"),
    ).rejects.toThrow("LSP evaluateDocument failed: 503");

    // Background view discovery remains resilient
    expect(
      await client.discoverDocumentViews("/vault", "notes/broken.md"),
    ).toEqual([]);
  });
});
