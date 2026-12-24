import { describe, expect, test } from "bun:test";
import {
  enhanceNotistDom,
  hasNotistErrorMarkup,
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

  addEventListener(): void {}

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
    if (s.startsWith('[id="') && s.endsWith('"]')) {
      const want = s.slice(5, -2).replace(/\\"/g, '"').replace(/\\\\/g, "\\");
      return this.getAttribute("id") === want;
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
});
