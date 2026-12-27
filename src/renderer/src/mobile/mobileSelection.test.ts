import { describe, expect, test } from "bun:test";
import { createRoot } from "solid-js";
import type { OrcaTurnUpdateEvent } from "@shared/orca";
import { createOrcaController, type OrcaBridgeApi } from "../orca/controller";
import {
  buildBlockSelectionPayload,
  buildMobileFileSnapshot,
  buildMobileSelectionSnapshot,
  collectSelectableBlocks,
  computeBlockSelectionTransition,
  extractNativeTextSelection,
  findNearestLineRange,
  formatLineRangeLabel,
  hitTestSelectableBlock,
  resolveElementLineRange,
  resolveMobileChatDocumentTarget,
  sliceSourceLines,
  syncBlockSelectionDomClasses,
} from "./mobileSelection";

interface FakeNodeLike {
  nodeType: number;
  parentElement: FakeElement | null;
  textContent: string;
}

class FakeTextNode implements FakeNodeLike {
  readonly nodeType = 3;
  parentElement: FakeElement | null = null;
  textContent: string;

  constructor(text: string) {
    this.textContent = text;
  }
}

class FakeClassList {
  private readonly classes = new Set<string>();
  constructor(initial?: string) {
    if (initial) {
      for (const c of initial.split(/\s+/).filter(Boolean)) {
        this.classes.add(c);
      }
    }
  }
  add(...tokens: string[]) {
    for (const t of tokens) this.classes.add(t);
  }
  remove(...tokens: string[]) {
    for (const t of tokens) this.classes.delete(t);
  }
  toggle(token: string, force?: boolean) {
    if (force === undefined) {
      if (this.classes.has(token)) this.classes.delete(token);
      else this.classes.add(token);
      return this.classes.has(token);
    }
    if (force) this.classes.add(token);
    else this.classes.delete(token);
    return force;
  }
  contains(token: string) {
    return this.classes.has(token);
  }
}

class FakeElement implements FakeNodeLike {
  readonly nodeType = 1;
  readonly tagName: string;
  parentElement: FakeElement | null = null;
  readonly childNodes: FakeNodeLike[] = [];
  readonly attrs = new Map<string, string>();
  readonly classList: FakeClassList;

  constructor(tagName: string, attrs: Record<string, string> = {}) {
    this.tagName = tagName.toUpperCase();
    for (const [k, v] of Object.entries(attrs)) {
      this.attrs.set(k, v);
    }
    this.classList = new FakeClassList(attrs.class);
  }

  append(...nodes: Array<FakeElement | FakeTextNode | string>): this {
    for (const n of nodes) {
      const child = typeof n === "string" ? new FakeTextNode(n) : n;
      child.parentElement = this;
      this.childNodes.push(child);
    }
    return this;
  }

  get textContent(): string {
    return this.childNodes.map((c) => c.textContent).join("");
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }

  setAttribute(name: string, value: string): void {
    this.attrs.set(name, value);
  }

  removeAttribute(name: string): void {
    this.attrs.delete(name);
  }

  hasAttribute(name: string): boolean {
    return this.attrs.has(name);
  }

  contains(other: unknown): boolean {
    if (other === this) return true;
    let cur = (other as FakeNodeLike | null)?.parentElement ?? null;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentElement;
    }
    return false;
  }

  closest(selector: string): FakeElement | null {
    const parts = selector
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    let cur: FakeElement | null = this;
    while (cur) {
      if (parts.some((p) => cur!.matchesSimple(p))) return cur;
      cur = cur.parentElement;
    }
    return null;
  }

  matchesSimple(sel: string): boolean {
    if (sel === "*") return true;
    if (sel.startsWith(".")) return this.classList.contains(sel.slice(1));
    if (sel === "tr[data-code-line]") {
      return this.tagName === "TR" && this.hasAttribute("data-code-line");
    }
    if (sel === ".mobile-code-text") {
      return this.classList.contains("mobile-code-text");
    }
    return this.tagName.toLowerCase() === sel.toLowerCase();
  }

  querySelectorAll(selector: string): FakeElement[] {
    const parts = selector
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const out: FakeElement[] = [];
    const walk = (el: FakeElement) => {
      for (const child of el.childNodes) {
        if (child instanceof FakeElement) {
          if (parts.some((p) => child.matchesSimple(p))) {
            out.push(child);
          }
          walk(child);
        }
      }
    };
    walk(this);
    return out;
  }

  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
}

