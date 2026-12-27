import { afterEach, describe, expect, test } from "bun:test";
import { createRoot, flush } from "solid-js";
import type { CelestiteApi, WorkspaceChangeEvent } from "../../../shared/ipc";
import type { LspServerStatus } from "../../../shared/lsp";
import { getLspClient } from "../lsp/client";
import type { WorkspaceState } from "../store/workspace";
import {
  createElectronAssetUrlResolver,
  createHttpAssetUrlResolver,
} from "../transport/assets";
import type { NoteDocument } from "../types";
import { createEditorResolver } from "../workbench/resolver";
import { createTabManager } from "../workbench/tabs";
import type { EditorProviderDefinition } from "../workbench/types";
import { NotistClient } from "./client";
import {
  buildPackageViewEditorId,
  buildPackageViewKey,
  createCelestiteViewHost,
  createNotistPackageViewProviderSource,
  extractCelestiteViewsFromModule,
  isNotistPackageViewEditorId,
  parseNotistPackageViewKey,
  resolvePackageViewAssetUrl,
  resolveSourceSpan,
  type CelestiteCursorInfo,
  type CelestiteThemeMode,
  type CelestiteViewDefinition,
  type NotistComponentModule,
} from "./packageViews";
import type {
  PreviewWidgetsOutput,
  RenderDocumentResponse,
  RequiredComponent,
} from "./types";

describe("extractCelestiteViewsFromModule", () => {
  test("extracts single celestiteView, array celestiteViews, deduplicates ids, and ignores invalid entries", () => {
    const viewA: CelestiteViewDefinition = {
      id: "graph",
      title: "Graph Studio",
      description: "Interactive graph explorer",
      mount: () => ({ dispose() {} }),
    };
    const viewB: CelestiteViewDefinition = {
      id: "table",
      title: "Data Grid",
      mount: () => ({ dispose() {} }),
    };

    const views = extractCelestiteViewsFromModule({
      celestiteView: viewA,
      celestiteViews: [
        { ...viewA, title: "Duplicate Graph" },
        viewB,
        { id: "", title: "Empty ID", mount: () => ({ dispose() {} }) },
        { id: "no-mount", title: "Missing mount" },
        {
          id: "bad-desc",
          title: "Bad desc",
          description: 42,
          mount: () => ({ dispose() {} }),
        },
        null,
      ],
    });

    expect(
      views.map((v) => ({
        id: v.id,
        title: v.title,
        description: v.description,
      })),
    ).toEqual([
      {
        id: "graph",
        title: "Graph Studio",
        description: "Interactive graph explorer",
      },
      { id: "table", title: "Data Grid", description: undefined },
    ]);
  });

  test("builds and parses dynamic package view editor IDs", () => {
    const key = buildPackageViewKey(
      {
        tag: "notist-demo-studio",
        modulePath: "pkg:demo/lib.not",
        name: "studio",
      },
      "main",
    );
    const editorId = buildPackageViewEditorId(key);
    expect(key).toBe("notist-demo-studio:main");
    expect(editorId).toBe("notist-pkg-view:notist-demo-studio:main");
    expect(isNotistPackageViewEditorId(editorId)).toBe(true);
    expect(isNotistPackageViewEditorId("notist-ir")).toBe(false);
    expect(parseNotistPackageViewKey(editorId)).toBe("notist-demo-studio:main");
    expect(parseNotistPackageViewKey("notist")).toBeNull();
  });
});

