import { afterEach, describe, expect, test } from "bun:test";
import {
  buildWorkspaceFileUrl,
  resolveMarkdownAssetUrl,
} from "../editors/media";
import { getOfficeWasmUrl } from "../editors/office/officeModel";
import { getWorkspaceAssetBaseUrl } from "../notist/protocol";
import {
  createElectronAssetUrlResolver,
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