const SAMPLE_README_LINES = [
  '#import "notist/ssg": Page',
  '#import "components" as components',
  "",
  "进度条：",
  "- **进展**：推满完工",
  "- **品质 $Q_t$**：决定完工后的质量得分：",
  "",
  "  #components.quality_utility_curve()",
  "",
  "  - **纯完工**：做完即满分",
  "  - **普通可 HQ**：按 S 形表算概率",
  "  - **硬门槛全满**：跨过硬线才算成件",
  "  - **多档收藏品**：跨过铜银金分档",
  "",
  "$$",
  "U(Q) = w_hq * p_HQ + sum_k w_k",
  "$$",
];
const SAMPLE_README = SAMPLE_README_LINES.join("\n");

function offsetOfLine(text: string, line1Based: number): number {
  const lines = text.split("\n");
  let off = 0;
  for (let i = 0; i < line1Based - 1 && i < lines.length; i++) {
    off += lines[i]!.length + 1;
  }
  return off;
}

describe("mobileSelection — source slicing & data-notist-line resolution", () => {
  test("sliceSourceLines slices 1-based inclusive ranges safely for LF/CRLF and edge bounds", () => {
    expect(sliceSourceLines("a\nb\nc\nd", 2, 3)).toBe("b\nc");
    expect(sliceSourceLines("a\r\nb\r\nc\r\nd", 3, 2)).toBe("b\nc");
    expect(sliceSourceLines("a\nb\nc", -5, 2)).toBe("a\nb");
    expect(sliceSourceLines("a\nb\nc", 2, 99)).toBe("b\nc");
    expect(sliceSourceLines("", 1, 2)).toBe("");
  });

  test("resolveElementLineRange converts 0-based Notist lines and trims trailing newline/indent via UTF-16 offsets", () => {
    const line6Start = offsetOfLine(SAMPLE_README, 6);
    const line8Start = offsetOfLine(SAMPLE_README, 8);
    const line10Start = offsetOfLine(SAMPLE_README, 10);
    const line11Start = offsetOfLine(SAMPLE_README, 11);

    // Simulates Notist span on list item line 10 ending with "\n  " on line 11
    const liEl = new FakeElement("li", {
      "data-notist-line": "9",
      "data-notist-line-end": "10",
      "data-notist-start": String(line10Start + 4),
      "data-notist-end": String(line11Start + 2),
    });
    expect(
      resolveElementLineRange(liEl as unknown as Element, SAMPLE_README),
    ).toEqual({
      startLine: 10,
      endLine: 10,
    });

    // Without rawText or offsets: falls back to 0-based + 1
    const mathEl = new FakeElement("notist-typst-math", {
      "data-notist-line": "14",
      "data-notist-line-end": "16",
    });
    expect(resolveElementLineRange(mathEl as unknown as Element)).toEqual({
      startLine: 15,
      endLine: 17,
    });

    // With rawText and no offsets: trims trailing blank line (line 7 is blank)
    const pEl = new FakeElement("p", {
      "data-notist-line": "5",
      "data-notist-line-end": "6",
    });
    expect(
      resolveElementLineRange(pEl as unknown as Element, SAMPLE_README),
    ).toEqual({
      startLine: 6,
      endLine: 6,
    });

    // Code viewer 1-based data-code-line
    const codeRow = new FakeElement("tr", { "data-code-line": "42" });
    expect(resolveElementLineRange(codeRow as unknown as Element)).toEqual({
      startLine: 42,
      endLine: 42,
    });

    // Verify helper sanity for line6/line8 offsets
    expect(line8Start).toBeGreaterThan(line6Start);
  });

  test("Mode A extractNativeTextSelection maps cross-block selection to exact start/end lines", () => {
    const root = new FakeElement("div");
    const p1 = new FakeElement("p", {
      "data-notist-line": "3",
      "data-notist-line-end": "3",
    });
    const t1 = new FakeTextNode("进度条：");
    p1.append(t1);

    const p2 = new FakeElement("p", {
      "data-notist-line": "5",
      "data-notist-line-end": "5",
    });
    const t2 = new FakeTextNode("品质 Qt");
    p2.append(t2);
    root.append(p1, p2);

    const fakeSelection = {
      isCollapsed: false,
      rangeCount: 1,
      toString: () => "进度条：品质 Qt",
      getRangeAt: () => ({
        startContainer: t1,
        endContainer: t2,
        commonAncestorContainer: root,
      }),
    } as unknown as Selection;

    const extracted = extractNativeTextSelection(
      fakeSelection,
      root as unknown as Element,
      SAMPLE_README,
    );
    expect(extracted).toEqual({
      text: "进度条：品质 Qt",
      charCount: 9,
      startLine: 4,
      endLine: 6,
    });
    expect(formatLineRangeLabel(extracted!.startLine, extracted!.endLine)).toBe(
      "L4–L6",
    );

    // Selection outside container returns null
    const outsideNode = new FakeTextNode("outside");
    const outsideSel = {
      isCollapsed: false,
      rangeCount: 1,
      toString: () => "outside",
      getRangeAt: () => ({
        startContainer: outsideNode,
        endContainer: outsideNode,
        commonAncestorContainer: outsideNode,
      }),
    } as unknown as Selection;
    expect(
      extractNativeTextSelection(outsideSel, root as unknown as Element),
    ).toBeNull();

    // Nearest range walk
    expect(
      findNearestLineRange(
        t2 as unknown as Node,
        root as unknown as Element,
        SAMPLE_README,
      ),
    ).toEqual({ startLine: 6, endLine: 6 });
  });
});