describe("resolveSourceSpan (UTF-8 bytes & 0-based line/character -> UTF-16)", () => {
  test("converts UTF-8 byteStart/byteEnd accurately across ASCII, CJK, and emoji surrogate pairs", () => {
    // Line 1: "A中🎵B\n"
    // UTF-8 bytes: 'A'(1) + '中'(3) + '🎵'(4) + 'B'(1) + '\n'(1) = 10 bytes
    // UTF-16 units: 'A'(1) + '中'(1) + '🎵'(2) + 'B'(1) + '\n'(1) = 6 units
    // Line 2: "你好 world\n"
    // '你'(3) + '好'(3) + ' '(1) + 'world'(5) = 12 bytes
    const text = "A中🎵B\n你好 world\n";
    const encoder = new TextEncoder();

    const byteOffsetOf = (substr: string) => {
      const utf16Idx = text.indexOf(substr);
      expect(utf16Idx).toBeGreaterThanOrEqual(0);
      const byteStart = encoder.encode(text.slice(0, utf16Idx)).length;
      const byteEnd = byteStart + encoder.encode(substr).length;
      return { utf16Idx, byteStart, byteEnd };
    };

    // Highlight "B" after 3-byte CJK + 4-byte emoji on line 1 (0-based line 0, char 4..5)
    const bSpan = byteOffsetOf("B");
    expect(bSpan.byteStart).toBe(8);
    expect(bSpan.byteEnd).toBe(9);
    expect(
      resolveSourceSpan(text, {
        byteStart: bSpan.byteStart,
        byteEnd: bSpan.byteEnd,
      }),
    ).toEqual({
      startLine: 0,
      startCharacter: 4,
      endLine: 0,
      endCharacter: 5,
      utf16From: 4,
      utf16To: 5,
    });

    // Highlight "world" on line 2 after 2 CJK chars + space (0-based line 1, char 3..8)
    const worldSpan = byteOffsetOf("world");
    expect(
      resolveSourceSpan(text, {
        byteStart: worldSpan.byteStart,
        byteEnd: worldSpan.byteEnd,
      }),
    ).toEqual({
      startLine: 1,
      startCharacter: 3,
      endLine: 1,
      endCharacter: 8,
      utf16From: worldSpan.utf16Idx,
      utf16To: worldSpan.utf16Idx + 5,
    });

    // Block span including trailing newline trims visual highlight to end of line
    const fullLine2 = byteOffsetOf("你好 world\n");
    const resolvedBlock = resolveSourceSpan(text, {
      byteStart: fullLine2.byteStart,
      byteEnd: fullLine2.byteEnd,
    });
    expect(resolvedBlock).toEqual({
      startLine: 1,
      startCharacter: 0,
      endLine: 1,
      endCharacter: 8,
      utf16From: 6,
      utf16To: 14,
    });
  });

  test("supports 0-based startLine/startCharacter spans and rejects empty spans", () => {
    const text = "first line\nsecond line\n";
    expect(
      resolveSourceSpan(text, {
        startLine: 1,
        startCharacter: 0,
        endLine: 1,
        endCharacter: 6,
      }),
    ).toEqual({
      startLine: 1,
      startCharacter: 0,
      endLine: 1,
      endCharacter: 6,
      utf16From: 11,
      utf16To: 17,
    });

    expect(resolveSourceSpan(text, {})).toBeNull();
  });
});

describe("resolvePackageViewAssetUrl", () => {
  const electronAssets = createElectronAssetUrlResolver();
  const httpAssets = createHttpAssetUrlResolver();

  test("resolves workspace-root-relative ResourcePath and document-relative paths in Electron & HTTP modes", () => {
    // Workspace-root relative (default, e.g. Notist IR ResourcePath)
    expect(
      resolvePackageViewAssetUrl(
        "projects/demo/note.md",
        "assets/audio/sample clip.wav",
        undefined,
        electronAssets,
      ),
    ).toBe("celestite-file://workspace/assets/audio/sample%20clip.wav");

    expect(
      resolvePackageViewAssetUrl(
        "projects/demo/note.md",
        "/assets/audio/sample.mp3?v=2#t=10",
        undefined,
        httpAssets,
      ),
    ).toBe("/api/files/assets/audio/sample.mp3?v=2#t=10");

    // Document-relative (`relativeToDoc: true`)
    expect(
      resolvePackageViewAssetUrl(
        "projects/demo/note.md",
        "./local.flac",
        { relativeToDoc: true },
        electronAssets,
      ),
    ).toBe("celestite-file://workspace/projects/demo/local.flac");

    expect(
      resolvePackageViewAssetUrl(
        "projects/demo/note.md",
        "../shared/voice.opus",
        { relativeToDoc: true },
        httpAssets,
      ),
    ).toBe("/api/files/projects/shared/voice.opus");

    // Leading slash resolves from workspace root even when relativeToDoc is true
    expect(
      resolvePackageViewAssetUrl(
        "projects/demo/note.md",
        "/media/root.m4a",
        { relativeToDoc: true },
        electronAssets,
      ),
    ).toBe("celestite-file://workspace/media/root.m4a");
  });

  test("passes through safe URLs and rejects path escapes or unsafe schemes", () => {
    expect(
      resolvePackageViewAssetUrl(
        "note.md",
        "https://example.com/audio.mp3",
        undefined,
        electronAssets,
      ),
    ).toBe("https://example.com/audio.mp3");
    expect(
      resolvePackageViewAssetUrl(
        "note.md",
        "celestite-file://workspace/a/b.wav",
        undefined,
        electronAssets,
      ),
    ).toBe("celestite-file://workspace/a/b.wav");
    expect(
      resolvePackageViewAssetUrl(
        "projects/demo/note.md",
        "../../../etc/passwd",
        { relativeToDoc: true },
        electronAssets,
      ),
    ).toBe("");
    expect(
      resolvePackageViewAssetUrl(
        "note.md",
        "javascript:alert(1)",
        undefined,
        electronAssets,
      ),
    ).toBe("");
    expect(
      resolvePackageViewAssetUrl(
        "note.md",
        "file:///etc/passwd",
        undefined,
        electronAssets,
      ),
    ).toBe("");
  });
});

