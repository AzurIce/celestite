import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { resolveMarkdownAssetUrl } from "../editors/media";
import { sanitizeNotistHtml } from "../notist/documentHost";
import {
  createHttpTransport,
  HttpStatusError,
  isAuthStatusError,
} from "../transport/httpTransport";
import { renderMarkdownFallbackDocument } from "./markdownFallback";
import {
  buildReaderUrl,
  buildShellModeUrl,
  classifyMobileDocumentKind,
  extractMarkdownHeadings,
  fuzzyFilterFilePaths,
  isMobileEditableDocumentKind,
  parseReaderLocation,
  readMobileFileViews,
  readReaderPreferences,
  readRecentReads,
  recordRecentRead,
  removeMobileFileViewsByPrefix,
  renameMobileFileViewsByPrefix,
  resolveMobileLinkTarget,
  resolveShellMode,
  setMobileFileView,
  writeReaderPreferences,
} from "./mode";
import {
  classifyNotistFallbackReason,
  formatFallbackReasonText,
  isDynamicChunkLoadError,
  isEmptyOrFrontmatterOnlyDocument,
  isOfflineOrNetworkError,
  shouldOverwriteOfflineCacheEntry,
  shouldPreferOfflineNotistSnapshot,
} from "./notistFallback";

const origLocalStorage = (globalThis as { localStorage?: Storage })
  .localStorage;

function installMemoryStorage(): void {
  const map = new Map<string, string>();
  (globalThis as { localStorage?: Storage }).localStorage = {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (key: string) => map.get(key) ?? null,
    key: (index: number) => Array.from(map.keys())[index] ?? null,
    removeItem: (key: string) => {
      map.delete(key);
    },
    setItem: (key: string, value: string) => {
      map.set(key, String(value));
    },
  };
}

afterEach(() => {
  if (origLocalStorage === undefined) {
    delete (globalThis as { localStorage?: Storage }).localStorage;
  } else {
    (globalThis as { localStorage?: Storage }).localStorage = origLocalStorage;
  }
});

describe("Mobile reader shell routing & URL state", () => {
  test("resolveShellMode routes narrow web to reader, desktop to workbench unless ?mode=reader", () => {
    expect(
      resolveShellMode({
        transportMode: "desktop-local",
        search: "",
        matchesMobileWidth: true,
      }),
    ).toBe("workbench");

    expect(
      resolveShellMode({
        transportMode: "desktop-local",
        search: "?mode=reader",
        matchesMobileWidth: false,
      }),
    ).toBe("reader");

    expect(
      resolveShellMode({
        transportMode: "web",
        search: "",
        matchesMobileWidth: true,
      }),
    ).toBe("reader");

    expect(
      resolveShellMode({
        transportMode: "web",
        search: "",
        matchesMobileWidth: false,
      }),
    ).toBe("workbench");

    expect(
      resolveShellMode({
        transportMode: "web",
        search: "?mode=workbench",
        matchesMobileWidth: true,
      }),
    ).toBe("workbench");
  });

  test("buildReaderUrl, parseReaderLocation, and buildShellModeUrl preserve mode, path, and anchor", () => {
    const url = buildReaderUrl(
      "https://vault.example/?mode=reader",
      "scopes/default/README.md",
      "实验结果",
    );
    expect(url).toContain("mode=reader");
    expect(url).toContain("path=scopes%2Fdefault%2FREADME.md");
    expect(url).toContain("#%E5%AE%9E%E9%AA%8C%E7%BB%93%E6%9E%9C");

    const parsed = new URL(url, "https://vault.example");
    expect(parseReaderLocation(parsed.search, parsed.hash)).toEqual({
      path: "scopes/default/README.md",
      anchor: "实验结果",
    });

    const switched = buildShellModeUrl(
      `https://vault.example${url}`,
      "workbench",
    );
    expect(switched).toContain("mode=workbench");
    expect(switched).toContain("path=scopes%2Fdefault%2FREADME.md");
  });
});

