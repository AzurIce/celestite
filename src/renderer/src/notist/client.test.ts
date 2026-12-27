import { afterEach, describe, expect, test } from "bun:test";
import type { CelestiteApi, WorkspaceChangeEvent } from "../../../shared/ipc";
import type { LspServerStatus } from "../../../shared/lsp";
import { getLspClient } from "../lsp/client";
import { NotistClient, rewriteCustomElementTags } from "./client";
import {
  buildNotistComponentCandidates,
  extractNotistLivePreviewCaps,
  isNotistDependencyPath,
  WORKSPACE_ASSET_BASE_URL,
} from "./protocol";
import type {
  InspectDocumentResponse,
  PreviewWidgetsOutput,
  RenderDocumentResponse,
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
            evalWidgetsIr: true,
            evaluateDocument: true,
            renderDocument: true,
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
      evalWidgetsIr: true,
      evaluateDocument: true,
      renderDocument: true,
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
      evalWidgetsIr: false,
      evaluateDocument: false,
      renderDocument: false,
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

interface FakeNode {
  nodeType: number;
  parentNode: FakeContainer | null;
  serialize(): string;
}

class FakeTextNode implements FakeNode {
  nodeType = 3;
  parentNode: FakeContainer | null = null;
  constructor(public data: string) {}
  serialize(): string {
    return this.data;
  }
}

class FakeCommentNode implements FakeNode {
  nodeType = 8;
  parentNode: FakeContainer | null = null;
  constructor(public data: string) {}
  serialize(): string {
    return `<!--${this.data}-->`;
  }
}

class FakeContainer {
  childNodes: FakeNode[] = [];
  get firstChild(): FakeNode | null {
    return this.childNodes[0] ?? null;
  }
  appendChild(node: FakeNode): FakeNode {
    if (node.parentNode) {
      const idx = node.parentNode.childNodes.indexOf(node);
      if (idx >= 0) node.parentNode.childNodes.splice(idx, 1);
    }
    node.parentNode = this;
    this.childNodes.push(node);
    return node;
  }
}

class FakeDocumentFragment extends FakeContainer {
  constructor(public ownerDocument: FakeDocument) {
    super();
  }
  serializeChildren(): string {
    return this.childNodes.map((n) => n.serialize()).join("");
  }
}

const VOID_ELEMENTS = new Set(["br", "hr", "img", "input", "meta", "link"]);

class FakeElement extends FakeContainer implements FakeNode {
  nodeType = 1;
  parentNode: FakeContainer | null = null;
  tagName: string;
  attributes: Array<{ name: string; value: string }> = [];
  content?: FakeDocumentFragment;

  constructor(
    tag: string,
    private readonly ownerDoc: FakeDocument,
  ) {
    super();
    this.tagName = tag.toUpperCase();
    if (tag.toLowerCase() === "template") {
      this.content = new FakeDocumentFragment(ownerDoc.inertDoc ?? ownerDoc);
    }
  }

  setAttribute(name: string, value: string): void {
    const existing = this.attributes.find((a) => a.name === name);
    if (existing) existing.value = value;
    else this.attributes.push({ name, value });
  }

  replaceWith(next: FakeNode): void {
    const parent = this.parentNode;
    if (!parent) return;
    const idx = parent.childNodes.indexOf(this);
    if (idx === -1) return;
    if (next.parentNode) {
      const oldIdx = next.parentNode.childNodes.indexOf(next);
      if (oldIdx >= 0) next.parentNode.childNodes.splice(oldIdx, 1);
    }
    next.parentNode = parent;
    parent.childNodes[idx] = next;
    this.parentNode = null;
  }

  get innerHTML(): string {
    if (this.content) return this.content.serializeChildren();
    return this.childNodes.map((n) => n.serialize()).join("");
  }

  set innerHTML(html: string) {
    const target: FakeContainer = this.content ?? this;
    target.childNodes = [];
    parseFakeHtml(html, target, this.ownerDoc);
  }

  serialize(): string {
    const lower = this.tagName.toLowerCase();
    const attrs = this.attributes
      .map((a) => ` ${a.name}="${a.value.replace(/"/g, "&quot;")}"`)
      .join("");
    if (VOID_ELEMENTS.has(lower)) {
      return `<${lower}${attrs}>`;
    }
    const inner = this.content
      ? this.content.serializeChildren()
      : this.childNodes.map((n) => n.serialize()).join("");
    return `<${lower}${attrs}>${inner}</${lower}>`;
  }
}

class FakeDocument {
  createdTags: string[] = [];
  inertDoc?: FakeDocument;
  constructor(withInert = false) {
    if (withInert) {
      this.inertDoc = new FakeDocument(false);
    }
  }
  createElement(tag: string): FakeElement {
    this.createdTags.push(tag);
    return new FakeElement(tag, this);
  }
}

function parseFakeHtml(
  html: string,
  root: FakeContainer,
  doc: FakeDocument,
): void {
  const stack: FakeContainer[] = [root];
  let i = 0;
  while (i < html.length) {
    const lt = html.indexOf("<", i);
    if (lt === -1) {
      stack[stack.length - 1]!.appendChild(new FakeTextNode(html.slice(i)));
      break;
    }
    if (lt > i) {
      stack[stack.length - 1]!.appendChild(new FakeTextNode(html.slice(i, lt)));
    }
    if (html.startsWith("<!--", lt)) {
      const end = html.indexOf("-->", lt + 4);
      const commentEnd = end === -1 ? html.length : end;
      stack[stack.length - 1]!.appendChild(
        new FakeCommentNode(html.slice(lt + 4, commentEnd)),
      );
      i = end === -1 ? html.length : end + 3;
      continue;
    }

    let p = lt + 1;
    const isClosing = html[p] === "/";
    if (isClosing) p += 1;
    const nameStart = p;
    while (p < html.length && /[A-Za-z0-9-]/.test(html[p])) p += 1;
    const tagName = html.slice(nameStart, p);

    let q: '"' | "'" | null = null;
    let gt = p;
    while (gt < html.length) {
      const ch = html[gt];
      if (q) {
        if (ch === q) q = null;
      } else if (ch === '"' || ch === "'") {
        q = ch;
      } else if (ch === ">") {
        break;
      }
      gt += 1;
    }

    if (isClosing) {
      if (stack.length > 1) stack.pop();
      i = gt + 1;
      continue;
    }

    const attrSlice = html.slice(p, gt);
    const selfClosing = /\/\s*$/.test(attrSlice);
    const el = doc.createElement(tagName);
    const attrRe =
      /([A-Za-z0-9_:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
    const cleanAttrSlice = attrSlice.replace(/\/\s*$/, "");
    let m: RegExpExecArray | null;
    while ((m = attrRe.exec(cleanAttrSlice))) {
      const val = (m[2] ?? m[3] ?? m[4] ?? "").replace(/&quot;/g, '"');
      el.setAttribute(m[1], val);
    }

    stack[stack.length - 1]!.appendChild(el);
    if (!selfClosing && !VOID_ELEMENTS.has(tagName.toLowerCase())) {
      stack.push(el.content ?? el);
    }
    i = gt + 1;
  }
}

describe("rewriteCustomElementTags", () => {
  const originalDocument = (globalThis as { document?: unknown }).document;

  afterEach(() => {
    if (originalDocument === undefined) {
      delete (globalThis as { document?: unknown }).document;
    } else {
      (globalThis as { document?: unknown }).document = originalDocument;
    }
  });

  const sampleHtml = [
    `<notist-timeline id="t1" data-note="mentions <notist-timeline>">`,
    `<!-- <notist-timeline> comment untouched -->`,
    `<notist-timeline-item notist-start="2025">`,
    `<span slot="header">Literal &lt;notist-timeline&gt; prose</span>`,
    `<notist-badge kind="ok">ready</notist-badge>`,
    `</notist-timeline-item>`,
    `</notist-timeline>`,
  ].join("");

  test("rewrites custom elements via <template> DOM traversal while preserving attributes, Light DOM, slots, comments, and prose text", () => {
    const fakeDoc = new FakeDocument(true);
    (globalThis as { document?: unknown }).document = fakeDoc;

    const rewritten = rewriteCustomElementTags(
      sampleHtml,
      new Map([
        ["notist-timeline", "notist-timeline-r1"],
        ["notist-badge", "notist-badge-r2"],
      ]),
    );

    expect(rewritten).toContain(
      `<notist-timeline-r1 id="t1" data-note="mentions <notist-timeline>">`,
    );
    expect(rewritten).toContain(`</notist-timeline-r1>`);
    // Prefix-overlapping tag notist-timeline-item must NOT be rewritten
    expect(rewritten).toContain(`<notist-timeline-item notist-start="2025">`);
    expect(rewritten).toContain(`</notist-timeline-item>`);
    // Nested custom element rewritten with attributes and text preserved
    expect(rewritten).toContain(
      `<notist-badge-r2 kind="ok">ready</notist-badge-r2>`,
    );
    // Escaped prose text, slot attribute, and comment remain intact
    expect(rewritten).toContain(
      `<span slot="header">Literal &lt;notist-timeline&gt; prose</span>`,
    );
    expect(rewritten).toContain(`<!-- <notist-timeline> comment untouched -->`);
    // Replacement elements were constructed via the inert template document
    expect(fakeDoc.inertDoc!.createdTags).toEqual([
      "notist-badge-r2",
      "notist-timeline-r1",
    ]);
  });

  test("rewrites nested <template> content safely in DOM mode", () => {
    const fakeDoc = new FakeDocument(true);
    (globalThis as { document?: unknown }).document = fakeDoc;

    const html = `<notist-card><template><notist-badge label="hi"></notist-badge></template></notist-card>`;
    const rewritten = rewriteCustomElementTags(
      html,
      new Map([
        ["notist-card", "notist-card-r1"],
        ["notist-badge", "notist-badge-r1"],
      ]),
    );
    expect(rewritten).toBe(
      `<notist-card-r1><template><notist-badge-r1 label="hi"></notist-badge-r1></template></notist-card-r1>`,
    );
  });

  test("fallback HTML scanner preserves prose text, comments, attributes, and nested tags when document is absent", () => {
    delete (globalThis as { document?: unknown }).document;

    const rewritten = rewriteCustomElementTags(
      sampleHtml,
      new Map([
        ["notist-timeline", "notist-timeline-r1"],
        ["notist-badge", "notist-badge-r2"],
      ]),
    );

    expect(rewritten).toContain(
      `<notist-timeline-r1 id="t1" data-note="mentions <notist-timeline>">`,
    );
    expect(rewritten).toContain(`</notist-timeline-r1>`);
    expect(rewritten).toContain(`<notist-timeline-item notist-start="2025">`);
    expect(rewritten).toContain(
      `<notist-badge-r2 kind="ok">ready</notist-badge-r2>`,
    );
    expect(rewritten).toContain(
      `<span slot="header">Literal &lt;notist-timeline&gt; prose</span>`,
    );
    expect(rewritten).toContain(`<!-- <notist-timeline> comment untouched -->`);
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

    let evalWidgetsResult: PreviewWidgetsOutput | null = null;
    let renderDocResult: RenderDocumentResponse | null = null;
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
            renderDocument: true,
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
          if (method === "notist/renderDocument") return renderDocResult;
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
      setEvalWidgetsResult: (res: PreviewWidgetsOutput | null) => {
        evalWidgetsResult = res;
      },
      setInspectDocumentResult: (res: InspectDocumentResponse | null) => {
        inspectDocResult = res;
      },
      setRenderDocResult: (res: RenderDocumentResponse | null) => {
        renderDocResult = res;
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

  test("registers original tag on first load, bumps rev and rewrites HTML on component file change, and ignores .md/.not edits", async () => {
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
          html: `<notist-vault-components-pacing speed="fast">body</notist-vault-components-pacing>`,
          error: null,
        },
        {
          slotId: 2,
          kind: "notist-block-expr",
          isBlock: true,
          from: 11,
          to: 20,
          html: `<notist-vault-components-content-ir></notist-vault-components-content-ir>`,
          error: null,
        },
      ],
      components: [pacingComp, contentIrComp],
    });

    // 1. Initial load: registers original tags without rev prefix, awaits registration
    const first = await env.client.evalWidgets("/vault", "note.not");
    expect(first).not.toBeNull();
    expect(env.definedTags).toEqual([
      "notist-vault-components-pacing",
      "notist-vault-components-content-ir",
    ]);
    expect(env.importedUrls).toEqual([
      "celestite-file://workspace/_notist/pkgs/vault-components/components/pacing/index.js",
      "celestite-file://workspace/_notist/pkgs/vault-components/components/content_ir/index.js",
    ]);
    expect(first!.widgets[0]!.html).toBe(
      `<notist-vault-components-pacing speed="fast">body</notist-vault-components-pacing>`,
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
    expect(afterReload!.widgets[0]!.html).toBe(
      `<notist-vault-components-pacing-r1 speed="fast">body</notist-vault-components-pacing-r1>`,
    );
    // Unchanged content_ir stays at rev 0
    expect(afterReload!.widgets[1]!.html).toBe(
      `<notist-vault-components-content-ir></notist-vault-components-content-ir>`,
    );

    // 4. Subsequent renderDocument keeps activeTag -r1 without reloading again
    env.setRenderDocResult({
      html: `<div><notist-vault-components-pacing speed="slow"></notist-vault-components-pacing></div>`,
      title: null,
      headings: [],
      components: [pacingComp],
      error: null,
      missingImports: [],
      missingData: [],
    });
    const rendered = await env.client.renderDocument("/vault", "note.not");
    expect(env.importedUrls).toHaveLength(3);
    expect(rendered!.html).toBe(
      `<div><notist-vault-components-pacing-r1 speed="slow"></notist-vault-components-pacing-r1></div>`,
    );

    unsub();
  });

  test("reloads only components whose assetHash changed even after broad events or focus fallback", async () => {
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
          html: `<notist-vault-components-pacing></notist-vault-components-pacing>`,
          error: null,
        },
        {
          slotId: 2,
          kind: "notist-block-expr",
          isBlock: true,
          from: 6,
          to: 10,
          html: `<notist-vault-components-content-ir></notist-vault-components-content-ir>`,
          error: null,
        },
      ],
      components: [
        { ...pacingComp, assetHash: "hash-p1" },
        { ...contentIrComp, assetHash: "hash-c1" },
      ],
    });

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
    env.setEvalWidgetsResult({
      widgets: [
        {
          slotId: 1,
          kind: "notist-block-expr",
          isBlock: true,
          from: 0,
          to: 5,
          html: `<notist-vault-components-pacing></notist-vault-components-pacing>`,
          error: null,
        },
        {
          slotId: 2,
          kind: "notist-block-expr",
          isBlock: true,
          from: 6,
          to: 10,
          html: `<notist-vault-components-content-ir></notist-vault-components-content-ir>`,
          error: null,
        },
      ],
      components: [
        { ...pacingComp, assetHash: "hash-p2" },
        { ...contentIrComp, assetHash: "hash-c1" },
      ],
    });

    const res1 = await env.client.evalWidgets("/vault", "note.not");
    expect(env.client.getComponentState(pacingComp.tag)?.rev).toBe(1);
    expect(env.client.getComponentState(contentIrComp.tag)?.rev).toBe(0);
    expect(env.client.getComponentState(contentIrComp.tag)?.dirty).toBe(false);
    expect(res1!.widgets[0]!.html).toBe(
      `<notist-vault-components-pacing-r1></notist-vault-components-pacing-r1>`,
    );
    expect(res1!.widgets[1]!.html).toBe(
      `<notist-vault-components-content-ir></notist-vault-components-content-ir>`,
    );

    // Focus fallback (notifyExternalChange, no watcher event): content_ir hash changes externally
    env.client.notifyExternalChange();
    env.setEvalWidgetsResult({
      widgets: [
        {
          slotId: 1,
          kind: "notist-block-expr",
          isBlock: true,
          from: 0,
          to: 5,
          html: `<notist-vault-components-pacing></notist-vault-components-pacing>`,
          error: null,
        },
        {
          slotId: 2,
          kind: "notist-block-expr",
          isBlock: true,
          from: 6,
          to: 10,
          html: `<notist-vault-components-content-ir></notist-vault-components-content-ir>`,
          error: null,
        },
      ],
      components: [
        { ...pacingComp, assetHash: "hash-p2" },
        { ...contentIrComp, assetHash: "hash-c2" },
      ],
    });

    const res2 = await env.client.evalWidgets("/vault", "note.not");
    expect(env.client.getComponentState(pacingComp.tag)?.rev).toBe(1);
    expect(env.client.getComponentState(contentIrComp.tag)?.rev).toBe(1);
    expect(env.importedUrls.at(-1)).toBe(
      "celestite-file://workspace/_notist/rev/1/_notist/pkgs/vault-components/components/content_ir/index.js",
    );
    expect(res2!.widgets[0]!.html).toBe(
      `<notist-vault-components-pacing-r1></notist-vault-components-pacing-r1>`,
    );
    expect(res2!.widgets[1]!.html).toBe(
      `<notist-vault-components-content-ir-r1></notist-vault-components-content-ir-r1>`,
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
          html: `<notist-vault-components-pacing></notist-vault-components-pacing>`,
          error: null,
        },
      ],
      components: [pacingComp],
    });

    // Vault 1 takes original tag
    const v1 = await env.client.evalWidgets("/vault-1", "a.not");
    expect(v1!.widgets[0]!.html).toBe(
      `<notist-vault-components-pacing></notist-vault-components-pacing>`,
    );
    expect(env.definedTags).toEqual(["notist-vault-components-pacing"]);

    // Switch to Vault 2 -> resetWorkspace clears per-vault state, avoids occupied tag
    env.client.resetWorkspace();
    const v2 = await env.client.evalWidgets("/vault-2", "b.not");
    expect(v2!.widgets[0]!.html).toBe(
      `<notist-vault-components-pacing-r1></notist-vault-components-pacing-r1>`,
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
    expect(v3!.widgets[0]!.html).toBe(
      `<notist-vault-components-pacing-r2></notist-vault-components-pacing-r2>`,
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
});