describe("createCelestiteViewHost", () => {
  test("wires protocolVersion, inspectDocument defaults, source sync, cursor utf8Offset, theme, and disposal cleanup", async () => {
    let docText = "Hello 世界\nLine 2\n";
    let theme: CelestiteThemeMode = "light";
    const docListeners = new Set<(text: string) => void>();
    const themeListeners = new Set<(next: CelestiteThemeMode) => void>();
    const inspectCalls: unknown[] = [];
    const renderCalls: unknown[] = [];
    const revealedLocations: unknown[] = [];
    const hoverTargets: unknown[] = [];

    const controller = createCelestiteViewHost({
      docId: "doc-1",
      getDocPath: () => "notes/demo.md",
      getDocumentText: () => docText,
      componentModulePath: "pkg:demo-kit/lib.not",
      inspectDocument: async (opts) => {
        inspectCalls.push(opts);
        return { stages: { evaluated: [] } };
      },
      renderDocument: async (opts) => {
        renderCalls.push(opts);
        return { html: "<div />" };
      },
      openLocation: (relPath, line, character, opts) => {
        revealedLocations.push({ relPath, line, character, opts });
      },
      setHoverHighlight: (target) => {
        hoverTargets.push(target);
      },
      subscribeDocumentChange: (listener) => {
        docListeners.add(listener);
        return () => docListeners.delete(listener);
      },
      getTheme: () => theme,
      subscribeTheme: (listener) => {
        themeListeners.add(listener);
        return () => themeListeners.delete(listener);
      },
      assetResolver: createElectronAssetUrlResolver(),
    });

    const { host } = controller;
    expect(host.protocolVersion).toBe(1);
    expect(host.docId).toBe("doc-1");
    expect(host.docPath).toBe("notes/demo.md");
    expect(host.componentModulePath).toBe("pkg:demo-kit/lib.not");
    expect(host.theme).toBe("light");
    expect(host.getDocumentText()).toBe(docText);

    // inspectDocument defaults: stages=["evaluated"], maxNodes=100000, unsaved buffer text
    await host.inspectDocument();
    expect(inspectCalls[0]).toEqual({
      text: docText,
      stages: ["evaluated"],
      maxNodes: 100000,
    });

    await host.inspectDocument({
      stages: ["lowered", "evaluated"],
      maxNodes: 500,
      selector: "ctor:list",
    });
    expect(inspectCalls[1]).toEqual({
      text: docText,
      stages: ["lowered", "evaluated"],
      maxNodes: 500,
      selector: "ctor:list",
    });

    // renderDocument forwards sourceMap + unsaved text
    await host.renderDocument({ sourceMap: true });
    expect(renderCalls[0]).toEqual({ text: docText, sourceMap: true });

    // resolveAssetUrl
    expect(host.resolveAssetUrl("audio/clip.wav")).toBe(
      "celestite-file://workspace/audio/clip.wav",
    );
    expect(host.resolveAssetUrl("./clip.wav", { relativeToDoc: true })).toBe(
      "celestite-file://workspace/notes/clip.wav",
    );

    // revealSource + hoverSource with UTF-8 byte offsets around CJK characters
    // "Hello " = 6 bytes, "世界" = 6 bytes -> bytes 6..12 = UTF-16 6..8
    host.revealSource({ byteStart: 6, byteEnd: 12 });
    expect(revealedLocations).toEqual([
      {
        relPath: "notes/demo.md",
        line: 0,
        character: 6,
        opts: {
          endLine: 0,
          endCharacter: 8,
          highlightFlash: true,
          preferTextEditorPane: true,
        },
      },
    ]);

    host.hoverSource({ byteStart: 6, byteEnd: 12 });
    host.hoverSource(null);
    expect(hoverTargets).toEqual([{ docId: "doc-1", from: 6, to: 8 }, null]);

    // Listeners: onDocumentChange, onCursorChange (with utf8Offset), onThemeChange
    const receivedTexts: string[] = [];
    const receivedCursors: CelestiteCursorInfo[] = [];
    const receivedThemes: CelestiteThemeMode[] = [];

    host.onDocumentChange((t) => receivedTexts.push(t));
    host.onCursorChange((c) => receivedCursors.push(c));
    host.onThemeChange((t) => receivedThemes.push(t));

    // Line 1 col 9 is right after "Hello 世界" -> UTF-8 byte offset = 12
    controller.emitCursor(1, 9);
    // Duplicate cursor position is deduplicated
    controller.emitCursor(1, 9);
    // Line 2 col 1 -> after "Hello 世界\n" -> UTF-8 byte offset = 13
    controller.emitCursor(2, 1);

    expect(receivedCursors).toEqual([
      { line: 1, column: 9, utf8Offset: 12 },
      { line: 2, column: 1, utf8Offset: 13 },
    ]);

    docText = "Updated\n";
    for (const cb of docListeners) cb(docText);
    expect(receivedTexts).toEqual(["Updated\n"]);

    theme = "dark";
    for (const cb of themeListeners) cb("dark");
    expect(receivedThemes).toEqual(["dark"]);
    expect(host.theme).toBe("dark");

    // dispose() cleans up all tracked listeners and clears hover highlight
    controller.dispose();
    expect(docListeners.size).toBe(0);
    expect(themeListeners.size).toBe(0);
    expect(hoverTargets.at(-1)).toBeNull();

    // Post-disposal cursor emissions are ignored
    controller.emitCursor(1, 1);
    expect(receivedCursors).toHaveLength(2);
  });
});

