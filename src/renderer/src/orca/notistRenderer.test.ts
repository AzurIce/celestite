import { afterEach, describe, expect, test } from "bun:test";
import type { CelestiteApi, WorkspaceChangeEvent } from "../../../shared/ipc";
import type { LspServerStatus } from "../../../shared/lsp";
import type { MermaidThemeMode } from "../editors/cm/mermaidRenderer";
import { getLspClient } from "../lsp/client";
import { NotistClient } from "../notist/client";
import type {
  EvaluateDocumentResponse,
  RenderDocumentResponse,
  RequiredComponent,
} from "../notist/types";
import type { ParsedSourceReference } from "./contextBuilder";
import {
  activateOrcaNotistLink,
  classifyOrcaNotistLink,
  enhanceNotistChatDom,
  evaluateRenderDocumentResult,
  extractCodeBlockLanguage,
  findActivatedNotistTarget,
  hashChatMarkdown,
  ORCA_CHAT_VIRTUAL_REL_PATH,
  OrcaNotistRenderCache,
  renderChatMarkdownWithNotist,
  sanitizeNotistChatHtml,
  shouldRenderMessageWithNotist,
} from "./notistRenderer";

const originalWindow = (globalThis as { window?: unknown }).window;
const originalCustomElements = (
  globalThis as { customElements?: CustomElementRegistry }
).customElements;

afterEach(() => {
  if (typeof (globalThis as { window?: unknown }).window !== "undefined") {
    getLspClient().resetWorkspace();
  }
  if (originalWindow === undefined) {
    delete (globalThis as { window?: unknown }).window;
  } else {
    (globalThis as { window?: unknown }).window = originalWindow;
  }
  if (originalCustomElements === undefined) {
    delete (globalThis as { customElements?: CustomElementRegistry })
      .customElements;
  } else {
    (globalThis as { customElements?: CustomElementRegistry }).customElements =
      originalCustomElements;
  }
});

