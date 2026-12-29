import { afterEach, describe, expect, test } from "bun:test";
import { createRoot, flush } from "solid-js";
import {
  createWebCapabilities,
  DESKTOP_LOCAL_CAPABILITIES,
} from "../../../shared/capabilities";
import {
  DEFAULT_WORKSPACE_SETTINGS,
  type CelestiteApi,
  type RecentWorkspace,
  type VaultRailItem,
  type WorkspaceChangeEvent,
  type WorkspaceInitResult,
  type WorkspaceSessionState,
} from "../../../shared/ipc";
import {
  buildWorkspaceFileUrl,
  resolveMarkdownAssetUrl,
} from "../editors/media";
import { getOfficeWasmUrl } from "../editors/office/officeModel";
import { fileUriToRelPath, relPathToFileUri } from "../lsp/client";
import { getWorkspaceAssetBaseUrl } from "../notist/protocol";
import { createWorkspaceState } from "../store/workspace";
import {
  createWorkbenchLayout,
  filterWorkbenchViews,
} from "../workbench/layout";
import type { WorkbenchViewDefinition } from "../workbench/types";
import {
  buildRemoteWsUrl,
  createElectronAssetUrlResolver,
  createElectronTransport,
  createHttpAssetUrlResolver,
  createHttpTransport,
  createHttpWsTransport,
  isRemoteFileConflictError,
  RemoteFileConflictError,
  setTransport,
  switchToLocalTransport,
  switchToRemoteTransport,
  transportCapabilities,
  transportConnectionState,
} from "./index";

afterEach(() => {
  setTransport(null);
});

describe("AssetUrlResolver (Electron vs HTTP)", () => {
  test("Electron resolver emits celestite-file:// URLs", () => {
    const resolver = createElectronAssetUrlResolver();
    expect(resolver.workspaceFileUrl("docs/my note.md")).toBe(
      "celestite-file://workspace/docs/my%20note.md",
    );
    expect(resolver.workspaceFileUrl("img/a.png", "v=3")).toBe(
      "celestite-file://workspace/img/a.png?v=3",
    );
    expect(resolver.notistAssetBaseUrl()).toBe("celestite-file://workspace/");
    expect(resolver.pdfjsAssetBaseUrl("cmaps")).toBe(
      "celestite-file://pdfjs/cmaps/",
    );
    expect(resolver.ooxmlWasmUrl("docx")).toBe(
      "celestite-file://ooxml/docx_parser_bg.wasm",
    );
  });

  test("HTTP resolver emits root-relative and origin-prefixed URLs", () => {
    const sameOrigin = createHttpAssetUrlResolver();
    expect(sameOrigin.workspaceFileUrl("docs/my note.md")).toBe(
      "/api/files/docs/my%20note.md",
    );
    expect(sameOrigin.notistAssetBaseUrl()).toBe("/api/files/");
    expect(sameOrigin.pdfjsAssetBaseUrl("wasm")).toBe("/pdfjs/wasm/");
    expect(sameOrigin.ooxmlWasmUrl("pptx")).toBe("/ooxml/pptx_parser_bg.wasm");
    expect(sameOrigin.isWorkspaceAssetUrl("/api/files/img/a.png")).toBe(true);

    const remote = createHttpAssetUrlResolver("https://vault.example.ts.net/");
    expect(remote.workspaceFileUrl("a/b.png")).toBe(
      "https://vault.example.ts.net/api/files/a/b.png",
    );
    expect(remote.notistAssetBaseUrl()).toBe(
      "https://vault.example.ts.net/api/files/",
    );
  });

  test("renderer media / office / notist helpers follow active HttpTransport", () => {
    const httpTransport = createHttpTransport();
    setTransport(httpTransport);

    expect(buildWorkspaceFileUrl("notes/pic 1.png")).toBe(
      "/api/files/notes/pic%201.png",
    );
    expect(resolveMarkdownAssetUrl("notes/doc.md", "./pic 1.png")).toBe(
      "/api/files/notes/pic%201.png",
    );
    expect(resolveMarkdownAssetUrl("notes/doc.md", "/api/files/a.png")).toBe(
      "/api/files/a.png",
    );
    expect(getOfficeWasmUrl("xlsx")).toBe("/ooxml/xlsx_parser_bg.wasm");
    expect(getWorkspaceAssetBaseUrl()).toBe("/api/files/");
  });
});