describe("NotistClient dynamic package view discovery, hot-reload, resolver & split-pane jump", () => {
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

  function setupNotistViewEnv(
    moduleLoader: (url: string) => Promise<NotistComponentModule>,
  ) {
    const registry = new Map<string, CustomElementConstructor>();
    const importedUrls: string[] = [];
    let workspaceListener: ((event?: WorkspaceChangeEvent) => void) | null =
      null;
    let renderResult: RenderDocumentResponse | null = null;
    let evalResult: PreviewWidgetsOutput | null = null;

    (globalThis as { customElements?: CustomElementRegistry }).customElements =
      {
        get: (name: string) => registry.get(name),
        define: (name: string, ctor: CustomElementConstructor) => {
          registry.set(name, ctor);
        },
      } as unknown as CustomElementRegistry;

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
            inspectDocument: true,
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
        request: async (_serverId: string, method: string) => {
          if (method === "notist/renderDocument") return renderResult;
          if (method === "notist/evalWidgets") return evalResult;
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
      importModule: async (url) => {
        importedUrls.push(url);
        return moduleLoader(url);
      },
    });

    return {
      client,
      importedUrls,
      initLsp: () => lsp.init(),
      emitWorkspaceChanged: (event: WorkspaceChangeEvent) => {
        workspaceListener?.(event);
      },
      setRenderResult: (res: RenderDocumentResponse | null) => {
        renderResult = res;
      },
      setEvalResult: (res: PreviewWidgetsOutput | null) => {
        evalResult = res;
      },
    };
  }

  test("discovers celestiteView via discoverDocumentViews (including view-only modules) and hot-reloads on component bundle change", async () => {
    const viewV1: CelestiteViewDefinition = {
      id: "canvas",
      title: "Interactive Canvas",
      description: "v1 view",
      mount: () => ({ dispose() {} }),
    };
    const viewV2: CelestiteViewDefinition = {
      id: "canvas",
      title: "Interactive Canvas v2",
      description: "hot-reloaded view",
      mount: () => ({ dispose() {} }),
    };

    const env = setupNotistViewEnv(async (url) => {
      if (url.includes("_notist/rev/1/")) {
        return { celestiteView: viewV2 };
      }
      // View-only module: exports celestiteView without a default CustomElement
      return { celestiteView: viewV1 };
    });
    await env.initLsp();

    const pkgComp: RequiredComponent = {
      tag: "notist-demo-canvas",
      modulePath: "pkg:demo-canvas/lib.not",
      name: "canvas",
      entryPath: "_notist/pkgs/demo-canvas/dist/index.js",
      scriptCandidates: ["_notist/pkgs/demo-canvas/dist/index.js"],
    };

    env.setRenderResult({
      html: "<div>rendered</div>",
      title: null,
      headings: [],
      components: [pkgComp],
      error: null,
      missingImports: [],
      missingData: [],
    });

    let changeEvents = 0;
    const unsub = env.client.onPackageViewsChanged(() => {
      changeEvents += 1;
    });

    // Discover via lightweight renderDocument probe (without evalWidgets ever running)
    const discoveredV1 = await env.client.discoverDocumentViews(
      "/vault",
      "notes/doc.md",
      "# Demo\n",
    );
    expect(discoveredV1).toHaveLength(1);
    expect(discoveredV1[0]!.revision).toBe(0);
    expect(discoveredV1[0]!.definition.title).toBe("Interactive Canvas");
    expect(discoveredV1[0]!.componentModulePath).toBe(
      "pkg:demo-canvas/lib.not",
    );
    expect(env.importedUrls).toEqual([
      "celestite-file://workspace/_notist/pkgs/demo-canvas/dist/index.js",
    ]);
    expect(changeEvents).toBeGreaterThan(0);

    // Hot-reload: package bundle file changes on disk -> dirties component
    env.emitWorkspaceChanged({
      changes: [
        { path: "packages/demo-canvas/dist/index.js", kind: "changed" },
      ],
      hasUnknownChanges: false,
    });

    const discoveredV2 = await env.client.discoverDocumentViews(
      "/vault",
      "notes/doc.md",
      "# Demo\n",
    );
    expect(discoveredV2).toHaveLength(1);
    expect(discoveredV2[0]!.revision).toBe(1);
    expect(discoveredV2[0]!.definition.title).toBe("Interactive Canvas v2");
    expect(env.importedUrls[1]).toBe(
      "celestite-file://workspace/_notist/rev/1/_notist/pkgs/demo-canvas/dist/index.js",
    );

    // Switching workspaces clears discovered views cleanly
    env.client.resetWorkspace();
    expect(env.client.getDocumentPackageViews("notes/doc.md")).toEqual([]);
    unsub();
  });

  test("integrates dynamic views into EditorResolver (zero noise when absent) and jumps to split text editor from any non-text view", async () => {
    const dynamicView: CelestiteViewDefinition = {
      id: "studio",
      title: "Studio View",
      mount: () => ({ dispose() {} }),
    };

    const env = setupNotistViewEnv(async () => ({
      default: class MockEl {} as unknown as CustomElementConstructor,
      celestiteView: dynamicView,
    }));
    await env.initLsp();

    const comp: RequiredComponent = {
      tag: "notist-kit-studio",
      modulePath: "pkg:kit/lib.not",
      name: "studio",
      entryPath: "_notist/pkgs/kit/studio.js",
      scriptCandidates: ["_notist/pkgs/kit/studio.js"],
    };

    const noteWithView: NoteDocument = {
      id: "doc-with-view",
      name: "studio.md",
      folder: "notes",
      content: "# Studio\n",
      savedContent: "# Studio\n",
      loaded: true,
    };
    const plainNote: NoteDocument = {
      id: "doc-plain",
      name: "plain.md",
      folder: "notes",
      content: "# Plain\n",
      savedContent: "# Plain\n",
      loaded: true,
    };

    const staticProviders: EditorProviderDefinition[] = [
      {
        id: "notist",
        label: "Notist",
        role: "default",
        extensions: ["md", "not"],
        render: () => null as never,
      },
      {
        id: "notist-ir",
        label: "Notist IR",
        role: "option",
        isTextEditor: false,
        extensions: ["md", "not"],
        render: () => null as never,
      },
      {
        id: "plain-text",
        label: "Plain text",
        role: "fallback",
        render: () => null as never,
      },
    ];

    const resolver = createEditorResolver(staticProviders, {
      dynamicSources: [
        createNotistPackageViewProviderSource(
          () => env.client,
          () => null as never,
        ),
      ],
    });

    // Before discovery: zero dynamic views on either document
    expect(resolver.getAvailableEditors(noteWithView).map((p) => p.id)).toEqual(
      ["notist", "notist-ir", "plain-text"],
    );

    // Discover component for notes/studio.md
    env.setRenderResult({
      html: "<notist-kit-studio></notist-kit-studio>",
      title: null,
      headings: [],
      components: [comp],
      error: null,
      missingImports: [],
      missingData: [],
    });
    await env.client.discoverDocumentViews("/vault", "notes/studio.md");

    const pkgEditorId = "notist-pkg-view:notist-kit-studio:studio";
    // Document with component gets the dynamic view button, never preempting default
    expect(resolver.resolveDefault(noteWithView)?.id).toBe("notist");
    expect(resolver.getAvailableEditors(noteWithView).map((p) => p.id)).toEqual(
      ["notist", "notist-ir", pkgEditorId, "plain-text"],
    );
    expect(resolver.getProvider(pkgEditorId)?.isTextEditor).toBe(false);
    expect(resolver.getProvider(pkgEditorId)?.supportsSplitView).toBe(true);

    // Unrelated document has ZERO noise
    expect(resolver.getAvailableEditors(plainNote).map((p) => p.id)).toEqual([
      "notist",
      "notist-ir",
      "plain-text",
    ]);

    // Test generalized tabs.ts preferTextEditorPane navigation:
    // Left pane: Notist text editor, Right pane: Dynamic package view
    const docs = [noteWithView, plainNote];
    const fakeWorkspace = {
      documents: docs,
      getDocument: (id: string) => docs.find((d) => d.id === id),
      ensureDocumentLoaded: async () => undefined,
      reconcileDocumentFromDisk: async () => undefined,
      ensureDocumentByPath: async (relPath: string) =>
        docs.find((d) => `${d.folder}/${d.name}` === relPath) ?? null,
      removeOrphanedDocument: () => undefined,
      hasUnsavedDraft: () => false,
    } as unknown as WorkspaceState;

    let disposeRoot!: () => void;
    let tabs!: ReturnType<typeof createTabManager>;
    let soloTabs!: ReturnType<typeof createTabManager>;
    createRoot((dispose) => {
      disposeRoot = dispose;
      tabs = createTabManager(resolver, fakeWorkspace);
      soloTabs = createTabManager(resolver, fakeWorkspace);
    });

    try {
      tabs.openFile(noteWithView.id);
      flush();
      const leftPaneId = tabs.layoutState().activePaneId;
      tabs.openSplitEditor(noteWithView.id, pkgEditorId, "right");
      flush();
      const rightPaneId = tabs.layoutState().activePaneId;
      expect(rightPaneId).not.toBe(leftPaneId);
      expect(tabs.getPaneActiveTab(rightPaneId)?.editorId).toBe(pkgEditorId);

      // Calling openLocation(..., { preferTextEditorPane: true }) from the dynamic view
      // must jump to the left Notist text editor pane, leaving the right view intact.
      tabs.openLocation("notes/studio.md", 0, 2, {
        endLine: 0,
        endCharacter: 8,
        highlightFlash: true,
        preferTextEditorPane: true,
      });
      await Promise.resolve();
      flush();

      expect(tabs.layoutState().activePaneId).toBe(leftPaneId);
      expect(tabs.pendingLocation()).toMatchObject({
        docId: noteWithView.id,
        paneId: leftPaneId,
        line: 0,
        character: 2,
        endLine: 0,
        endCharacter: 8,
        highlightFlash: true,
      });
      expect(tabs.getPaneActiveTab(rightPaneId)?.editorId).toBe(pkgEditorId);

      // Same behavior for notist-ir split pane
      tabs.switchTabEditor(tabs.getPaneActiveTab(rightPaneId)!.id, "notist-ir");
      tabs.focusPane(rightPaneId);
      flush();
      expect(tabs.layoutState().activePaneId).toBe(rightPaneId);
      tabs.openLocation("notes/studio.md", 0, 4, {
        preferTextEditorPane: true,
      });
      await Promise.resolve();
      flush();
      expect(tabs.layoutState().activePaneId).toBe(leftPaneId);

      // When ONLY the dynamic package view pane is open, preferTextEditorPane falls back
      // to switching/opening the default text editor ("notist").
      soloTabs.openFile(noteWithView.id, { editorId: pkgEditorId });
      flush();
      const soloPaneId = soloTabs.layoutState().activePaneId;
      expect(soloTabs.getPaneActiveTab(soloPaneId)?.editorId).toBe(pkgEditorId);

      soloTabs.openLocation("notes/studio.md", 0, 1, {
        preferTextEditorPane: true,
      });
      await Promise.resolve();
      flush();
      expect(soloTabs.getPaneActiveTab(soloPaneId)?.editorId).toBe("notist");
    } finally {
      disposeRoot();
    }
  });
});