describe("Mobile reader document classification, search, outline, and link resolution", () => {
  test("classifies Notist, PDF, Office, media, EML, CSV, and code formats accurately", () => {
    expect(classifyMobileDocumentKind("notes/hello.md")).toBe("notist");
    expect(classifyMobileDocumentKind("notes/hello.markdown")).toBe("notist");
    expect(classifyMobileDocumentKind("notes/hello.nmd")).toBe("notist");
    expect(classifyMobileDocumentKind("notes/hello.notmd")).toBe("notist");
    expect(classifyMobileDocumentKind("lib/comp.not")).toBe("code");
    expect(classifyMobileDocumentKind("scopes/graphe/tool_board.not")).toBe(
      "code",
    );
    expect(isMobileEditableDocumentKind("code")).toBe(true);
    expect(classifyMobileDocumentKind("papers/icml.pdf")).toBe("pdf");
    expect(classifyMobileDocumentKind("slides/deck.pptx")).toBe("office");
    expect(classifyMobileDocumentKind("sheet/data.xlsx")).toBe("office");
    expect(classifyMobileDocumentKind("assets/fig.png")).toBe("image");
    expect(classifyMobileDocumentKind("clips/demo.mp4")).toBe("video");
    expect(classifyMobileDocumentKind("audio/mix.wav")).toBe("audio");
    expect(classifyMobileDocumentKind("audio/master.flac")).toBe("audio");
    expect(classifyMobileDocumentKind("audio/voice.opus")).toBe("audio");
    expect(classifyMobileDocumentKind("mail/inbox.eml")).toBe("eml");
    expect(classifyMobileDocumentKind("data/metrics.csv")).toBe("csv");
    expect(classifyMobileDocumentKind("src/main.rs")).toBe("code");
    expect(classifyMobileDocumentKind("flake.nix")).toBe("code");
    expect(classifyMobileDocumentKind("Cargo.toml")).toBe("code");
  });

  test("fuzzyFilterFilePaths ranks basename prefix ahead of nested path and subsequence matches", () => {
    const files = [
      "archive/misc/notes.md",
      "scopes/default/projects/rl/README.md",
      "README.md",
      "docs/readme-guide.md",
      "src/r_e_a_d_m_e.txt",
    ];
    const results = fuzzyFilterFilePaths(files, "readme");
    expect(results[0]?.path).toBe("README.md");
    expect(results[1]?.path).toBe("scopes/default/projects/rl/README.md");
    expect(results[2]?.path).toBe("docs/readme-guide.md");
    expect(results.some((r) => r.path === "src/r_e_a_d_m_e.txt")).toBe(true);
    expect(results.some((r) => r.path === "archive/misc/notes.md")).toBe(false);
  });

  test("extractMarkdownHeadings ignores fenced code blocks and deduplicates slugs", () => {
    const src = [
      "# Title",
      "```md",
      "# Not a heading",
      "```",
      "## Section A",
      "### Sub *item*",
      "## Section A",
    ].join("\n");
    const headings = extractMarkdownHeadings(src);
    expect(headings.map((h) => [h.level, h.id, h.text])).toEqual([
      [1, "title", "Title"],
      [2, "section-a", "Section A"],
      [3, "sub-item", "Sub item"],
      [2, "section-a-1", "Section A"],
    ]);
  });

  test("resolveMobileLinkTarget resolves wikilinks, relative links, hashes, and external URLs safely", () => {
    const index = [
      "scopes/default/projects/rl/README.md",
      "scopes/default/projects/rl/Log.md",
      "scopes/default/notes/Guide.md",
      "notes/Log.md",
    ];
    const cur = "scopes/default/projects/rl/README.md";

    expect(resolveMobileLinkTarget("[[Log|实验日志]]", cur, index)).toEqual({
      kind: "file",
      relPath: "scopes/default/projects/rl/Log.md",
    });
    expect(resolveMobileLinkTarget("[[Guide#Setup]]", cur, index)).toEqual({
      kind: "file",
      relPath: "scopes/default/notes/Guide.md",
      anchor: "Setup",
    });
    expect(resolveMobileLinkTarget("./Log.md", cur, index)).toEqual({
      kind: "file",
      relPath: "scopes/default/projects/rl/Log.md",
    });
    expect(resolveMobileLinkTarget("#summary", cur, index)).toEqual({
      kind: "hash",
      id: "summary",
    });
    expect(
      resolveMobileLinkTarget("https://example.com/a", cur, index),
    ).toEqual({
      kind: "external",
      href: "https://example.com/a",
    });
    expect(resolveMobileLinkTarget("javascript:alert(1)", cur, index)).toEqual({
      kind: "ignore",
    });
  });

  test("renderMarkdownFallbackDocument strips frontmatter, renders GFM tables + KaTeX + headings", () => {
    const md = [
      "---",
      "title: Demo",
      "---",
      "# Intro",
      "",
      "Inline math $E = mc^2$ and [[OtherNote]].",
      "",
      "| A | B |",
      "| --- | --- |",
      "| 1 | 2 |",
    ].join("\n");
    const res = renderMarkdownFallbackDocument(md, "notes/demo.md");
    expect(res.headings).toEqual([{ level: 1, id: "intro", text: "Intro" }]);
    expect(res.html).toContain(
      '<h1 id="intro" data-notist-line="3" data-notist-line-end="3">Intro</h1>',
    );
    expect(res.html).toContain("katex");
    expect(res.html).toContain('<table data-notist-line="7"');
    expect(res.html).toContain('data-notist-href="OtherNote"');
    expect(res.html).not.toContain("title: Demo");
  });

  test("renderMarkdownFallbackDocument renders video syntax as <video controls preload=metadata playsinline> and preserves images", () => {
    const md = [
      '![Opening](./video/act01.MP4?v=1 "Act 01")',
      "",
      "![External](https://example.com/clips/demo.webm#t=5)",
      "",
      "![Spaced](<media/my clip.mov>)",
      "",
      "![Cover](./cover.png)",
    ].join("\n");
    const res = renderMarkdownFallbackDocument(md, "notes/demo.md");
    const mp4Url = resolveMarkdownAssetUrl(
      "notes/demo.md",
      "./video/act01.MP4?v=1",
    );
    const movUrl = resolveMarkdownAssetUrl(
      "notes/demo.md",
      "<media/my clip.mov>",
    );
    const pngUrl = resolveMarkdownAssetUrl("notes/demo.md", "./cover.png");
    expect(res.html).toContain(
      `<video controls preload="metadata" playsinline src="${mp4Url}" aria-label="Opening" title="Act 01"></video>`,
    );
    expect(res.html).toContain(
      '<video controls preload="metadata" playsinline src="https://example.com/clips/demo.webm#t=5" aria-label="External"></video>',
    );
    expect(res.html).toContain(
      `<video controls preload="metadata" playsinline src="${movUrl}" aria-label="Spaced"></video>`,
    );
    expect(res.html).toContain(
      `<img src="${pngUrl}" alt="Cover" loading="lazy" />`,
    );
  });

  test("renderMarkdownFallbackDocument renders audio syntax as <audio controls preload=metadata>", () => {
    const md = [
      '![Take 1](./audio/take01.WAV?v=2 "Studio take")',
      "",
      "![Stream](https://example.com/tracks/demo.opus#t=10)",
      "",
      "![Spaced](<audio/my stem.flac>)",
    ].join("\n");
    const res = renderMarkdownFallbackDocument(md, "notes/demo.md");
    const wavUrl = resolveMarkdownAssetUrl(
      "notes/demo.md",
      "./audio/take01.WAV?v=2",
    );
    const flacUrl = resolveMarkdownAssetUrl(
      "notes/demo.md",
      "<audio/my stem.flac>",
    );
    expect(res.html).toContain(
      `<audio controls preload="metadata" src="${wavUrl}" aria-label="Take 1" title="Studio take"></audio>`,
    );
    expect(res.html).toContain(
      '<audio controls preload="metadata" src="https://example.com/tracks/demo.opus#t=10" aria-label="Stream"></audio>',
    );
    expect(res.html).toContain(
      `<audio controls preload="metadata" src="${flacUrl}" aria-label="Spaced"></audio>`,
    );
  });

  test("persists reader preferences and bounded recent reads in localStorage", () => {
    installMemoryStorage();
    writeReaderPreferences({ theme: "dark", fontSize: "lg" });
    expect(readReaderPreferences()).toEqual({ theme: "dark", fontSize: "lg" });

    for (let i = 0; i < 25; i += 1) {
      recordRecentRead("vault-a", `notes/doc-${i}.md`, 1000 + i);
    }
    const list = readRecentReads("vault-a");
    expect(list).toHaveLength(20);
    expect(list[0]?.path).toBe("notes/doc-24.md");

    // Re-opening an older item moves it to front without duplicates
    recordRecentRead("vault-a", "notes/doc-10.md", 2000);
    const updated = readRecentReads("vault-a");
    expect(updated).toHaveLength(20);
    expect(updated[0]?.path).toBe("notes/doc-10.md");
  });

  test("persists mobile per-file package views with LRU 200 bound, reader deletion, and rename/delete sync", () => {
    installMemoryStorage();

    // Only notist-pkg-view:* entries are persisted; reader deletes key
    setMobileFileView(
      "vault-a",
      "notes/timeline.md",
      "notist-pkg-view:view:timeline",
    );
    setMobileFileView("vault-a", "notes/ignored.md", "plain-text");
    expect(readMobileFileViews("vault-a")).toEqual({
      "notes/timeline.md": "notist-pkg-view:view:timeline",
    });

    // Rename folder migrates prefix; renaming extension to non-notist drops entry
    setMobileFileView(
      "vault-a",
      "notes/sub/slides.md",
      "notist-pkg-view:view:slides",
    );
    renameMobileFileViewsByPrefix("vault-a", "notes/sub", "decks");
    expect(readMobileFileViews("vault-a")).toEqual({
      "notes/timeline.md": "notist-pkg-view:view:timeline",
      "decks/slides.md": "notist-pkg-view:view:slides",
    });

    renameMobileFileViewsByPrefix(
      "vault-a",
      "decks/slides.md",
      "decks/slides.txt",
    );
    expect(readMobileFileViews("vault-a")).toEqual({
      "notes/timeline.md": "notist-pkg-view:view:timeline",
    });

    // Switching back to reader deletes entry
    setMobileFileView("vault-a", "notes/timeline.md", "reader");
    expect(readMobileFileViews("vault-a")).toEqual({});

    // Enforce 200-entry LRU bound
    for (let i = 0; i < 205; i += 1) {
      setMobileFileView(
        "vault-a",
        `notes/v-${i}.md`,
        "notist-pkg-view:view:demo",
      );
    }
    // Touch oldest surviving entry (v-5) to promote to tail
    setMobileFileView("vault-a", "notes/v-5.md", "notist-pkg-view:view:demo");
    const bounded = readMobileFileViews("vault-a");
    const keys = Object.keys(bounded);
    expect(keys).toHaveLength(200);
    expect(bounded["notes/v-0.md"]).toBeUndefined();
    expect(bounded["notes/v-4.md"]).toBeUndefined();
    expect(keys[keys.length - 1]).toBe("notes/v-5.md");

    // Prefix delete cleans folder entries
    removeMobileFileViewsByPrefix("vault-a", "notes");
    expect(readMobileFileViews("vault-a")).toEqual({});
  });
});

