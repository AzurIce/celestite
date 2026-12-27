import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  enhanceNotistDom,
  hasNotistErrorMarkup,
  isNotistMathBlockElement,
  sanitizeNotistHtml,
  scrollNotistHostToHeading,
  slugifyHeadingId,
} from "./documentHost";

class MiniEl {
  readonly nodeType = 1;
  readonly tagName: string;
  readonly attrs = new Map<string, string>();
  readonly children: MiniEl[] = [];
  parentNode: MiniEl | null = null;
  textContent = "";
  innerHTML = "";
  classListSet = new Set<string>();
  scrolledWith: ScrollIntoViewOptions | null = null;
  readonly listeners = new Map<string, Array<(e?: unknown) => void>>();

  constructor(
    tag: string,
    readonly ownerDocument: MiniDoc,
  ) {
    this.tagName = tag.toUpperCase();
  }

  get className(): string {
    return Array.from(this.classListSet).join(" ");
  }

  set className(val: string) {
    this.classListSet = new Set(val.split(/\s+/).filter(Boolean));
  }

  get classList() {
    return {
      contains: (c: string) => this.classListSet.has(c),
      add: (...cs: string[]) => cs.forEach((c) => this.classListSet.add(c)),
      remove: (...cs: string[]) =>
        cs.forEach((c) => this.classListSet.delete(c)),
      toggle: (c: string, force?: boolean) => {
        const next = force ?? !this.classListSet.has(c);
        if (next) this.classListSet.add(c);
        else this.classListSet.delete(c);
        return next;
      },
    };
  }

  get parentElement(): MiniEl | null {
    return this.parentNode;
  }

  setAttribute(name: string, value: string): void {
    if (name === "class") this.className = value;
    else this.attrs.set(name, value);
  }

  getAttribute(name: string): string | null {
    if (name === "class") return this.className || null;
    return this.attrs.get(name) ?? null;
  }

  appendChild<T extends MiniEl>(child: T): T {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.children.push(child);
    return child;
  }

  insertBefore<T extends MiniEl>(child: T, ref: MiniEl | null): T {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    const idx = ref ? this.children.indexOf(ref) : -1;
    if (idx === -1) this.children.push(child);
    else this.children.splice(idx, 0, child);
    return child;
  }

  removeChild(child: MiniEl): void {
    const idx = this.children.indexOf(child);
    if (idx >= 0) this.children.splice(idx, 1);
    child.parentNode = null;
  }

  replaceChild(next: MiniEl, old: MiniEl): void {
    const idx = this.children.indexOf(old);
    if (idx >= 0) {
      old.parentNode = null;
      next.parentNode = this;
      this.children[idx] = next;
    }
  }

  remove(): void {
    this.parentNode?.removeChild(this);
  }

  addEventListener(type: string, fn: (e?: unknown) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }

  removeEventListener(type: string, fn: (e?: unknown) => void): void {
    const list = this.listeners.get(type);
    if (!list) return;
    const idx = list.indexOf(fn);
    if (idx >= 0) list.splice(idx, 1);
  }

  emit(type: string): void {
    for (const fn of [...(this.listeners.get(type) ?? [])]) {
      fn();
    }
  }

  closest(selector: string): MiniEl | null {
    const tokens = selector
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    let cur: MiniEl | null = this;
    while (cur) {
      for (const tok of tokens) {
        if (tok.startsWith(".") && cur.classListSet.has(tok.slice(1))) {
          return cur;
        }
        if (cur.tagName.toLowerCase() === tok.toLowerCase()) {
          return cur;
        }
      }
      cur = cur.parentNode;
    }
    return null;
  }