function createNotistTestEnv(options?: { evaluateDocumentCap?: boolean }) {
  const registry = new Map<string, CustomElementConstructor>();
  const definedTags: string[] = [];
  const importedUrls: string[] = [];
  const lspRequests: Array<{ method: string; params: unknown }> = [];
  let workspaceListener: ((event?: WorkspaceChangeEvent) => void) | null = null;
  let evaluateHandler: (
    params: unknown,
  ) => Promise<EvaluateDocumentResponse | null> = async () => null;

  const fakeCustomElements = {
    get: (name: string) => registry.get(name),
    define: (name: string, ctor: CustomElementConstructor) => {
      if (registry.has(name)) throw new Error(`Already defined: ${name}`);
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
          evalWidgetsIr: true,
          evaluateDocument: options?.evaluateDocumentCap ?? true,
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
      request: async (_serverId: string, method: string, params: unknown) => {
        lspRequests.push({ method, params });
        if (method === "notist/evaluateDocument") {
          return evaluateHandler(params);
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

  const client = new NotistClient({
    importModule: async (url: string) => {
      importedUrls.push(url);
      return {
        default: class MockElement {} as unknown as CustomElementConstructor,
      };
    },
  });

  return {
    client,
    definedTags,
    importedUrls,
    lspRequests,
    initLsp: () => lsp.init(),
    setEvaluateHandler: (
      fn: (params: unknown) => Promise<EvaluateDocumentResponse | null>,
    ) => {
      evaluateHandler = fn;
    },
    emitWorkspaceChanged: (event?: WorkspaceChangeEvent) => {
      workspaceListener?.(event);
    },
  };
}

const mathComponent: RequiredComponent = {
  tag: "notist-typst-math",
  modulePath: "git+https://example.com/notist-components#typst/lib.not",
  name: "math",
  entryPath: "_notist/pkgs/typst-93fe1f7d/components/math/index.js",
  scriptCandidates: ["_notist/pkgs/typst-93fe1f7d/components/math/index.js"],
  assetHash: "hash-v1",
};

describe("Role gating (Layer-1 common intersection default for regular chat)", () => {
  test("keeps regular chat messages off Notist so LaTeX prose never collides with Vault Typst dialect", () => {
    expect(shouldRenderMessageWithNotist("assistant")).toBe(false);
    expect(shouldRenderMessageWithNotist("user")).toBe(false);
    expect(shouldRenderMessageWithNotist("system")).toBe(false);
  });
});

describe("Notist chat rendering, component registration & hot-reload cache", () => {
  test("renders transient text via virtual URI, registers components, hits cache, and invalidates on hot reload", async () => {
    const env = createNotistTestEnv();
    await env.initLsp();
    const unsubHotReload = env.client.onHotReload(() => {});

    let currentHash = "hash-v1";
    env.setEvaluateHandler(async () => ({
      version: 1,
      irVersion: 1,
      ir: {
        span: { start: 0, end: 14 },
        kind: "document",
        body: {
          span: { start: 0, end: 14 },
          kind: "paragraph",
          content: {
            span: { start: 0, end: 14 },
            kind: "fragment",
            children: [
              { span: { start: 0, end: 8 }, kind: "text", value: "Formula " },
              {
                span: { start: 8, end: 14 },
                kind: "custom",
                module: mathComponent.modulePath,
                name: mathComponent.name,
                props: [
                  [
                    "text",
                    { kind: "data", value: { type: "string", value: "\\psi" } },
                  ],
                ],
              },
            ],
          },
        },
      },
      title: null,
      manifest: {
        components: [{ ...mathComponent, assetHash: currentHash }],
        componentTags: {
          [`${mathComponent.modulePath}::${mathComponent.name}`]:
            mathComponent.tag,
        },
      },
      error: null,
      missingImports: [],
      missingData: [],
    }));

    const cache = new OrcaNotistRenderCache(50);

    // 1. First render triggers transient notist/evaluateDocument and registers component
    const first = await renderChatMarkdownWithNotist({
      client: env.client,
      cache,
      vaultRoot: "/home/test/Vault",
      text: "Formula $\\psi$",
    });

    expect(first.status).toBe("ok");
    if (first.status === "ok") {
      expect(first.fromCache).toBe(false);
      expect(first.html).toContain("<notist-typst-math");
    }
    expect(env.lspRequests).toHaveLength(1);
    expect(env.lspRequests[0]!.method).toBe("notist/evaluateDocument");
    expect(env.lspRequests[0]!.params).toEqual({
      uri: `file:///home/test/Vault/${ORCA_CHAT_VIRTUAL_REL_PATH}`,
      text: "Formula $\\psi$",
    });
    expect(env.definedTags).toEqual(["notist-typst-math"]);

    // 2. Repeated render (700ms polling / view toggle) hits cache with zero extra LSP calls
    const second = await renderChatMarkdownWithNotist({
      client: env.client,
      cache,
      vaultRoot: "/home/test/Vault",
      text: "Formula $\\psi$",
    });
    expect(second.status).toBe("ok");
    if (second.status === "ok") {
      expect(second.fromCache).toBe(true);
    }
    expect(env.lspRequests).toHaveLength(1);

    // 3. Unrelated Markdown note change must NOT bump hotReloadVersion or trigger re-render
    const verBeforeMd = env.client.getHotReloadVersion();
    env.emitWorkspaceChanged({
      changes: [{ path: "notes/daily.md", kind: "modify" }],
      hasUnknownChanges: false,
    });
    expect(env.client.getHotReloadVersion()).toBe(verBeforeMd);
    const afterMd = await renderChatMarkdownWithNotist({
      client: env.client,
      cache,
      vaultRoot: "/home/test/Vault",
      text: "Formula $\\psi$",
    });
    expect(afterMd.status === "ok" && afterMd.fromCache).toBe(true);
    expect(env.lspRequests).toHaveLength(1);

    // 4. Component asset hot reload invalidates cache, registers -r1, and rewrites custom tag
    currentHash = "hash-v2";
    env.emitWorkspaceChanged({
      changes: [{ path: "Notist.toml", kind: "modify" }],
      hasUnknownChanges: false,
    });
    expect(env.client.getHotReloadVersion()).toBeGreaterThan(verBeforeMd);

    const reloaded = await renderChatMarkdownWithNotist({
      client: env.client,
      cache,
      vaultRoot: "/home/test/Vault",
      text: "Formula $\\psi$",
    });
    expect(reloaded.status).toBe("ok");
    if (reloaded.status === "ok") {
      expect(reloaded.fromCache).toBe(false);
      expect(reloaded.html).toContain("<notist-typst-math-r1");
      expect(reloaded.html).toContain("</notist-typst-math-r1>");
    }
    expect(env.definedTags).toEqual([
      "notist-typst-math",
      "notist-typst-math-r1",
    ]);
    expect(env.lspRequests).toHaveLength(2);

    unsubHotReload();
  });

  test("isolates Notist render cache by relPath and retries component registration after transient load failure", async () => {
    const registry = new Map<string, CustomElementConstructor>();
    const definedTags: string[] = [];
    let importAttempts = 0;

    const env = createNotistTestEnv();
    (globalThis as { customElements?: CustomElementRegistry }).customElements =
      {
        get: (name: string) => registry.get(name),
        define: (name: string, ctor: CustomElementConstructor) => {
          registry.set(name, ctor);
          definedTags.push(name);
        },
      } as unknown as CustomElementRegistry;
    await env.initLsp();

    const flakyClient = new NotistClient({
      importModule: async () => {
        importAttempts += 1;
        if (importAttempts === 1) {
          throw new Error("Transient package asset fetch failure");
        }
        return {
          default:
            class TypstMathMock {} as unknown as CustomElementConstructor,
        };
      },
    });

    const typstComp: RequiredComponent = {
      tag: "notist-typst-93fe1f7d-math",
      modulePath:
        "git+https://github.com/AzurIce/notist-components#typst/lib.not",
      name: "math",
      entryPath: "_notist/pkgs/typst-93fe1f7d/components/math/index.js",
      scriptCandidates: [
        "_notist/pkgs/typst-93fe1f7d/components/math/index.js",
      ],
      assetHash: "1d1dd4291e88c187",
    };

    const seenUris: string[] = [];
    env.setEvaluateHandler(async (params) => {
      seenUris.push((params as { uri: string }).uri);
      return {
        version: 1,
        irVersion: 1,
        ir: {
          span: { start: 0, end: 5 },
          kind: "document",
          body: {
            span: { start: 0, end: 5 },
            kind: "paragraph",
            content: {
              span: { start: 0, end: 5 },
              kind: "custom",
              module: typstComp.modulePath,
              name: typstComp.name,
              props: [
                [
                  "text",
                  { kind: "data", value: { type: "string", value: "psi" } },
                ],
              ],
            },
          },
        },
        title: null,
        manifest: {
          components: [typstComp],
          componentTags: {
            [`${typstComp.modulePath}::${typstComp.name}`]: typstComp.tag,
          },
        },
        error: null,
        missingImports: [],
        missingData: [],
      };
    });

    const cache = new OrcaNotistRenderCache(20);

    // 1st render at root relPath: initial component script load fails transiently
    const r1 = await renderChatMarkdownWithNotist({
      client: flakyClient,
      cache,
      vaultRoot: "/home/test/Vault",
      relPath: ".celestite-chat-card.md",
      text: "$psi$",
    });
    expect(r1.status).toBe("ok");
    expect(importAttempts).toBe(1);
    expect(definedTags).toEqual([]);

    // 2nd render at a different relPath: cache key is distinct AND ensureComponentsRegistered
    // MUST retry loading the failed component even though assetHash is unchanged!
    const r2 = await renderChatMarkdownWithNotist({
      client: flakyClient,
      cache,
      vaultRoot: "/home/test/Vault",
      relPath: "notes/sub/.celestite-chat-card.md",
      text: "$psi$",
    });
    expect(r2.status).toBe("ok");
    expect(importAttempts).toBe(2);
    expect(definedTags).toEqual(["notist-typst-93fe1f7d-math"]);
    expect(seenUris).toEqual([
      "file:///home/test/Vault/.celestite-chat-card.md",
      "file:///home/test/Vault/notes/sub/.celestite-chat-card.md",
    ]);
  });

  test("deduplicates concurrent inflight requests and enforces LRU maxEntries cap", async () => {
    const env = createNotistTestEnv();
    await env.initLsp();

    let resolveLsp!: (val: EvaluateDocumentResponse) => void;
    env.setEvaluateHandler(
      () =>
        new Promise<EvaluateDocumentResponse>((resolve) => {
          resolveLsp = resolve;
        }),
    );

    const cache = new OrcaNotistRenderCache(2);
    const p1 = renderChatMarkdownWithNotist({
      client: env.client,
      cache,
      vaultRoot: "/vault",
      text: "shared message",
    });
    const p2 = renderChatMarkdownWithNotist({
      client: env.client,
      cache,
      vaultRoot: "/vault",
      text: "shared message",
    });

    resolveLsp({
      version: 1,
      irVersion: 1,
      ir: {
        span: { start: 0, end: 14 },
        kind: "document",
        body: {
          span: { start: 0, end: 14 },
          kind: "paragraph",
          content: {
            span: { start: 0, end: 14 },
            kind: "text",
            value: "shared message",
          },
        },
      },
      title: null,
      manifest: { components: [] },
      error: null,
      missingImports: [],
      missingData: [],
    });

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.status).toBe("ok");
    expect(r2.status).toBe("ok");
    expect(env.lspRequests).toHaveLength(1);

    // LRU eviction check (cap = 2)
    cache.set("/vault", "a", 0, { status: "ok", html: "<p>a</p>" });
    cache.set("/vault", "b", 0, { status: "ok", html: "<p>b</p>" });
    expect(cache.size).toBe(2);
    // Touch "a" so "b" becomes oldest
    expect(cache.get("/vault", "a", 0)?.status).toBe("ok");
    cache.set("/vault", "c", 0, { status: "ok", html: "<p>c</p>" });
    expect(cache.size).toBe(2);
    expect(cache.get("/vault", "a", 0)?.status).toBe("ok");
    expect(cache.get("/vault", "b", 0)).toBeUndefined();
    expect(cache.get("/vault", "c", 0)?.status).toBe("ok");
  });

  test("hashes distinct markdown strings deterministically", () => {
    expect(hashChatMarkdown("$\\psi$")).toBe(hashChatMarkdown("$\\psi$"));
    expect(hashChatMarkdown("$\\psi$")).not.toBe(hashChatMarkdown("$\\phi$"));
  });
});

describe("Graceful fallback & HTML validation", () => {
  test("silently falls back when vaultRoot is missing or LSP lacks evaluateDocument", async () => {
    const env = createNotistTestEnv({ evaluateDocumentCap: false });
    await env.initLsp();
    const cache = new OrcaNotistRenderCache();

    const noVault = await renderChatMarkdownWithNotist({
      client: env.client,
      cache,
      vaultRoot: null,
      text: "hello",
    });
    expect(noVault.status).toBe("fallback");
    if (noVault.status === "fallback") {
      expect(noVault.reason).toBe("unavailable");
      expect(noVault.cacheable).toBe(false);
    }

    const noCap = await renderChatMarkdownWithNotist({
      client: env.client,
      cache,
      vaultRoot: "/vault",
      text: "hello",
    });
    expect(noCap.status).toBe("fallback");
    expect(env.lspRequests).toHaveLength(0);
    expect(cache.size).toBe(0);
  });

  test("silently falls back on timeout without poisoning cache", async () => {
    const env = createNotistTestEnv();
    await env.initLsp();
    env.setEvaluateHandler(() => new Promise(() => {}));
    const cache = new OrcaNotistRenderCache();

    const res = await renderChatMarkdownWithNotist({
      client: env.client,
      cache,
      vaultRoot: "/vault",
      text: "slow render",
      timeoutMs: 15,
    });
    expect(res.status).toBe("fallback");
    if (res.status === "fallback") {
      expect(res.reason).toBe("timeout");
      expect(res.cacheable).toBe(false);
    }
    expect(cache.size).toBe(0);
  });

  test("rejects error responses, error diagnostics, missing imports/data, empty HTML, and error markup", () => {
    const base: RenderDocumentResponse = {
      html: "<p>ok</p>",
      title: null,
      headings: [],
      components: [],
      error: null,
      missingImports: [],
      missingData: [],
    };

    expect(
      evaluateRenderDocumentResult(
        { ...base, error: "unknown name `foo`" },
        "x",
      ).status,
    ).toBe("fallback");
    expect(
      evaluateRenderDocumentResult(
        { ...base, missingImports: ["./missing.not"] },
        "x",
      ).status,
    ).toBe("fallback");
    expect(
      evaluateRenderDocumentResult(
        { ...base, missingData: ["meta.author"] },
        "x",
      ).status,
    ).toBe("fallback");
    expect(
      evaluateRenderDocumentResult(
        { ...base, diagnostics: [{ severity: 1, message: "syntax error" }] },
        "x",
      ).status,
    ).toBe("fallback");
    // Warning-only diagnostics (severity 2) do not force fallback
    expect(
      evaluateRenderDocumentResult(
        { ...base, diagnostics: [{ severity: 2, message: "broken wikilink" }] },
        "x",
      ).status,
    ).toBe("ok");
    expect(
      evaluateRenderDocumentResult({ ...base, html: "   " }, "x").status,
    ).toBe("fallback");
    expect(
      evaluateRenderDocumentResult(
        { ...base, html: '<div class="notist-error">boom</div>' },
        "x",
      ).status,
    ).toBe("fallback");
    expect(
      evaluateRenderDocumentResult(
        { ...base, html: '<span data-notist-error="1">boom</span>' },
        "x",
      ).status,
    ).toBe("fallback");
  });

  test("sanitizes unsafe scripts and handlers while keeping Notist custom elements intact", () => {
    const dirty =
      '<p onclick="alert(1)">Hi <notist-typst-math notist-text="\\psi"></notist-typst-math></p><script>evil()</script><a href="javascript:alert(1)">bad</a>';
    const clean = sanitizeNotistChatHtml(dirty);
    expect(clean).not.toContain("<script");
    expect(clean).not.toContain("onclick=");
    expect(clean).not.toContain("javascript:");
    expect(clean).toContain('<notist-typst-math notist-text="\\psi">');
  });
});

describe("Link classification & click interception", () => {
  test("classifies wikilinks, relative paths, file:// vault links, path:line, and external URLs", async () => {
    const vaultRoot = "/home/azurice/Files/Vault";

    expect(
      classifyOrcaNotistLink("https://example.com/docs", vaultRoot),
    ).toEqual({
      kind: "external",
      href: "https://example.com/docs",
    });
    expect(classifyOrcaNotistLink("javascript:alert(1)", vaultRoot)).toEqual({
      kind: "ignore",
    });
    expect(classifyOrcaNotistLink("file:///etc/passwd", vaultRoot)).toEqual({
      kind: "ignore",
    });

    const openedRefs: ParsedSourceReference[] = [];
    const openedEditorLinks: string[] = [];
    const openedExternals: string[] = [];

    // 1. Wikilink
    const wikiOutcome = await activateOrcaNotistLink("Folder/My Note#Section", {
      vaultRoot,
      onOpenReference: (ref) => openedRefs.push(ref),
      onOpenEditorLink: async (target) => {
        openedEditorLinks.push(target);
        return true;
      },
      onOpenExternalUrl: (href) => openedExternals.push(href),
    });
    expect(wikiOutcome).toBe("editor-link");
    expect(openedEditorLinks).toEqual(["Folder/My Note#Section"]);

    // 2. Relative path falls back to onOpenReference if editor link returns false
    const relOutcome = await activateOrcaNotistLink("notes/arch.md", {
      vaultRoot,
      onOpenReference: (ref) => openedRefs.push(ref),
      onOpenEditorLink: async () => false,
      onOpenExternalUrl: (href) => openedExternals.push(href),
    });
    expect(relOutcome).toBe("reference");
    expect(openedRefs[0]).toMatchObject({ relPath: "notes/arch.md", line: 1 });

    // 3. file:// Vault link with #L12
    const fileOutcome = await activateOrcaNotistLink(
      "file:///home/azurice/Files/Vault/notes/arch.md#L12",
      {
        vaultRoot,
        onOpenReference: (ref) => openedRefs.push(ref),
        onOpenEditorLink: async () => true,
        onOpenExternalUrl: (href) => openedExternals.push(href),
      },
    );
    expect(fileOutcome).toBe("reference");
    expect(openedRefs[1]).toMatchObject({ relPath: "notes/arch.md", line: 12 });

    // 4. path:line:col link
    const lineOutcome = await activateOrcaNotistLink("src/app.ts:42:7", {
      vaultRoot,
      onOpenReference: (ref) => openedRefs.push(ref),
      onOpenEditorLink: async () => true,
      onOpenExternalUrl: (href) => openedExternals.push(href),
    });
    expect(lineOutcome).toBe("reference");
    expect(openedRefs[2]).toMatchObject({
      relPath: "src/app.ts",
      line: 42,
      character: 7,
    });

    // 5. External http/https link
    const extOutcome = await activateOrcaNotistLink("https://notist.dev", {
      vaultRoot,
      onOpenReference: (ref) => openedRefs.push(ref),
      onOpenEditorLink: async () => true,
      onOpenExternalUrl: (href) => openedExternals.push(href),
    });
    expect(extOutcome).toBe("external");
    expect(openedExternals).toEqual(["https://notist.dev/"]);
  });

  test("detects shadow-DOM links and inline code refs via composedPath()", () => {
    const container = { nodeType: 1, tagName: "DIV" } as unknown as Element;
    const anchor = {
      nodeType: 1,
      tagName: "A",
      hasAttribute: (k: string) => k === "data-notist-href",
      getAttribute: (k: string) => (k === "data-notist-href" ? "README" : null),
    };
    const linkEvent = {
      composedPath: () => [anchor, container],
      target: anchor,
    } as unknown as Event;

    expect(findActivatedNotistTarget(linkEvent, container)).toEqual({
      kind: "link",
      target: "README",
    });

    const codeEl = {
      nodeType: 1,
      tagName: "CODE",
      hasAttribute: (k: string) => k === "data-orca-code-ref",
      getAttribute: (k: string) =>
        k === "data-orca-code-ref" ? "notes/a.md:42" : null,
    };
    const codeEvent = {
      composedPath: () => [codeEl, container],
      target: codeEl,
    } as unknown as Event;

    expect(findActivatedNotistTarget(codeEvent, container)).toEqual({
      kind: "code-ref",
      codeText: "notes/a.md:42",
    });
  });
});

// Minimal in-memory DOM implementation for exercising enhanceNotistChatDom in pure Bun
class MockNode {
  parentNode: MockElement | null = null;
  constructor(
    public readonly nodeType: number,
    public readonly ownerDocument: MockDocument,
  ) {}
  remove(): void {
    if (!this.parentNode) return;
    const idx = this.parentNode.childNodes.indexOf(this);
    if (idx !== -1) this.parentNode.childNodes.splice(idx, 1);
    this.parentNode = null;
  }
}

class MockComment extends MockNode {
  constructor(
    public readonly data: string,
    doc: MockDocument,
  ) {
    super(8, doc);
  }
}

class MockClassList {
  private readonly classes = new Set<string>();
  constructor(private readonly el: MockElement) {}
  setFromString(raw: string): void {
    this.classes.clear();
    for (const part of raw.split(/\s+/).filter(Boolean)) {
      this.classes.add(part);
    }
  }
  toString(): string {
    return Array.from(this.classes).join(" ");
  }
  add(...names: string[]): void {
    for (const n of names) {
      if (n) this.classes.add(n);
    }
    this.el.syncClassAttr();
  }
  contains(name: string): boolean {
    return this.classes.has(name);
  }
  toggle(name: string, force?: boolean): boolean {
    const next = force ?? !this.classes.has(name);
    if (next) this.classes.add(name);
    else this.classes.delete(name);
    this.el.syncClassAttr();
    return next;
  }
}

class MockElement extends MockNode {
  readonly tagName: string;
  readonly childNodes: MockNode[] = [];
  readonly attributes = new Map<string, string>();
  readonly classList: MockClassList;
  private listeners = new Map<string, Array<(e: unknown) => void>>();
  private _text = "";
  private _innerHTML = "";
  type = "";
  title = "";

  constructor(tag: string, doc: MockDocument) {
    super(1, doc);
    this.tagName = tag.toUpperCase();
    this.classList = new MockClassList(this);
  }

  get parentElement(): MockElement | null {
    return this.parentNode;
  }

  get className(): string {
    return this.classList.toString();
  }

  set className(val: string) {
    this.classList.setFromString(val);
    this.syncClassAttr();
  }

  syncClassAttr(): void {
    const str = this.classList.toString();
    if (str) this.attributes.set("class", str);
    else this.attributes.delete("class");
  }

  get textContent(): string {
    if (this.childNodes.length === 0) return this._text;
    return this.childNodes
      .map((c) => (c instanceof MockElement ? c.textContent : ""))
      .join("");
  }

  set textContent(val: string) {
    this.childNodes.length = 0;
    this._text = val;
  }

  get innerHTML(): string {
    return this._innerHTML;
  }

  set innerHTML(val: string) {
    this._innerHTML = val;
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
    if (name === "class") this.classList.setFromString(value);
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  hasAttribute(name: string): boolean {
    return this.attributes.has(name);
  }

  appendChild<T extends MockNode>(child: T): T {
    child.remove();
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }

  insertBefore<T extends MockNode>(newNode: T, refNode: MockNode | null): T {
    newNode.remove();
    newNode.parentNode = this;
    if (!refNode) {
      this.childNodes.push(newNode);
      return newNode;
    }
    const idx = this.childNodes.indexOf(refNode);
    if (idx === -1) this.childNodes.push(newNode);
    else this.childNodes.splice(idx, 0, newNode);
    return newNode;
  }

  replaceChild<T extends MockNode>(newNode: MockNode, oldNode: T): T {
    const idx = this.childNodes.indexOf(oldNode);
    if (idx !== -1) {
      newNode.remove();
      newNode.parentNode = this;
      oldNode.parentNode = null;
      this.childNodes[idx] = newNode;
    }
    return oldNode;
  }

  matches(selector: string): boolean {
    for (const part of selector.split(",").map((s) => s.trim())) {
      if (part.startsWith(".")) {
        if (this.classList.contains(part.slice(1))) return true;
      } else if (part.startsWith("[") && part.endsWith("]")) {
        const attr = part.slice(1, -1);
        if (this.hasAttribute(attr)) return true;
      } else if (this.tagName.toLowerCase() === part.toLowerCase()) {
        return true;
      }
    }
    return false;
  }

  closest(selector: string): MockElement | null {
    let cur: MockElement | null = this;
    while (cur) {
      if (cur.matches(selector)) return cur;
      cur = cur.parentNode;
    }
    return null;
  }

  querySelectorAll(selector: string): MockElement[] {
    const results: MockElement[] = [];
    const walk = (node: MockElement) => {
      for (const child of node.childNodes) {
        if (child instanceof MockElement) {
          if (child.matches(selector)) results.push(child);
          walk(child);
        }
      }
    };
    walk(this);
    return results;
  }

  querySelector(selector: string): MockElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  addEventListener(type: string, cb: (e: unknown) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(cb);
    this.listeners.set(type, list);
  }

  dispatchClick(): void {
    const evt = {
      preventDefault: () => {},
      stopPropagation: () => {},
    };
    for (const cb of this.listeners.get("click") ?? []) {
      cb(evt);
    }
  }
}

class MockDocument {
  createElement(tag: string): MockElement {
    return new MockElement(tag, this);
  }
  createComment(data: string): MockComment {
    return new MockComment(data, this);
  }
}

describe("DOM enhancement (code copy button, Mermaid diagrams, tables, inline code refs)", () => {
  test("mounts code copy button, copies source with Copied feedback, wraps tables, and marks inline code refs", async () => {
    const doc = new MockDocument();
    const root = doc.createElement("div");

    // Table
    const table = doc.createElement("table");
    root.appendChild(table);

    // Code block
    const pre = doc.createElement("pre");
    const code = doc.createElement("code");
    code.className = "language-ts";
    code.textContent = "const x = 42;\n";
    pre.appendChild(code);
    root.appendChild(pre);

    // Inline code path ref
    const p = doc.createElement("p");
    const inlineCode = doc.createElement("code");
    inlineCode.textContent = "notes/arch.md:18";
    p.appendChild(inlineCode);
    root.appendChild(p);

    expect(extractCodeBlockLanguage(pre as unknown as Element)).toBe("ts");

    const copiedTexts: string[] = [];
    const cleanup = enhanceNotistChatDom(root as unknown as HTMLElement, {
      vaultRoot: "/vault",
      copyText: async (text) => {
        copiedTexts.push(text);
      },
      copyResetMs: 25,
    });

    // Table wrapped for horizontal scrolling
    expect(
      table.parentElement?.classList.contains("orca-notist-table-wrap"),
    ).toBe(true);

    // Code block wrapped with language label & Copy button
    const codeWrap = root.querySelector(".orca-notist-code-block");
    expect(codeWrap).not.toBeNull();
    expect(codeWrap?.querySelector(".orca-md-pre-lang")?.textContent).toBe(
      "ts",
    );

    const copyBtn = codeWrap?.querySelector("[data-orca-copy-btn]");
    expect(copyBtn).not.toBeNull();
    expect(copyBtn?.innerHTML).toContain("Copy");

    copyBtn?.dispatchClick();
    await new Promise((r) => setTimeout(r, 5));
    expect(copiedTexts).toEqual(["const x = 42;"]);
    expect(copyBtn?.classList.contains("is-copied")).toBe(true);
    expect(copyBtn?.innerHTML).toContain("Copied");

    // Resets back to Copy after timeout
    await new Promise((r) => setTimeout(r, 40));
    expect(copyBtn?.classList.contains("is-copied")).toBe(false);
    expect(copyBtn?.innerHTML).toContain("Copy");

    // Inline code path enhanced as clickable reference
    expect(inlineCode.classList.contains("orca-notist-code-link")).toBe(true);
    expect(inlineCode.getAttribute("data-orca-code-ref")).toBe(
      "notes/arch.md:18",
    );

    cleanup();
  });

  test("renders Mermaid code blocks reactively on theme changes and falls back cleanly on syntax error", async () => {
    const doc = new MockDocument();
    const root = doc.createElement("div");

    const goodPre = doc.createElement("pre");
    const goodCode = doc.createElement("code");
    goodCode.className = "language-mermaid";
    goodCode.textContent = "graph LR\n  A --> B\n";
    goodPre.appendChild(goodCode);
    root.appendChild(goodPre);

    const badPre = doc.createElement("pre");
    const badCode = doc.createElement("code");
    badCode.className = "language-mermaid";
    badCode.textContent = "invalid mermaid syntax";
    badPre.appendChild(badCode);
    root.appendChild(badPre);

    let themeListener: ((theme: MermaidThemeMode) => void) | null = null;
    const cleanup = enhanceNotistChatDom(root as unknown as HTMLElement, {
      vaultRoot: "/vault",
      getMermaidTheme: () => "light",
      subscribeMermaidThemeChange: (cb) => {
        themeListener = cb;
        return () => {
          themeListener = null;
        };
      },
      getCachedMermaid: () => undefined,
      renderMermaid: async (source, theme) => {
        if (source.includes("invalid")) {
          return { svg: null, error: "parse error" };
        }
        return { svg: `<svg data-theme="${theme}">diagram</svg>`, error: null };
      },
    });

    await new Promise((r) => setTimeout(r, 10));

    // Good Mermaid diagram renders SVG
    const mermaidCards = root.querySelectorAll(".orca-notist-mermaid");
    expect(mermaidCards).toHaveLength(1);
    expect(
      mermaidCards[0]?.querySelector(".orca-notist-mermaid-body")?.innerHTML,
    ).toContain('data-theme="light"');

    // Invalid Mermaid silently falls back to standard code block
    const fallbackCodeBlocks = root.querySelectorAll(".orca-notist-code-block");
    expect(fallbackCodeBlocks).toHaveLength(1);
    expect(
      fallbackCodeBlocks[0]?.querySelector(".orca-md-pre-lang")?.textContent,
    ).toBe("mermaid");

    // Theme switch re-renders Mermaid diagram in dark mode
    themeListener?.("dark");
    await new Promise((r) => setTimeout(r, 10));
    expect(
      mermaidCards[0]?.querySelector(".orca-notist-mermaid-body")?.innerHTML,
    ).toContain('data-theme="dark"');

    cleanup();
    expect(themeListener).toBeNull();
  });
});