describe("HttpTransport auth 401, POST /api/notist/evaluate, and offline cache signaling", () => {
  test("notifies onAuthRequired on 401, calls POST /api/notist/evaluate, and detects offline cache header", async () => {
    let authEvents = 0;
    const offlineEvents: boolean[] = [];
    const seenRequests: Array<{ url: string; method: string; body?: string }> =
      [];

    const transport = createHttpTransport({
      baseUrl: "http://127.0.0.1:4711",
      fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        seenRequests.push({
          url,
          method,
          body: typeof init?.body === "string" ? init.body : undefined,
        });

        if (url.endsWith("/api/notist/evaluate")) {
          return new Response(
            JSON.stringify({
              version: 1,
              irVersion: 1,
              ir: {
                span: { start: 0, end: 4 },
                kind: "document",
                body: {
                  span: { start: 0, end: 4 },
                  kind: "heading",
                  level: 1,
                  title: {
                    span: { start: 2, end: 4 },
                    kind: "text",
                    value: "Hi",
                  },
                },
              },
              title: "Hi",
              manifest: { components: [] },
              error: null,
              missingImports: [],
              missingData: [],
            }),
            {
              status: 200,
              headers: { "Content-Type": "application/json" },
            },
          );
        }

        if (url.includes("/api/fs/read?path=offline.md")) {
          return new Response("# Offline copy", {
            status: 200,
            headers: {
              "Content-Type": "text/plain",
              "X-Celestite-Offline-Cache": "1",
            },
          });
        }

        if (url.includes("/api/fs/read?path=secret.md")) {
          return new Response(JSON.stringify({ error: "Unauthorized" }), {
            status: 401,
            headers: { "Content-Type": "application/json" },
          });
        }

        return new Response("Not Found", { status: 404 });
      }) as typeof fetch,
    });

    const unsubAuth = transport.onAuthRequired?.(() => {
      authEvents += 1;
    });
    const unsubOffline = transport.onOfflineCacheChange?.((flag) => {
      offlineEvents.push(flag);
    });

    const evaluated = await transport.evaluateNotistDocument?.("docs/a.md");
    expect(evaluated?.title).toBe("Hi");
    expect(evaluated?.ir?.kind).toBe("document");
    expect(seenRequests[0]?.method).toBe("POST");
    expect(seenRequests[0]?.url).toBe(
      "http://127.0.0.1:4711/api/notist/evaluate",
    );

    const text = await transport.readFile("offline.md");
    expect(text).toBe("# Offline copy");
    expect(offlineEvents.at(-1)).toBe(true);

    let caught: unknown;
    try {
      await transport.readFile("secret.md");
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(HttpStatusError);
    expect(isAuthStatusError(caught)).toBe(true);
    expect(authEvents).toBe(1);

    unsubAuth?.();
    unsubOffline?.();
    transport.dispose?.();
  });

  test("evaluateNotistDocument propagates HTTP 503/500/404 and network errors instead of swallowing to null", async () => {
    const transport = createHttpTransport({
      baseUrl: "http://127.0.0.1:4711",
      fetchImpl: (async (_input: RequestInfo | URL, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          relPath?: string;
        };
        if (body.relPath === "null-doc.not") {
          return new Response("null", {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (body.relPath === "lsp-down.md") {
          return new Response(
            JSON.stringify({ error: "Notist LSP is not available" }),
            { status: 503, headers: { "Content-Type": "application/json" } },
          );
        }
        if (body.relPath === "server-err.md") {
          return new Response(JSON.stringify({ error: "LSP timed out" }), {
            status: 500,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (body.relPath === "missing-route.md") {
          return new Response(JSON.stringify({ error: "Not Found" }), {
            status: 404,
            headers: { "Content-Type": "application/json" },
          });
        }
        throw new TypeError("Failed to fetch");
      }) as typeof fetch,
    });

    expect(await transport.evaluateNotistDocument?.("null-doc.not")).toBeNull();

    let err503: unknown;
    try {
      await transport.evaluateNotistDocument?.("lsp-down.md");
    } catch (err) {
      err503 = err;
    }
    expect(err503).toBeInstanceOf(HttpStatusError);
    expect((err503 as HttpStatusError).status).toBe(503);
    expect((err503 as HttpStatusError).message).toContain(
      "Notist LSP is not available",
    );

    let err500: unknown;
    try {
      await transport.evaluateNotistDocument?.("server-err.md");
    } catch (err) {
      err500 = err;
    }
    expect(err500).toBeInstanceOf(HttpStatusError);
    expect((err500 as HttpStatusError).status).toBe(500);
    expect((err500 as HttpStatusError).message).toContain("LSP timed out");

    let err404: unknown;
    try {
      await transport.evaluateNotistDocument?.("missing-route.md");
    } catch (err) {
      err404 = err;
    }
    expect(err404).toBeInstanceOf(HttpStatusError);
    expect((err404 as HttpStatusError).status).toBe(404);

    let errNet: unknown;
    try {
      await transport.evaluateNotistDocument?.("offline.md");
    } catch (err) {
      errNet = err;
    }
    expect(errNet).toBeInstanceOf(TypeError);
    expect((errNet as TypeError).message).toContain("Failed to fetch");

    transport.dispose?.();
  });
});

describe("Notist mobile fallback helpers (empty docs, diagnostics, offline snapshot protection)", () => {
  test("detects empty, whitespace-only, and frontmatter-only documents accurately", () => {
    expect(isEmptyOrFrontmatterOnlyDocument("")).toBe(true);
    expect(isEmptyOrFrontmatterOnlyDocument("   \n\t\r\n")).toBe(true);
    expect(
      isEmptyOrFrontmatterOnlyDocument("---\ntitle: Empty\ntags: [a]\n---\n"),
    ).toBe(true);
    expect(
      isEmptyOrFrontmatterOnlyDocument("\uFEFF---\ntitle: BOM\n---\n  \n"),
    ).toBe(true);
    expect(isEmptyOrFrontmatterOnlyDocument("---\n---\n")).toBe(true);
    expect(
      isEmptyOrFrontmatterOnlyDocument("---\ntitle: Real\n---\n\nHello"),
    ).toBe(false);
    expect(isEmptyOrFrontmatterOnlyDocument("# Heading")).toBe(false);
  });

  test("classifies chunk 404, WASM errors, HTTP 503/500, eval errors, and offline errors clearly", () => {
    const chunkErr = new TypeError(
      "Failed to fetch dynamically imported module: http://127.0.0.1:4711/assets/dist-OLD.js",
    );
    expect(isDynamicChunkLoadError(chunkErr)).toBe(true);
    expect(isOfflineOrNetworkError(chunkErr, true)).toBe(false);
    const chunkDiag = classifyNotistFallbackReason({ err: chunkErr });
    expect(chunkDiag.kind).toBe("chunk-stale");
    expect(chunkDiag.summary).toContain("前端资源已更新，请刷新页面");
    expect(chunkDiag.action).toBe("reload");

    const safariChunkErr = new TypeError("Importing a module script failed.");
    expect(isDynamicChunkLoadError(safariChunkErr)).toBe(true);
    expect(classifyNotistFallbackReason({ err: safariChunkErr }).action).toBe(
      "reload",
    );

    const evalDiag = classifyNotistFallbackReason({
      evalError: "missing imported module `foo/bar.not`",
    });
    expect(evalDiag.kind).toBe("eval");
    expect(evalDiag.detail).toContain("missing imported module");
    expect(evalDiag.action).toBe("retry");
    expect(formatFallbackReasonText(evalDiag)).toContain(
      "missing imported module",
    );

    const lsp503Diag = classifyNotistFallbackReason({
      err: new HttpStatusError(503, "Notist LSP is not available"),
    });
    expect(lsp503Diag.kind).toBe("http");
    expect(lsp503Diag.summary).toContain("503");
    expect(lsp503Diag.detail).toContain("Notist LSP is not available");

    const wasmDiag = classifyNotistFallbackReason({
      err: new WebAssembly.CompileError("invalid magic word"),
    });
    expect(wasmDiag.kind).toBe("wasm");
    expect(wasmDiag.summary).toContain("WASM");
    expect(wasmDiag.detail).toContain("invalid magic word");

    const netErr = new TypeError("Failed to fetch");
    expect(isOfflineOrNetworkError(netErr, true)).toBe(true);
    const netDiag = classifyNotistFallbackReason({ err: netErr, online: true });
    expect(netDiag.kind).toBe("network");
    expect(netDiag.action).toBe("retry");
  });

  test("prefers IndexedDB Notist snapshot when offline or readFile hits sw.js cache, and never overwrites it with fallback", () => {
    expect(
      shouldPreferOfflineNotistSnapshot({
        isOfflineOrNetworkFailure: true,
        readFromSwOfflineCache: false,
        cachedSnapshot: { fallback: false },
      }),
    ).toBe(true);

    expect(
      shouldPreferOfflineNotistSnapshot({
        isOfflineOrNetworkFailure: false,
        readFromSwOfflineCache: true,
        cachedSnapshot: { fallback: false },
      }),
    ).toBe(true);

    expect(
      shouldPreferOfflineNotistSnapshot({
        isOfflineOrNetworkFailure: false,
        readFromSwOfflineCache: false,
        cachedSnapshot: { fallback: false },
      }),
    ).toBe(false);

    expect(
      shouldPreferOfflineNotistSnapshot({
        isOfflineOrNetworkFailure: true,
        readFromSwOfflineCache: true,
        cachedSnapshot: { fallback: true },
      }),
    ).toBe(false);

    expect(shouldOverwriteOfflineCacheEntry({ fallback: false }, true)).toBe(
      false,
    );
    expect(shouldOverwriteOfflineCacheEntry({ fallback: false }, false)).toBe(
      true,
    );
    expect(shouldOverwriteOfflineCacheEntry({ fallback: true }, true)).toBe(
      true,
    );
    expect(shouldOverwriteOfflineCacheEntry(null, true)).toBe(true);
  });

  test("preserves inline notist-error markup for native rendering instead of forcing whole-document Markdown fallback", () => {
    const htmlWithLocalError =
      '<p>Before <span class="notist-error">unknown identifier `foo`</span> after</p>';
    const sanitized = sanitizeNotistHtml(htmlWithLocalError);
    expect(sanitized).toContain('class="notist-error"');
    expect(sanitized).toContain("unknown identifier `foo`");

    const readerSource = readFileSync(
      resolve(import.meta.dirname, "NotistReaderView.tsx"),
      "utf8",
    );
    expect(readerSource).not.toContain("hasNotistErrorMarkup");
  });
});