  matchesSingle(sel: string): boolean {
    const s = sel.trim();
    const tagAttrMatch =
      /^([a-z0-9_-]*)\[([a-z0-9_-]+)=["']([^"']*)["']\]$/i.exec(s);
    if (tagAttrMatch) {
      const [, tag, attr, rawVal] = tagAttrMatch;
      if (tag && this.tagName.toLowerCase() !== tag.toLowerCase()) {
        return false;
      }
      const want = rawVal!.replace(/\\"/g, '"').replace(/\\\\/g, "\\");
      return this.getAttribute(attr!) === want;
    }
    if (s === "[id]") {
      return Boolean(this.getAttribute("id"));
    }
    if (s.startsWith(".")) {
      return this.classListSet.has(s.slice(1));
    }
    return this.tagName.toLowerCase() === s.toLowerCase();
  }

  querySelectorAll(selector: string): MiniEl[] {
    const parts = selector
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const results: MiniEl[] = [];
    const walk = (node: MiniEl) => {
      for (const child of node.children) {
        if (parts.some((p) => child.matchesSingle(p))) {
          results.push(child);
        }
        walk(child);
      }
    };
    walk(this);
    return results;
  }

  querySelector(selector: string): MiniEl | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  scrollIntoView(opts?: ScrollIntoViewOptions): void {
    this.scrolledWith = opts ?? {};
  }
}

class MiniDoc {
  createElement(tag: string): MiniEl {
    return new MiniEl(tag, this);
  }
  createComment(): MiniEl {
    return new MiniEl("#comment", this);
  }
}

describe("Shared NotistDocumentHost helpers", () => {
  test("sanitizes unsafe tags, event handlers, and javascript URLs while keeping custom elements", () => {
    const input =
      '<section><notist-card data-id="1" onclick="evil()">Safe</notist-card><script>alert(1)</script><a href="javascript:alert(2)">Bad</a><a href="notes/a.md">Good</a></section>';
    const cleaned = sanitizeNotistHtml(input);
    expect(cleaned).toContain("<notist-card");
    expect(cleaned).not.toContain("<script");
    expect(cleaned).not.toContain("onclick");
    expect(cleaned).not.toContain("javascript:");
    expect(cleaned).toContain('href="notes/a.md"');
    expect(hasNotistErrorMarkup('<div class="notist-error">oops</div>')).toBe(
      true,
    );
    expect(hasNotistErrorMarkup("<p>normal</p>")).toBe(false);
  });

  test("slugifies Latin and CJK headings consistently", () => {
    expect(slugifyHeadingId("1. Architecture Overview!")).toBe(
      "1-architecture-overview",
    );
    expect(slugifyHeadingId("强化学习 / RL 实验记录")).toBe(
      "强化学习-rl-实验记录",
    );
  });

  test("enhanceNotistDom assigns deterministic heading IDs, wraps tables, and respects enableCodePathRefs=false", () => {
    const doc = new MiniDoc();
    const root = doc.createElement("div");

    const h1 = doc.createElement("h1");
    h1.textContent = "Overview";
    root.appendChild(h1);

    const h2 = doc.createElement("h2");
    h2.textContent = "Overview";
    root.appendChild(h2);

    const table = doc.createElement("table");
    root.appendChild(table);

    const p = doc.createElement("p");
    const code = doc.createElement("code");
    code.textContent = "notes/arch.md:10";
    p.appendChild(code);
    root.appendChild(p);

    const cleanup = enhanceNotistDom(root as unknown as HTMLElement, {
      vaultRoot: "/vault",
      enableCodePathRefs: false,
    });

    expect(h1.getAttribute("id")).toBe("overview");
    expect(h2.getAttribute("id")).toBe("overview-1");
    expect(
      table.parentElement?.classList.contains("notist-doc-table-wrap"),
    ).toBe(true);
    expect(
      table.parentElement?.classList.contains("orca-notist-table-wrap"),
    ).toBe(true);
    // Article mode keeps inline code untouched instead of turning into Orca ref buttons
    expect(code.getAttribute("data-orca-code-ref")).toBeNull();

    cleanup();
  });

  test("scrollNotistHostToHeading matches exact ID, percent-encoded ID, and fallback heading text", () => {
    const doc = new MiniDoc();
    const root = doc.createElement("div");

    const h1 = doc.createElement("h2");
    h1.setAttribute("id", "实验结果");
    h1.textContent = "实验结果";
    root.appendChild(h1);

    const h2 = doc.createElement("h2");
    h2.setAttribute("id", "sec-2");
    h2.textContent = "Evaluation Metrics";
    root.appendChild(h2);

    const hitEncoded = scrollNotistHostToHeading(
      root as unknown as Element,
      encodeURIComponent("实验结果"),
    );
    expect(hitEncoded).toBe(h1 as unknown as Element);
    expect(h1.scrolledWith?.behavior).toBe("smooth");

    const hitByText = scrollNotistHostToHeading(
      root as unknown as Element,
      "nonexistent-id",
      { fallbackText: "Evaluation Metrics" },
    );
    expect(hitByText).toBe(h2 as unknown as Element);
    expect(h2.scrolledWith?.block).toBe("start");
  });

  test("marks only block math elements with .notist-doc-math-block and keeps custom block components left-aligned", () => {
    const doc = new MiniDoc();
    const root = doc.createElement("div");

    const timeRange = doc.createElement("notist-video-abcd1234-time-range");
    timeRange.setAttribute("notist-content", "block");
    root.appendChild(timeRange);

    const typstMath = doc.createElement("notist-typst-93fe1f7d-math");
    typstMath.setAttribute("notist-content", "block");
    root.appendChild(typstMath);

    const inlineMath = doc.createElement("notist-typst-93fe1f7d-math");
    inlineMath.setAttribute("notist-content", "inline");
    root.appendChild(inlineMath);

    const katexWrap = doc.createElement("div");
    katexWrap.setAttribute("notist-content", "block");
    const katexDisplay = doc.createElement("span");
    katexDisplay.className = "katex-display";
    katexWrap.appendChild(katexDisplay);
    root.appendChild(katexWrap);

    expect(isNotistMathBlockElement(timeRange as unknown as Element)).toBe(
      false,
    );
    expect(isNotistMathBlockElement(typstMath as unknown as Element)).toBe(
      true,
    );
    expect(isNotistMathBlockElement(katexWrap as unknown as Element)).toBe(
      true,
    );

    const cleanup = enhanceNotistDom(root as unknown as HTMLElement, {
      vaultRoot: "/vault",
      enableCodePathRefs: false,
    });

    expect(timeRange.classList.contains("notist-doc-math-block")).toBe(false);
    expect(typstMath.classList.contains("notist-doc-math-block")).toBe(true);
    expect(katexWrap.classList.contains("notist-doc-math-block")).toBe(true);
    expect(inlineMath.classList.contains("notist-doc-math-block")).toBe(false);

    cleanup();

    const css = readFileSync(
      resolve(import.meta.dir, "../styles/notist-document.css"),
      "utf8",
    );
    const blockRule =
      /\.notist-doc-prose\s+\[notist-content="block"\]\s*\{([^}]*)\}/.exec(css);
    expect(blockRule?.[1]).toContain("text-align: left;");
    expect(blockRule?.[1]).not.toContain("text-align: center;");

    const mathRule =
      /\.notist-doc-prose\s+\[notist-content="block"\]\.notist-doc-math-block[\s\S]*?\{([^}]*)\}/.exec(
        css,
      );
    expect(mathRule?.[1]).toContain("text-align: center;");

    const katexRule = /\.notist-doc-prose\s+\.katex-display\s*\{([^}]*)\}/.exec(
      css,
    );
    expect(katexRule?.[1]).toContain("text-align: center;");
  });

  test("enhanceNotistDom replaces errored <video> with Missing video fallback and cleans up listeners", () => {
    const doc = new MiniDoc();
    const root = doc.createElement("div");
    const p = doc.createElement("p");
    const video = doc.createElement("video");
    video.setAttribute("src", "/api/files/clips/missing.mp4");
    video.setAttribute("aria-label", "Missing clip");
    video.setAttribute("data-notist-line", "12");
    p.appendChild(video);
    root.appendChild(p);

    const cleanup = enhanceNotistDom(root as unknown as HTMLElement, {
      vaultRoot: "/vault",
      enableCodePathRefs: false,
    });

    video.emit("error");
    expect(p.querySelector("video")).toBeNull();
    const fallback = p.querySelector(".notist-doc-media-fallback");
    expect(fallback).not.toBeNull();
    expect(fallback!.textContent).toBe(
      "Missing video: Missing clip (/api/files/clips/missing.mp4)",
    );
    expect(fallback!.getAttribute("data-notist-line")).toBe("12");

    cleanup();
    expect(video.listeners.get("error")?.length ?? 0).toBe(0);
  });

  test("enhanceNotistDom upgrades audio <img> to <audio>, attaches Missing audio fallback, and cleans up listeners", () => {
    const doc = new MiniDoc();
    const root = doc.createElement("div");
    const p1 = doc.createElement("p");
    const audioImg = doc.createElement("img");
    audioImg.setAttribute("src", "/api/files/audio/take1.wav?v=1");
    audioImg.setAttribute("alt", "Vocal take");
    audioImg.setAttribute("data-notist-line", "7");
    p1.appendChild(audioImg);

    const p2 = doc.createElement("p");
    const nativeAudio = doc.createElement("audio");
    nativeAudio.setAttribute("src", "/api/files/audio/missing.mp3");
    nativeAudio.setAttribute("aria-label", "Missing track");
    nativeAudio.setAttribute("data-notist-line", "9");
    p2.appendChild(nativeAudio);

    root.appendChild(p1);
    root.appendChild(p2);

    const cleanup = enhanceNotistDom(root as unknown as HTMLElement, {
      vaultRoot: "/vault",
      enableCodePathRefs: false,
    });

    // Audio <img> was upgraded to <audio controls preload="metadata">
    expect(p1.querySelector("img")).toBeNull();
    const upgraded = p1.querySelector("audio");
    expect(upgraded).not.toBeNull();
    expect(upgraded!.getAttribute("src")).toBe(
      "/api/files/audio/take1.wav?v=1",
    );
    expect(upgraded!.getAttribute("preload")).toBe("metadata");
    expect(upgraded!.getAttribute("aria-label")).toBe("Vocal take");
    expect(upgraded!.getAttribute("data-notist-line")).toBe("7");

    // Trigger error on native <audio> -> Missing audio fallback preserving source map
    nativeAudio.emit("error");
    expect(p2.querySelector("audio")).toBeNull();
    const fallback = p2.querySelector(".notist-doc-media-fallback");
    expect(fallback).not.toBeNull();
    expect(fallback!.textContent).toBe(
      "Missing audio: Missing track (/api/files/audio/missing.mp3)",
    );
    expect(fallback!.getAttribute("data-notist-line")).toBe("9");

    // Trigger error on upgraded <audio> -> strips ?v= from Missing audio label
    upgraded!.emit("error");
    const fallback1 = p1.querySelector(".notist-doc-media-fallback");
    expect(fallback1).not.toBeNull();
    expect(fallback1!.textContent).toBe(
      "Missing audio: Vocal take (/api/files/audio/take1.wav)",
    );

    cleanup();
    expect(nativeAudio.listeners.get("error")?.length ?? 0).toBe(0);
    expect(upgraded!.listeners.get("error")?.length ?? 0).toBe(0);
  });
});