describe("mobileSelection — Mode B block discovery, nested dedup, hit-test & range slicing", () => {
  test("deduplicates outer <li> wrapping chart component + nested <ul> and slices verbatim .md lines", () => {
    const root = new FakeElement("div");
    const section = new FakeElement("section", { "data-notist-line": "3" });
    const outerUl = new FakeElement("ul", {
      "data-notist-line": "4",
      "data-notist-line-end": "12",
    });

    const liProgress = new FakeElement("li", {
      "data-notist-line": "4",
      "data-notist-line-end": "4",
    }).append("进展：推满完工");

    const liQuality = new FakeElement("li", {
      "data-notist-line": "5",
      "data-notist-line-end": "12",
    });
    const pQuality = new FakeElement("p", {
      "data-notist-line": "5",
      "data-notist-line-end": "6",
    }).append("品质：四种判分规则");
    const chart = new FakeElement(
      "notist-vault-components-3ceb26a6-quality-utility-curve",
      {
        "notist-content": "block",
        "data-notist-line": "7",
        "data-notist-line-end": "7",
      },
    );
    const innerUl = new FakeElement("ul", {
      "data-notist-line": "9",
      "data-notist-line-end": "12",
    });
    const sub1 = new FakeElement("li", {
      "data-notist-line": "9",
      "data-notist-line-end": "9",
    }).append("纯完工");
    const sub2 = new FakeElement("li", {
      "data-notist-line": "10",
      "data-notist-line-end": "10",
    }).append("普通可 HQ");
    const sub3 = new FakeElement("li", {
      "data-notist-line": "11",
      "data-notist-line-end": "11",
    }).append("硬门槛全满");
    const sub4 = new FakeElement("li", {
      "data-notist-line": "12",
      "data-notist-line-end": "12",
    }).append("多档收藏品");
    innerUl.append(sub1, sub2, sub3, sub4);
    liQuality.append(pQuality, chart, innerUl);

    const mathBlock = new FakeElement("notist-typst-math", {
      "notist-content": "block",
      "notist-text": "U(Q) = w_hq * p_HQ + sum_k w_k",
      "data-notist-line": "14",
      "data-notist-line-end": "16",
    });

    outerUl.append(liProgress, liQuality);
    section.append(outerUl, mathBlock);
    root.append(section);

    const blocks = collectSelectableBlocks(
      root as unknown as Element,
      SAMPLE_README,
    );

    // Expect: liProgress, pQuality, chart, sub1, sub2, sub3, sub4, mathBlock (8 leaf blocks; NO section, NO ul, NO outer liQuality!)
    expect(blocks.length).toBe(8);
    expect(blocks[0]!.element).toBe(liProgress as unknown as Element);
    expect(blocks[1]!.element).toBe(pQuality as unknown as Element);
    expect(blocks[2]!.element).toBe(chart as unknown as Element);
    expect(blocks[2]!.startLine).toBe(8);
    expect(blocks[3]!.element).toBe(sub1 as unknown as Element);
    expect(blocks[6]!.element).toBe(sub4 as unknown as Element);
    expect(blocks[7]!.element).toBe(mathBlock as unknown as Element);

    // Hit-test clicking inside Shadow DOM of chart component hits ONLY chart block (index 2)
    const fakeShadowInner = new FakeElement("svg");
    const chartHit = hitTestSelectableBlock(
      chart as unknown as EventTarget,
      [
        fakeShadowInner as unknown as EventTarget,
        chart as unknown as EventTarget,
        liQuality as unknown as EventTarget,
        root as unknown as EventTarget,
      ],
      blocks,
      root as unknown as Element,
    );
    expect(chartHit?.index).toBe(2);

    // Hit-test clicking sub2 hits ONLY sub2 (index 4)
    const subHit = hitTestSelectableBlock(
      sub2 as unknown as EventTarget,
      undefined,
      blocks,
      root as unknown as Element,
    );
    expect(subHit?.index).toBe(4);

    // Range selection transitions: tap 2 -> [2..2], tap 6 -> [2..6], tap 4 -> [2..4], tap 2 (anchor) -> null
    let range = computeBlockSelectionTransition(null, 2);
    expect(range).toEqual({ anchor: 2, start: 2, end: 2 });
    range = computeBlockSelectionTransition(range, 6);
    expect(range).toEqual({ anchor: 2, start: 2, end: 6 });

    // DOM classes sync cleanly
    syncBlockSelectionDomClasses(blocks, range, true);
    expect(chart.classList.contains("mobile-block-selected")).toBe(true);
    expect(chart.classList.contains("mobile-block-anchor")).toBe(true);
    expect(sub4.classList.contains("mobile-block-selected")).toBe(true);
    expect(liProgress.classList.contains("mobile-block-selected")).toBe(false);

    // Payload slices verbatim .md source lines 8..13 including `#components.quality_utility_curve()`
    const payload = buildBlockSelectionPayload(blocks, range!, SAMPLE_README);
    expect(payload.blockCount).toBe(5);
    expect(payload.startLine).toBe(8);
    expect(payload.endLine).toBe(13);
    expect(payload.text).toContain("  #components.quality_utility_curve()");
    expect(payload.text).toContain("  - **纯完工**：做完即满分");
    expect(payload.text).toContain("  - **多档收藏品**：跨过铜银金分档");

    // Tap anchor cancels selection; cleanup clears DOM classes
    expect(computeBlockSelectionTransition(range, 2)).toBeNull();
    syncBlockSelectionDomClasses(blocks, null, false);
    expect(chart.classList.contains("mobile-block-selectable")).toBe(false);
    expect(chart.classList.contains("mobile-block-selected")).toBe(false);
  });

  test("collects both paragraph-wrapped and standalone <video> blocks as selectable visual blocks", () => {
    const root = new FakeElement("div");
    const section = new FakeElement("section");
    const pWithVideo = new FakeElement("p", {
      "data-notist-line": "2",
      "data-notist-line-end": "2",
    }).append(new FakeElement("video", { src: "/api/files/a.mp4" }));
    const bareVideo = new FakeElement("video", {
      src: "/api/files/b.mp4",
      "data-notist-line": "4",
      "data-notist-line-end": "4",
    });
    section.append(pWithVideo, bareVideo);
    root.append(section);

    const blocks = collectSelectableBlocks(root as unknown as Element, null);
    expect(blocks).toHaveLength(2);
    expect(blocks[0]!.element).toBe(pWithVideo as unknown as Element);
    expect(blocks[1]!.element).toBe(bareVideo as unknown as Element);
  });

  test("collects both paragraph-wrapped and standalone <audio> blocks as selectable visual blocks", () => {
    const root = new FakeElement("div");
    const section = new FakeElement("section");
    const pWithAudio = new FakeElement("p", {
      "data-notist-line": "2",
      "data-notist-line-end": "2",
    }).append(new FakeElement("audio", { src: "/api/files/a.wav" }));
    const bareAudio = new FakeElement("audio", {
      src: "/api/files/b.mp3",
      "data-notist-line": "4",
      "data-notist-line-end": "4",
    });
    section.append(pWithAudio, bareAudio);
    root.append(section);

    const blocks = collectSelectableBlocks(root as unknown as Element, null);
    expect(blocks).toHaveLength(2);
    expect(blocks[0]!.element).toBe(pWithAudio as unknown as Element);
    expect(blocks[1]!.element).toBe(bareAudio as unknown as Element);
  });
});

