import { afterEach, describe, expect, test } from "bun:test";
import { createRoot } from "solid-js";
import { DESKTOP_LOCAL_CAPABILITIES } from "../../../shared/capabilities";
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
import { getWorkspaceAssetBaseUrl } from "../notist/protocol";
import { createWorkspaceState } from "../store/workspace";
import {
  createElectronAssetUrlResolver,
  createElectronTransport,
  createHttpAssetUrlResolver,
  createHttpTransport,
  setTransport,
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
            slides: false,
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
    });
    expect(searchRes.matches.length).toBe(1);
    expect(calls[1]?.url).toContain(
      "https://notes.local/api/search?q=hello&scope=notes&caseSensitive=1",
    );

    const files = await transport.listAllFiles("notes");
    expect(files).toEqual(["notes/a.md"]);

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
});
