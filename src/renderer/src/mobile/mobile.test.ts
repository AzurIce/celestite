import { afterEach, describe, expect, test } from "bun:test";
import { resolveMarkdownAssetUrl } from "../editors/media";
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
  parseReaderLocation,
  readReaderPreferences,
  readRecentReads,
  recordRecentRead,
  resolveMobileLinkTarget,
  resolveShellMode,
  writeReaderPreferences,
} from "./mode";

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
    expect(classifyMobileDocumentKind("lib/comp.not")).toBe("notist");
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
});