describe("Mobile Orca context sync, one-shot selection chip & link navigation", () => {
  test("attaches Mode B selection as one-shot chip, sends verbatim source, and restores active file chip after send", async () => {
    const sentTexts: string[] = [];
    let emitTurn: ((evt: OrcaTurnUpdateEvent) => void) | null = null;

    const mockApi: OrcaBridgeApi = {
      getStatus: async () => ({
        available: true,
        running: true,
        cliCommand: "orca-ide",
        bots: [{ name: "Life" }],
        defaultBot: "Life",
      }),
      resolveBot: async (botName) => ({
        botName,
        agent: "antigravity",
        workspace: "folder:life",
        mcpRegistered: true,
        mcpMatchesCurrentBridge: true,
      }),
      listSessions: async () => [],
      listBotChats: async () => [
        {
          id: "sess-1",
          title: "Home",
          lastActivityAt: Date.now(),
          home: true,
          closed: false,
        },
      ],
      getLastSelectedSession: async () => "sess-1",
      setLastSelectedSession: async () => {},
      createSession: async () => ({
        sessionId: "sess-new",
        botName: "Life",
        vaultRoot: "/vault",
        title: "New",
        createdAt: Date.now(),
        updatedAt: Date.now(),
      }),
      deleteLocalSession: async () => {},
      readSession: async (sessionId) => ({
        sessionId,
        state: "idle",
        messages: [],
        activeTools: [],
        limited: false,
      }),
      sendMessage: async (sessionId, text) => {
        sentTexts.push(text);
        return { sessionId, requestId: "req-1", state: "working" };
      },
      ensureChatOpen: async () => {},
      openInOrca: async () => {},
      registerMcpBridge: async () => ({
        ok: true,
        registered: true,
        toolName: "celestite",
        command: "",
      }),
      unregisterMcpBridge: async () => ({
        ok: true,
        registered: false,
        toolName: "celestite",
        command: "",
      }),
      onTurnUpdate: (cb) => {
        emitTurn = cb;
        return () => {
          emitTurn = null;
        };
      },
    };

    let disposeRoot: (() => void) | undefined;
    await createRoot(async (dispose) => {
      disposeRoot = dispose;
      const ctrl = createOrcaController({
        api: () => mockApi,
        fastPollIntervalMs: 10_000,
        idlePollIntervalMs: 10_000,
      });

      ctrl.setVaultRoot("/vault");
      await ctrl.refreshStatus();

      const relPath =
        "scopes/default/projects/icexiv/expert-crafting-rl/README.md";
      ctrl.syncFromActiveEditor(
        buildMobileFileSnapshot(relPath, SAMPLE_README),
      );
      expect(ctrl.chips().length).toBe(1);
      expect(ctrl.chips()[0]?.kind).toBe("file");

      // User taps "问 Life" from Mode B block selection
      const selSnap = buildMobileSelectionSnapshot(
        relPath,
        {
          startLine: 8,
          endLine: 13,
          text: sliceSourceLines(SAMPLE_README, 8, 13),
        },
        SAMPLE_README,
      );
      ctrl.attachFromEditor(selSnap);
      expect(ctrl.chips().length).toBe(1);
      expect(ctrl.chips()[0]?.kind).toBe("selection");
      expect(ctrl.chips()[0]?.label).toBe("README.md L8-13");

      // Send message -> one-shot selection chip is injected and consumed automatically
      ctrl.setDraft("解释这个曲线组件");
      const ok = await ctrl.sendMessage();
      expect(ok).toBe(true);
      expect(sentTexts[0]).toContain("[Celestite Context]");
      expect(sentTexts[0]).toContain(`active_file: ${relPath}`);
      expect(sentTexts[0]).toContain("selection (L8-L13,");
      expect(sentTexts[0]).toContain("#components.quality_utility_curve()");

      // After send: selection chip consumed; active reading file chip restored
      expect(ctrl.chips().some((c) => c.kind === "selection")).toBe(false);
      expect(ctrl.chips()[0]?.kind).toBe("file");

      emitTurn?.({ sessionId: "sess-1", phase: "done", state: "idle" });
      ctrl.dispose();
    });
    disposeRoot?.();
  });

  test("resolveMobileChatDocumentTarget resolves relative paths, wikilinks, and host file:// links with lines", () => {
    const allFiles = [
      "README.md",
      "scopes/default/projects/icexiv/expert-crafting-rl/README.md",
      "scopes/default/projects/icexiv/expert-crafting-rl/Log.md",
    ];
    const opts = {
      currentFilePath:
        "scopes/default/projects/icexiv/expert-crafting-rl/README.md",
      allFiles,
      activeScopePath: "scopes/default",
    };

    expect(
      resolveMobileChatDocumentTarget(
        "file:///home/azurice/Files/Vault/scopes/default/projects/icexiv/expert-crafting-rl/README.md#L30",
        opts,
      ),
    ).toEqual({
      relPath: "scopes/default/projects/icexiv/expert-crafting-rl/README.md",
      line: 30,
      anchor: null,
    });

    expect(resolveMobileChatDocumentTarget("[[Log]]", opts)).toEqual({
      relPath: "scopes/default/projects/icexiv/expert-crafting-rl/Log.md",
      line: null,
      anchor: null,
    });

    expect(
      resolveMobileChatDocumentTarget(
        "scopes/default/projects/icexiv/expert-crafting-rl/Log.md:14",
        opts,
      ),
    ).toEqual({
      relPath: "scopes/default/projects/icexiv/expert-crafting-rl/Log.md",
      line: 14,
      anchor: null,
    });
  });
});