describe("HttpTransport fetch & EventSource behavior", () => {
  test("calls /api/* with credentials: include, Bearer header, and rejects write ops in read-only mode", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const mockFetch: typeof fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      const url = String(input);
      calls.push({ url, init });
      if (url.endsWith("/api/capabilities")) {
        return new Response(
          JSON.stringify({
            mode: "web",
            readOnly: true,
            write: false,
            git: false,
            lspFull: false,
            notistRender: true,
            search: true,
            terminal: false,
            orca: false,
            nativeDialogs: false,
            nativeFilePaths: false,
            shellIntegration: false,
            windowCloseGuard: false,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/api/search?")) {
        return new Response(
          JSON.stringify({
            query: "hello",
            matches: [
              {
                path: "notes/a.md",
                line: 1,
                column: 1,
                lineText: "hello",
                matchStart: 0,
                matchEnd: 5,
              },
            ],
            truncated: false,
            engine: "rg",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/api/fs/index")) {
        return new Response(JSON.stringify(["notes/a.md"]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.includes("/api/fs/read?")) {
        return new Response("# Content", {
          status: 200,
          headers: { "Content-Type": "text/plain" },
        });
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;

    const transport = createHttpTransport({
      baseUrl: "https://notes.local",
      bearerToken: "tok-123",
      fetchImpl: mockFetch,
      clientId: "client-42",
    });

    const caps = await transport.getCapabilities();
    expect(caps.readOnly).toBe(true);
    expect(calls[0]?.init?.credentials).toBe("include");
    expect(new Headers(calls[0]?.init?.headers).get("authorization")).toBe(
      "Bearer tok-123",
    );

    const searchRes = await transport.searchVault("hello", {
      scope: "notes",
      caseSensitive: true,
      wholeWord: true,
      regex: true,
      includeHidden: true,
      respectGitignore: false,
      includeGlobs: ["*.md"],
      excludeGlobs: ["archive/**"],
      queryId: "q-1",
    });
    expect(searchRes.matches.length).toBe(1);
    const searchUrl = calls[1]?.url ?? "";
    expect(searchUrl).toContain("https://notes.local/api/search?q=hello");
    expect(searchUrl).toContain("scope=notes");
    expect(searchUrl).toContain("caseSensitive=1");
    expect(searchUrl).toContain("wholeWord=1");
    expect(searchUrl).toContain("regex=1");
    expect(searchUrl).toContain("includeHidden=1");
    expect(searchUrl).toContain("respectGitignore=0");
    expect(searchUrl).toContain("include=*.md");
    expect(searchUrl).toContain("exclude=archive%2F**");
    expect(searchUrl).toContain("queryId=q-1");

    const files = await transport.listAllFiles({
      scope: "notes",
      includeHidden: true,
      respectGitignore: false,
    });
    expect(files).toEqual(["notes/a.md"]);
    expect(calls[2]?.url).toContain(
      "https://notes.local/api/fs/index?scope=notes&includeHidden=1&respectGitignore=0",
    );

    const text = await transport.readFile("notes/a.md");
    expect(text).toBe("# Content");

    await transport.setWatchedDirs(["notes"]);
    expect(calls.at(-1)?.url).toBe("https://notes.local/api/watch/dirs");
    expect(calls.at(-1)?.init?.body).toBe(
      JSON.stringify({ clientId: "client-42", dirs: ["notes"] }),
    );

    // Read-only write rejection
    await expect(transport.writeFile("notes/a.md", "edit")).rejects.toThrow(
      /read-only/i,
    );
    expect(transport.getPathForFile({} as File)).toBe("");

    transport.dispose?.();
  });

  test("dispatches SSE workspace:changed and lsp:status events", () => {
    const listeners = new Map<string, Array<(evt: Event) => void>>();
    let openedUrl = "";
    let closed = false;

    class FakeEventSource {
      constructor(url: string) {
        openedUrl = url;
      }
      addEventListener(type: string, fn: (evt: Event) => void) {
        const list = listeners.get(type) ?? [];
        list.push(fn);
        listeners.set(type, list);
      }
      close() {
        closed = true;
      }
    }

    const transport = createHttpTransport({
      clientId: "c-sse",
      EventSourceImpl: FakeEventSource as unknown as typeof EventSource,
    });

    const receivedWorkspace: unknown[] = [];
    const receivedLsp: unknown[] = [];
    const unsubWs = transport.onWorkspaceChanged((ev) =>
      receivedWorkspace.push(ev),
    );
    const unsubLsp = transport.lsp.onStatusChanged((st) =>
      receivedLsp.push(st),
    );

    expect(openedUrl).toBe("/api/events?clientId=c-sse");

    for (const fn of listeners.get("workspace:changed") ?? []) {
      fn({
        data: JSON.stringify({
          changes: [{ path: "a.not", kind: "changed" }],
          hasUnknownChanges: false,
        }),
      } as MessageEvent);
    }
    for (const fn of listeners.get("lsp:status") ?? []) {
      fn({
        data: JSON.stringify({
          serverId: "notist",
          name: "Notist",
          state: "ready",
          command: "notist",
        }),
      } as MessageEvent);
    }

    expect(receivedWorkspace.length).toBe(1);
    expect(receivedLsp.length).toBe(1);

    unsubWs();
    expect(closed).toBe(false);
    unsubLsp();
    expect(closed).toBe(true);
  });

  test("dispatches onGitChanged over SSE and respects capabilities.git on getGitStatus()", async () => {
    const listeners = new Map<string, Array<(evt: Event) => void>>();
    let closed = false;

    class FakeEventSource {
      constructor(_url: string) {}
      addEventListener(type: string, fn: (evt: Event) => void) {
        const list = listeners.get(type) ?? [];
        list.push(fn);
        listeners.set(type, list);
      }
      close() {
        closed = true;
      }
    }

    let gitFetchCount = 0;
    const transport = createHttpTransport({
      clientId: "c-git-sse",
      initialCapabilities: { git: true },
      EventSourceImpl: FakeEventSource as unknown as typeof EventSource,
      fetchImpl: (async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/api/git/status")) {
          gitFetchCount += 1;
          return new Response(
            JSON.stringify({
              isRepo: true,
              statuses: {
                "scopes/default/AI/index.md": "modified",
                "scopes/default/AI": "modified",
              },
              ignoredDirs: ["__Notist/__pycache__"],
              untrackedDirs: ["scratch"],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response("Not Found", { status: 404 });
      }) as typeof fetch,
    });

    let gitNotifications = 0;
    const unsubGit = transport.onGitChanged(() => {
      gitNotifications += 1;
    });

    for (const fn of listeners.get("git:changed") ?? []) {
      fn({ data: JSON.stringify({ ts: 1 }) } as MessageEvent);
    }
    for (const fn of listeners.get("workspace:git-changed") ?? []) {
      fn({ data: JSON.stringify({ ts: 2 }) } as MessageEvent);
    }
    expect(gitNotifications).toBe(2);

    const status = await transport.getGitStatus();
    expect(gitFetchCount).toBe(1);
    expect(status.isRepo).toBe(true);
    expect(status.statuses["scopes/default/AI/index.md"]).toBe("modified");
    expect(status.ignoredDirs).toEqual(["__Notist/__pycache__"]);
    expect(status.untrackedDirs).toEqual(["scratch"]);

    unsubGit();
    expect(closed).toBe(true);

    // When git capability is false, getGitStatus() returns EMPTY without hitting network
    const disabledTransport = createHttpTransport({
      initialCapabilities: { git: false },
      fetchImpl: (async () => {
        throw new Error("should not fetch /api/git/status when git=false");
      }) as typeof fetch,
    });
    const disabledStatus = await disabledTransport.getGitStatus();
    expect(disabledStatus).toEqual({
      isRepo: false,
      statuses: {},
      ignoredDirs: [],
      untrackedDirs: [],
    });
    disabledTransport.dispose?.();
  });
});

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object") {
    Object.freeze(value);
    for (const key of Reflect.ownKeys(value)) {
      deepFreeze((value as Record<PropertyKey, unknown>)[key]);
    }
  }
  return value;
}

describe("ElectronTransport with contextBridge-frozen window.celestite", () => {
  test("never violates Proxy [[Get]] invariants on frozen contextBridge API and restores initial workspace", async () => {
    const recent: RecentWorkspace[] = [
      {
        path: "/vaults/primary",
        name: "primary",
        displayPath: "~/vaults/primary",
        lastOpenedAt: 1700000002000,
      },
      {
        path: "/vaults/archive",
        name: "archive",
        displayPath: "~/vaults/archive",
        lastOpenedAt: 1700000001000,
      },
    ];
    const railItems: VaultRailItem[] = [
      { kind: "vault", path: "/vaults/primary" },
      { kind: "vault", path: "/vaults/archive" },
    ];
    const sessionState: WorkspaceSessionState = {
      expandedFolders: ["notes"],
      tabs: [{ path: "notes/index.md", editorId: "markdown", preview: false }],
      activeTabPath: "notes/index.md",
      activeScopePath: "",
      scopeViewMode: "pills",
      scopeTreeCollapsed: false,
    };
    const initResult: WorkspaceInitResult = {
      workspace: {
        rootPath: "/vaults/primary",
        name: "primary",
        displayPath: "~/vaults/primary",
        entries: [
          { kind: "folder", path: "notes", name: "notes", folder: "" },
          { kind: "file", path: "README.md", name: "README.md", folder: "" },
        ],
        git: {
          isRepo: true,
          statuses: {},
          ignoredDirs: [],
          untrackedDirs: [],
        },
        settings: { ...DEFAULT_WORKSPACE_SETTINGS },
        sessionState,
        recent,
        railItems,
      },
      recent,
      railItems,
    };

    const workspaceListeners = new Set<
      (event?: WorkspaceChangeEvent) => void
    >();
    const savedStates: Array<{
      rootPath: string;
      state: WorkspaceSessionState;
    }> = [];

    // Simulates Electron's contextBridge.exposeInMainWorld("celestite", api),
    // which freezes the exposed object and its nested sub-objects so every
    // property descriptor is { writable: false, configurable: false }.
    const frozenApi = deepFreeze({
      ping: async (msg: string) => `pong: ${msg}`,
      getCapabilities: async () => ({ ...DESKTOP_LOCAL_CAPABILITIES }),
      getInitialWorkspace: async () => initResult,
      openWorkspace: async () => initResult.workspace,
      saveWorkspaceState: async (
        rootPath: string,
        state: WorkspaceSessionState,
      ) => {
        savedStates.push({ rootPath, state });
      },
      saveWorkspaceStateSync: (
        rootPath: string,
        state: WorkspaceSessionState,
      ) => {
        savedStates.push({ rootPath, state });
      },
      onWorkspaceChanged: (
        listener: (event?: WorkspaceChangeEvent) => void,
      ) => {
        workspaceListeners.add(listener);
        return () => {
          workspaceListeners.delete(listener);
        };
      },
      onGitChanged: () => () => {},
      onCloseRequested: () => () => {},
      listDir: async () => [],
      listAllFiles: async () => ["README.md", "notes/index.md"],
      searchVault: async (query: string) => ({
        query,
        matches: [],
        fileCount: 0,
        truncated: false,
        engine: "rg" as const,
      }),
      lsp: {
        listStatus: async () => [],
        onStatusChanged: () => () => {},
        onNotification: () => () => {},
        onLog: () => () => {},
      },
      terminal: {
        list: async () => [],
      },
      orca: {
        getStatus: async () => ({ available: false }),
      },
    } as unknown as CelestiteApi);

    const transport = createElectronTransport(frozenApi);

    // Verify overridden and forwarded frozen properties do not throw TypeError
    expect(transport.capabilities.mode).toBe("desktop-local");
    expect(transport.assets.workspaceFileUrl("notes/index.md")).toBe(
      "celestite-file://workspace/notes/index.md",
    );
    expect(await transport.getCapabilities()).toEqual(
      DESKTOP_LOCAL_CAPABILITIES,
    );
    expect(await transport.listAllFiles()).toEqual([
      "README.md",
      "notes/index.md",
    ]);
    expect((await transport.searchVault("hello")).engine).toBe("rg");
    expect(await transport.ping("hi")).toBe("pong: hi");
    expect(transport.getInitialWorkspace).toBe(transport.getInitialWorkspace);
    expect("getInitialWorkspace" in transport).toBe(true);
    expect("capabilities" in transport).toBe(true);
    expect(Object.keys(transport)).toContain("getInitialWorkspace");
    expect(Object.keys(transport)).toContain("capabilities");

    // Destructuring and nested frozen namespaces work cleanly
    const { getInitialWorkspace, onWorkspaceChanged } = transport;
    expect((await getInitialWorkspace()).recent.length).toBe(2);
    expect(await transport.lsp.listStatus()).toEqual([]);
    expect(await transport.terminal.list()).toEqual([]);

    const receivedEvents: Array<WorkspaceChangeEvent | undefined> = [];
    const unsub = onWorkspaceChanged((evt) => receivedEvents.push(evt));
    for (const fn of workspaceListeners) {
      fn({
        changes: [{ path: "README.md", kind: "changed" }],
        hasUnknownChanges: false,
      });
    }
    expect(receivedEvents.length).toBe(1);
    unsub();
    expect(workspaceListeners.size).toBe(0);

    await transport.saveWorkspaceState("/vaults/primary", sessionState);
    transport.saveWorkspaceStateSync("/vaults/primary", sessionState);
    expect(savedStates.length).toBe(2);

    // End-to-end renderer store bootstrap restores vaults, rail items, and session state
    setTransport(transport);
    let disposeRoot: (() => void) | undefined;
    let switchedSession: WorkspaceSessionState | null = null;
    await createRoot(async (dispose) => {
      disposeRoot = dispose;
      const store = createWorkspaceState({ draftStorage: null });
      store.onWorkspaceSwitched((payload) => {
        switchedSession = payload.sessionState;
      });
      await store.initialize();
      expect(store.initialized()).toBe(true);
      expect(store.rootPath()).toBe("/vaults/primary");
      expect(store.recentWorkspaces().map((v) => v.path)).toEqual([
        "/vaults/primary",
        "/vaults/archive",
      ]);
      expect(store.vaultRailItems()).toEqual(railItems);
      expect(switchedSession).toEqual(sessionState);
    });
    disposeRoot?.();
  });

  test("HttpTransport maps /api/orca/* calls, uploads attachments, and dispatches Orca SSE events", async () => {
    const calls: Array<{ url: string; method: string }> = [];
    const sseListeners = new Map<string, Array<(evt: Event) => void>>();

    class MockEventSource {
      url: string;
      constructor(url: string) {
        this.url = url;
      }
      addEventListener(type: string, cb: (evt: Event) => void) {
        const list = sseListeners.get(type) ?? [];
        list.push(cb);
        sseListeners.set(type, list);
      }
      close() {}
    }

    const mockFetch: typeof fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      calls.push({ url, method });

      if (url.endsWith("/api/capabilities")) {
        return new Response(
          JSON.stringify({
            mode: "web",
            readOnly: true,
            write: false,
            git: false,
            lspFull: false,
            notistRender: true,
            search: true,
            terminal: false,
            orca: true,
            nativeDialogs: false,
            nativeFilePaths: false,
            shellIntegration: false,
            windowCloseGuard: false,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/api/orca/status")) {
        return new Response(
          JSON.stringify({
            available: true,
            running: true,
            cliCommand: "orca-ide",
            bots: [{ name: "Life" }],
            defaultBot: "Life",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/api/orca/attachments") && method === "POST") {
        return new Response(
          JSON.stringify({
            id: "att-1",
            path: "/tmp/orca-attachments/att-1.png",
            filename: "att-1.png",
            mime: "image/png",
            size: 4,
            previewUrl: "/api/orca/attachments/att-1.png",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/api/orca/cards/card_1234")) {
        return new Response(
          JSON.stringify({
            cardId: "card_1234",
            source: "# Hi",
            relPath: ".celestite-chat-card.md",
            vaultRoot: "/vault",
            createdAt: 1,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;

    const http = createHttpTransport({
      baseUrl: "http://127.0.0.1:4711",
      fetchImpl: mockFetch,
      EventSourceImpl: MockEventSource as unknown as typeof EventSource,
    });

    const caps = await http.getCapabilities();
    expect(caps.orca).toBe(true);
    expect(http.assets.orcaAttachmentUrl("a b.png")).toBe(
      "http://127.0.0.1:4711/api/orca/attachments/a%20b.png",
    );

    const status = await http.orca.getStatus();
    expect(status.running).toBe(true);

    const att = await http.orca.saveAttachment({
      mime: "image/png",
      name: "pic.png",
      bytes: new Uint8Array([1, 2, 3, 4]),
    });
    expect(att.previewUrl).toBe("/api/orca/attachments/att-1.png");

    const card = await http.orca.getCard("card_1234");
    expect(card?.cardId).toBe("card_1234");

    const turnEvents: unknown[] = [];
    const cardEvents: unknown[] = [];
    const unsub1 = http.orca.onTurnUpdate((e) => turnEvents.push(e));
    const unsub2 = http.orca.onCardCreated((c) => cardEvents.push(c));

    for (const cb of sseListeners.get("orca:turn-update") ?? []) {
      cb({
        data: JSON.stringify({ sessionId: "s1", phase: "done" }),
      } as MessageEvent<string>);
    }
    for (const cb of sseListeners.get("orca:card-created") ?? []) {
      cb({
        data: JSON.stringify({
          cardId: "card_9999",
          source: "hi",
          relPath: ".celestite-chat-card.md",
          vaultRoot: "/vault",
          createdAt: 2,
        }),
      } as MessageEvent<string>);
    }

    expect(turnEvents.length).toBe(1);
    expect(cardEvents.length).toBe(1);

    unsub1();
    unsub2();
    http.dispose?.();
    expect(calls.some((c) => c.url.includes("/api/orca/status"))).toBe(true);
  });
});

class MockWebSocket {
  static instances: MockWebSocket[] = [];
  readonly url: string;
  readyState = 0;
  sentFrames: unknown[] = [];
  private readonly listeners = new Map<string, Array<(evt: unknown) => void>>();

  constructor(url: string) {
    this.url = url;
    MockWebSocket.instances.push(this);
  }

  addEventListener(type: string, fn: (evt: unknown) => void) {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }

  send(raw: string) {
    this.sentFrames.push(JSON.parse(raw));
  }

  close() {
    this.readyState = 3;
  }

  emitOpen() {
    this.readyState = 1;
    for (const fn of this.listeners.get("open") ?? []) fn({});
  }

  emitMessage(frame: unknown) {
    const evt = { data: JSON.stringify(frame) };
    for (const fn of this.listeners.get("message") ?? []) fn(evt);
  }

  emitClose() {
    this.readyState = 3;
    for (const fn of this.listeners.get("close") ?? []) fn({});
  }
}

describe("Phase 2B HttpWsTransport WS RPC, reconnect, virtual URIs, and optimistic 409 conflicts", () => {
  test("derives ws/wss URLs properly for same-origin and cross-origin servers", () => {
    expect(buildRemoteWsUrl("http://100.94.77.25:4711/", "c1")).toBe(
      "ws://100.94.77.25:4711/api/ws?clientId=c1",
    );
    expect(buildRemoteWsUrl("https://notes.example.ts.net", "c2")).toBe(
      "wss://notes.example.ts.net/api/ws?clientId=c2",
    );
    expect(buildRemoteWsUrl("", "c3", "https://web.example.com")).toBe(
      "wss://web.example.com/api/ws?clientId=c3",
    );
  });

  test("electron desktop-remote AssetUrlResolver uses remote origin for files/orca and local celestite-file for pdfjs/ooxml", () => {
    const resolver = createHttpAssetUrlResolver("http://100.94.77.25:4711/", {
      localBundledAssets: true,
    });
    expect(resolver.workspaceFileUrl("notes/a b.md")).toBe(
      "http://100.94.77.25:4711/api/files/notes/a%20b.md",
    );
    expect(resolver.notistAssetBaseUrl()).toBe(
      "http://100.94.77.25:4711/api/files/",
    );
    expect(resolver.orcaAttachmentUrl("shot 1.png")).toBe(
      "http://100.94.77.25:4711/api/orca/attachments/shot%201.png",
    );
    expect(resolver.pdfjsAssetBaseUrl("cmaps")).toBe(
      "celestite-file://pdfjs/cmaps/",
    );
    expect(resolver.ooxmlWasmUrl("docx")).toBe(
      "celestite-file://ooxml/docx_parser_bg.wasm",
    );
  });

  test("maps vault:/// virtual URIs in remote/web mode while keeping local file:// URIs unchanged", () => {
    // Default desktop-local mode
    expect(relPathToFileUri("/home/user/vault", "notes/hello world.md")).toBe(
      "file:///home/user/vault/notes/hello%20world.md",
    );
    expect(
      fileUriToRelPath(
        "/home/user/vault",
        "file:///home/user/vault/notes/hello%20world.md",
      ),
    ).toBe("notes/hello world.md");

    // Web / Remote mode
    const remoteTransport = createHttpWsTransport({
      baseUrl: "http://100.94.77.25:4711",
      mode: "desktop-remote",
      WebSocketImpl: MockWebSocket as unknown as typeof WebSocket,
    });
    setTransport(remoteTransport);

    expect(relPathToFileUri("/vault", "notes/hello world.md")).toBe(
      "vault:///notes/hello%20world.md",
    );
    expect(relPathToFileUri("/vault", "")).toBe("vault:///");
    expect(fileUriToRelPath("/vault", "vault:///notes/hello%20world.md")).toBe(
      "notes/hello world.md",
    );
    expect(fileUriToRelPath("/vault", "vault:///../escape.md")).toBeNull();

    remoteTransport.dispose?.();
  });

  test("handles WS RPC, ping->pong, reconnect recovery of watchedDirs, and reactive capabilities", async () => {
    MockWebSocket.instances = [];
    const transport = createHttpWsTransport({
      baseUrl: "http://127.0.0.1:4799",
      clientId: "ws-test-1",
      WebSocketImpl: MockWebSocket as unknown as typeof WebSocket,
      reconnectBaseDelayMs: 20,
      fetchImpl: (async () =>
        new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })) as typeof fetch,
    });
    setTransport(transport);

    let reconnectedCount = 0;
    transport.onReconnected?.(() => {
      reconnectedCount += 1;
    });

    const receivedLogs: unknown[] = [];
    const unsubLog = transport.lsp.onLog((entry) => receivedLogs.push(entry));
    let gitChangedCount = 0;
    const unsubGit = transport.onGitChanged(() => {
      gitChangedCount += 1;
    });

    expect(MockWebSocket.instances.length).toBe(1);
    const ws1 = MockWebSocket.instances[0]!;
    ws1.emitOpen();
    expect(transportConnectionState()).toBe("connected");

    // Server hello updates reactive capabilities signal (orca + write + terminal unlocked)
    ws1.emitMessage({
      type: "event",
      event: "ws:hello",
      payload: {
        clientId: "ws-test-1",
        virtualRoot: "/vault",
        virtualUriPrefix: "vault:///",
        capabilities: createWebCapabilities({
          readOnly: false,
          git: true,
          lspFull: true,
          orca: true,
          terminal: true,
        }),
      },
    });
    flush();
    expect(transportCapabilities().orca).toBe(true);
    expect(transportCapabilities().write).toBe(true);
    expect(transportCapabilities().terminal).toBe(true);
    expect(transportCapabilities().git).toBe(true);

    // Ping -> Pong
    ws1.emitMessage({ type: "ping", ts: 123 });
    expect(ws1.sentFrames.at(-1)).toMatchObject({ type: "pong" });

    // Git changed event forwarded over WS
    ws1.emitMessage({
      type: "event",
      event: "workspace:git-changed",
      payload: { ts: Date.now() },
    });
    expect(gitChangedCount).toBe(1);
    unsubGit();

    // LSP log event forwarded
    ws1.emitMessage({
      type: "event",
      event: "lsp:log",
      payload: {
        id: 1,
        serverId: "notist",
        level: "info",
        message: "ready",
        timestamp: Date.now(),
      },
    });
    expect(receivedLogs.length).toBe(1);

    // Watch dirs over WS RPC
    const watchPromise = transport.setWatchedDirs(["notes", "docs"]);
    await Promise.resolve();
    const watchReq = ws1.sentFrames.at(-1) as {
      id: string;
      method: string;
      params: { dirs: string[] };
    };
    expect(watchReq.method).toBe("watch.setDirs");
    expect(watchReq.params.dirs).toEqual(["notes", "docs"]);
    ws1.emitMessage({
      type: "res",
      id: watchReq.id,
      ok: true,
      result: { count: 2 },
    });
    await watchPromise;

    // Simulate disconnect + reconnect -> watchedDirs automatically replayed & onReconnected fires
    ws1.emitClose();
    expect(transportConnectionState()).toBe("reconnecting");

    await new Promise((r) => setTimeout(r, 40));
    expect(MockWebSocket.instances.length).toBe(2);
    const ws2 = MockWebSocket.instances[1]!;
    ws2.emitOpen();
    ws2.emitMessage({
      type: "event",
      event: "ws:hello",
      payload: {
        clientId: "ws-test-1",
        virtualRoot: "/vault",
        virtualUriPrefix: "vault:///",
        capabilities: createWebCapabilities({ readOnly: false, orca: true }),
      },
    });
    await Promise.resolve();
    expect(reconnectedCount).toBe(1);
    const replayedWatch = ws2.sentFrames.find(
      (f) => (f as { method?: string }).method === "watch.setDirs",
    ) as { params?: { dirs?: string[] } } | undefined;
    expect(replayedWatch?.params?.dirs).toEqual(["notes", "docs"]);

    unsubLog();
    transport.dispose?.();
  });

  test("enforces optimistic-lock 409 Conflict flow into workspace conflict banner without silent overwrite", async () => {
    let writeCount = 0;
    const writePayloads: Array<Record<string, unknown>> = [];

    const mockFetch: typeof fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      const url = String(input);
      if (url.endsWith("/api/capabilities")) {
        return new Response(
          JSON.stringify(
            createWebCapabilities({
              readOnly: false,
              lspFull: true,
              git: false,
              orca: false,
            }),
          ),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/api/workspace")) {
        return new Response(
          JSON.stringify({
            workspace: {
              rootPath: "/vault",
              name: "RemoteVault",
              displayPath: "RemoteVault",
              entries: [
                { kind: "file", path: "note.md", name: "note.md", folder: "" },
              ],
              git: {
                isRepo: false,
                statuses: {},
                ignoredDirs: [],
                untrackedDirs: [],
              },
              settings: { ...DEFAULT_WORKSPACE_SETTINGS },
              sessionState: {
                expandedFolders: [],
                tabs: [],
                activeTabPath: null,
              },
              recent: [],
              railItems: [],
            },
            recent: [],
            railItems: [],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/api/fs/read?")) {
        return new Response("# v1", {
          status: 200,
          headers: {
            "Content-Type": "text/plain",
            "X-Celestite-Mtime-Ms": "1000",
            "X-Celestite-Sha256": "sha-v1",
          },
        });
      }
      if (url.endsWith("/api/fs/write")) {
        writeCount += 1;
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<
          string,
          unknown
        >;
        writePayloads.push(body);
        if (writeCount === 1) {
          return new Response(
            JSON.stringify({
              code: "conflict",
              error: "File changed on disk",
              currentMtimeMs: 2000,
              currentSha256: "sha-v2",
              currentContent: "# remote v2",
            }),
            { status: 409, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({ mtimeMs: 3000, sha256: "sha-v3", size: 12 }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;

    MockWebSocket.instances = [];
    const transport = createHttpWsTransport({
      baseUrl: "http://127.0.0.1:4798",
      fetchImpl: mockFetch,
      WebSocketImpl: MockWebSocket as unknown as typeof WebSocket,
    });
    setTransport(transport);

    let disposeRoot!: () => void;
    const ws = createRoot((dispose) => {
      disposeRoot = dispose;
      return createWorkspaceState({ draftStorage: null });
    });

    try {
      await ws.initialize();
      const doc = ws.documents[0]!;
      await ws.ensureDocumentLoaded(doc.id);
      ws.updateContent(doc.id, "# local edit");

      // First save sends expected v1 lock -> server returns 409 -> triggers conflict banner!
      const ok1 = await ws.saveDocument(doc.id);
      expect(ok1).toBe(false);
      expect(writePayloads[0]).toMatchObject({
        path: "note.md",
        content: "# local edit",
        expectedMtimeMs: 1000,
        expectedSha256: "sha-v1",
      });
      expect(ws.getDocument(doc.id)?.externalConflictContent).toBe(
        "# remote v2",
      );

      // User clicks "Keep my edits" -> baseline advances to v2 -> retry save succeeds!
      ws.keepLocalDocumentEdits(doc.id);
      expect(ws.getDocument(doc.id)?.externalConflictContent).toBeNull();
      const ok2 = await ws.saveDocument(doc.id);
      expect(ok2).toBe(true);
      expect(writePayloads[1]).toMatchObject({
        path: "note.md",
        content: "# local edit",
        expectedMtimeMs: 2000,
        expectedSha256: "sha-v2",
      });
    } finally {
      disposeRoot();
      transport.dispose?.();
    }

    // Verify helper predicate
    const err = new RemoteFileConflictError({
      code: "conflict",
      error: "changed",
      currentMtimeMs: 1,
      currentSha256: "x",
      currentContent: "y",
    });
    expect(isRemoteFileConflictError(err)).toBe(true);
  });

  test("WorkbenchLayout dynamically adds/removes Life (orca) dock view when capabilities update", () => {
    const stubViews: WorkbenchViewDefinition[] = [
      {
        id: "files",
        title: "Files",
        defaultSide: "left",
        icon: () => null,
        render: () => null,
      },
      {
        id: "outline",
        title: "Outline",
        defaultSide: "right",
        icon: () => null,
        render: () => null,
      },
      {
        id: "orca",
        title: "Life",
        defaultSide: "right",
        icon: () => null,
        render: () => null,
      },
    ];

    let disposeRoot!: () => void;
    const layout = createRoot((dispose) => {
      disposeRoot = dispose;
      // Initially web default has orca: false
      const initialCaps = createWebCapabilities({ orca: false });
      return createWorkbenchLayout(
        filterWorkbenchViews(stubViews, initialCaps),
      );
    });

    try {
      expect(layout.docks.right.viewIds).toEqual(["outline"]);
      expect(layout.getView("orca")).toBeUndefined();

      // Async /api/capabilities resolves with orca: true -> Life appears in right dock
      layout.syncAvailableViews(
        filterWorkbenchViews(stubViews, createWebCapabilities({ orca: true })),
      );
      expect(layout.docks.right.viewIds).toEqual(["outline", "orca"]);
      expect(layout.getView("orca")?.title).toBe("Life");

      // Switching to a remote server without Orca removes it cleanly
      layout.openView("orca");
      expect(layout.docks.right.activeViewId).toBe("orca");
      layout.syncAvailableViews(
        filterWorkbenchViews(stubViews, createWebCapabilities({ orca: false })),
      );
      expect(layout.docks.right.viewIds).toEqual(["outline"]);
      expect(layout.docks.right.activeViewId).toBe("outline");
    } finally {
      disposeRoot();
    }
  });

  test("runtime switch to desktop-remote preserves local recentWorkspaces & railItems", async () => {
    MockWebSocket.instances = [];
    const localRecent: RecentWorkspace[] = [
      {
        path: "/local/v1",
        name: "Local V1",
        displayPath: "~/v1",
        lastOpenedAt: 100,
      },
    ];
    const localRail: VaultRailItem[] = [{ kind: "vault", path: "/local/v1" }];

    const localApi = {
      getInitialWorkspace: async () => ({
        workspace: {
          rootPath: "/local/v1",
          name: "Local V1",
          displayPath: "~/v1",
          entries: [],
          git: {
            isRepo: false,
            statuses: {},
            ignoredDirs: [],
            untrackedDirs: [],
          },
          settings: { ...DEFAULT_WORKSPACE_SETTINGS },
          sessionState: { expandedFolders: [], tabs: [], activeTabPath: null },
          recent: localRecent,
          railItems: localRail,
        },
        recent: localRecent,
        railItems: localRail,
      }),
      listDir: async () => [],
      onWorkspaceChanged: () => () => {},
      onGitChanged: () => () => {},
      onCloseRequested: () => () => {},
      lsp: {
        listStatus: async () => [],
        onStatusChanged: () => () => {},
        onNotification: () => () => {},
        onLog: () => () => {},
      },
    } as unknown as CelestiteApi;

    setTransport(createElectronTransport(localApi));

    let disposeRoot!: () => void;
    const ws = createRoot((dispose) => {
      disposeRoot = dispose;
      return createWorkspaceState({ draftStorage: null });
    });

    try {
      await ws.initialize();
      expect(ws.recentWorkspaces().length).toBe(1);

      const remoteTransport = switchToRemoteTransport(
        {
          baseUrl: "http://100.94.77.25:4711",
          WebSocketImpl: MockWebSocket as unknown as typeof WebSocket,
          fetchImpl: (async (input: RequestInfo | URL) => {
            const url = String(input);
            if (url.endsWith("/api/capabilities")) {
              return new Response(
                JSON.stringify(createWebCapabilities({ readOnly: false })),
                {
                  status: 200,
                  headers: { "Content-Type": "application/json" },
                },
              );
            }
            return new Response(
              JSON.stringify({
                workspace: {
                  rootPath: "/vault",
                  name: "RemoteServerVault",
                  displayPath: "RemoteServerVault",
                  entries: [],
                  git: {
                    isRepo: false,
                    statuses: {},
                    ignoredDirs: [],
                    untrackedDirs: [],
                  },
                  settings: { ...DEFAULT_WORKSPACE_SETTINGS },
                  sessionState: {
                    expandedFolders: [],
                    tabs: [],
                    activeTabPath: null,
                  },
                  recent: [],
                  railItems: [],
                },
                recent: [],
                railItems: [],
              }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            );
          }) as typeof fetch,
        },
        {
          vaultId: "remote:abc",
          name: "RemoteServerVault",
          serverUrl: "http://100.94.77.25:4711",
          hostLabel: "100.94.77.25:4711",
          authMode: "token",
        },
      );

      await ws.loadActiveTransportWorkspace({
        displayNameOverride: "RemoteServerVault",
        displayPathOverride: "Remote · 100.94.77.25:4711",
      });

      expect(ws.rootPath()).toBe("/vault");
      expect(ws.workspaceName()).toBe("RemoteServerVault");
      // Local vaults MUST remain preserved in VaultRail while connected to remote!
      expect(ws.recentWorkspaces()).toEqual(localRecent);
      expect(ws.vaultRailItems()).toEqual(localRail);

      remoteTransport.dispose?.();
      switchToLocalTransport();
    } finally {
      disposeRoot();
    }
  });
});
