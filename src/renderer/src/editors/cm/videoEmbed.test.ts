import { afterEach, describe, expect, test } from "bun:test";
import type { EditorView } from "@codemirror/view";
import { isVideoPath, VIDEO_EXTENSIONS } from "../extensions";
import { resolveMarkdownAssetUrl } from "../media";
import { MarkdownImageWidget } from "./markdownPreview";
import {
  eventTargetsInteractiveControl,
  NotistHtmlWidget,
} from "./notistPreview";
import { createMarkdownImageElement } from "./tablePreview";

type Listener = (event: FakeEvent) => void;

class FakeClassList {
  private readonly set = new Set<string>();
  constructor(initial = "") {
    this.setFromString(initial);
  }
  setFromString(value: string): void {
    this.set.clear();
    for (const cls of value.split(/\s+/).filter(Boolean)) {
      this.set.add(cls);
    }
  }
  toString(): string {
    return Array.from(this.set).join(" ");
  }
  add(...tokens: string[]): void {
    for (const t of tokens) this.set.add(t);
  }
  remove(...tokens: string[]): void {
    for (const t of tokens) this.set.delete(t);
  }
  contains(token: string): boolean {
    return this.set.has(token);
  }
}

class FakeEvent {
  defaultPrevented = false;
  propagationStopped = false;
  target: FakeElement | null;
  private readonly path: FakeElement[];

  constructor(
    readonly type: string,
    target: FakeElement | null = null,
    path?: FakeElement[],
  ) {
    this.target = target;
    this.path = path ?? (target ? target.ancestorChain() : []);
  }

  preventDefault(): void {
    this.defaultPrevented = true;
  }

  stopPropagation(): void {
    this.propagationStopped = true;
  }

  composedPath(): FakeElement[] {
    return this.path;
  }
}

class FakeElement {
  readonly nodeType = 1;
  readonly tagName: string;
  readonly attrs = new Map<string, string>();
  readonly children: FakeElement[] = [];
  readonly classList = new FakeClassList();
  readonly style = {
    minHeight: "",
    setProperty() {},
    removeProperty() {},
  };
  parentNode: FakeElement | null = null;
  textContent = "";
  src = "";
  alt = "";
  title = "";
  controls = false;
  preload = "";
  playsInline = false;
  loading = "";
  decoding = "";
  type = "";
  isConnected = true;
  private _innerHTML = "";
  private readonly listeners = new Map<string, Listener[]>();

  constructor(
    tag: string,
    readonly ownerDocument: FakeDocument,
  ) {
    this.tagName = tag.toUpperCase();
  }

  get className(): string {
    return this.classList.toString();
  }

  set className(val: string) {
    this.classList.setFromString(val);
  }

  get parentElement(): FakeElement | null {
    return this.parentNode;
  }

  get firstElementChild(): FakeElement | null {
    return this.children[0] ?? null;
  }

  get innerHTML(): string {
    return this._innerHTML;
  }

  set innerHTML(html: string) {
    this._innerHTML = html;
    this.children.length = 0;
    // Lightweight parser for simple test snippets like <video ...></video>, <audio ...>, <img ...>
    const tagRe = /<(video|audio|img|source|span|a)\b([^>]*)>/gi;
    let match: RegExpExecArray | null;
    while ((match = tagRe.exec(html)) !== null) {
      const tag = match[1]!.toLowerCase();
      const rawAttrs = match[2] ?? "";
      const child = this.ownerDocument.createElement(tag);
      const attrRe = /([a-zA-Z0-9_-]+)(?:="([^"]*)")?/g;
      let aMatch: RegExpExecArray | null;
      while ((aMatch = attrRe.exec(rawAttrs)) !== null) {
        const name = aMatch[1]!;
        const value = aMatch[2] ?? "";
        child.setAttribute(name, value);
        if (name === "src") child.src = value;
        if (name === "controls") child.controls = true;
        if (name === "playsinline") child.playsInline = true;
        if (name === "preload") child.preload = value;
      }
      this.appendChild(child);
    }
  }

  ancestorChain(): FakeElement[] {
    const out: FakeElement[] = [];
    let cur: FakeElement | null = this;
    while (cur) {
      out.push(cur);
      cur = cur.parentNode;
    }
    return out;
  }

  setAttribute(name: string, value: string): void {
    if (name === "class") {
      this.className = value;
      return;
    }
    this.attrs.set(name, value);
    if (name === "src") this.src = value;
    if (name === "title") this.title = value;
  }

  getAttribute(name: string): string | null {
    if (name === "class") return this.className || null;
    if (name === "src") return this.attrs.get("src") ?? (this.src || null);
    if (name === "title") {
      return this.attrs.get("title") ?? (this.title || null);
    }
    return this.attrs.get(name) ?? null;
  }

  hasAttribute(name: string): boolean {
    return this.getAttribute(name) !== null;
  }

  appendChild<T extends FakeElement>(child: T): T {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.children.push(child);
    return child;
  }

  removeChild(child: FakeElement): void {
    const idx = this.children.indexOf(child);
    if (idx >= 0) this.children.splice(idx, 1);
    child.parentNode = null;
  }

  replaceChild(next: FakeElement, old: FakeElement): void {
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

  addEventListener(type: string, fn: Listener): void {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }

  removeEventListener(type: string, fn: Listener): void {
    const list = this.listeners.get(type);
    if (!list) return;
    const idx = list.indexOf(fn);
    if (idx >= 0) list.splice(idx, 1);
  }

  dispatchEvent(event: FakeEvent): boolean {
    if (!event.target) event.target = this;
    const chain = this.ancestorChain();
    for (const el of chain) {
      const list = el.listeners.get(event.type);
      if (list) {
        for (const fn of [...list]) {
          fn(event);
        }
      }
      if (event.propagationStopped) break;
    }
    return !event.defaultPrevented;
  }

  matches(selector: string): boolean {
    const parts = selector
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    return parts.some((part) => {
      if (part.startsWith(".")) {
        return this.classList.contains(part.slice(1));
      }
      const attrEq = /^\[([a-z0-9_-]+)=['"]([^'"]*)['"]\]$/i.exec(part);
      if (attrEq) {
        return this.getAttribute(attrEq[1]!) === attrEq[2]!;
      }
      const attrOnly = /^\[([a-z0-9_-]+)\]$/i.exec(part);
      if (attrOnly) {
        return this.hasAttribute(attrOnly[1]!);
      }
      return this.tagName.toLowerCase() === part.toLowerCase();
    });
  }

  closest(selector: string): FakeElement | null {
    let cur: FakeElement | null = this;
    while (cur) {
      if (cur.matches(selector)) return cur;
      cur = cur.parentNode;
    }
    return null;
  }

  querySelectorAll(selector: string): FakeElement[] {
    const out: FakeElement[] = [];
    const walk = (node: FakeElement) => {
      for (const child of node.children) {
        if (child.matches(selector)) out.push(child);
        walk(child);
      }
    };
    walk(this);
    return out;
  }

  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  getBoundingClientRect() {
    return {
      top: 0,
      left: 0,
      right: 320,
      bottom: 180,
      width: 320,
      height: 180,
    };
  }
}

class FakeDocument {
  createElement(tag: string): FakeElement {
    return new FakeElement(tag, this);
  }
}

function installFakeDom() {
  const origDoc = (globalThis as Record<string, unknown>).document;
  const origWin = (globalThis as Record<string, unknown>).window;
  const fakeDoc = new FakeDocument();
  (globalThis as Record<string, unknown>).document = fakeDoc;
  (globalThis as Record<string, unknown>).window = {
    setTimeout: () => 1,
    clearTimeout: () => {},
    requestAnimationFrame: () => 1,
  };
  return () => {
    if (origDoc === undefined) {
      delete (globalThis as Record<string, unknown>).document;
    } else {
      (globalThis as Record<string, unknown>).document = origDoc;
    }
    if (origWin === undefined) {
      delete (globalThis as Record<string, unknown>).window;
    } else {
      (globalThis as Record<string, unknown>).window = origWin;
    }
  };
}

function createFakeView() {
  const dispatches: unknown[] = [];
  let focusCalls = 0;
  const view = {
    posAtDOM: () => 42,
    dispatch: (spec: unknown) => {
      dispatches.push(spec);
    },
    focus: () => {
      focusCalls += 1;
    },
    contentDOM: {
      focus: () => {
        focusCalls += 1;
      },
    },
    scrollDOM: {
      getBoundingClientRect: () => ({
        top: 0,
        left: 0,
        width: 800,
        height: 600,
      }),
    },
  } as unknown as EditorView;
  return {
    view,
    dispatches,
    getFocusCalls: () => focusCalls,
  };
}

describe("isVideoPath", () => {
  test("matches all VIDEO_EXTENSIONS case-insensitively and strips query/hash/angle brackets", () => {
    for (const ext of VIDEO_EXTENSIONS) {
      expect(isVideoPath(`clips/demo.${ext}`)).toBe(true);
      expect(isVideoPath(`clips/DEMO.${ext.toUpperCase()}`)).toBe(true);
    }

    expect(isVideoPath("./video/act01.MP4?v=2#t=10.5")).toBe(true);
    expect(isVideoPath("<clips/my demo.WebM?token=abc#start>")).toBe(true);
    expect(isVideoPath("https://cdn.example.com/media/clip.m4v?dl=1")).toBe(
      true,
    );
    expect(isVideoPath("http://127.0.0.1:8080/a/b/demo.ogv#t=3")).toBe(true);

    expect(isVideoPath("images/photo.png")).toBe(false);
    expect(isVideoPath("images/photo.jpg?format=mp4")).toBe(false);
    expect(isVideoPath("https://example.mov")).toBe(false);
    expect(isVideoPath("clips/demo.mp4/")).toBe(false);
    expect(isVideoPath("")).toBe(false);
    expect(isVideoPath("   ")).toBe(false);
  });
});

describe("tablePreview & MarkdownImageWidget video embedding", () => {
  let restoreDom: (() => void) | null = null;

  afterEach(() => {
    restoreDom?.();
    restoreDom = null;
  });

  test("createMarkdownImageElement renders <video> with controls/preload/playsinline and Missing video fallback on error", () => {
    restoreDom = installFakeDom();

    const wrap = createMarkdownImageElement(
      "video/act01.mp4",
      "Opening clip",
      "Act 01",
      "notes/demo.md",
      "cm-md-video",
    ) as unknown as FakeElement;

    expect(wrap.classList.contains("cm-md-video-wrap")).toBe(true);
    const video = wrap.querySelector("video");
    expect(video).not.toBeNull();
    expect(video!.controls).toBe(true);
    expect(video!.preload).toBe("metadata");
    expect(video!.playsInline).toBe(true);
    expect(video!.getAttribute("playsinline")).toBe("");
    expect(video!.src).toBe(
      resolveMarkdownAssetUrl("notes/demo.md", "video/act01.mp4")!,
    );
    expect(video!.src).toEndWith("/notes/video/act01.mp4");
    expect(video!.getAttribute("aria-label")).toBe("Opening clip");
    expect(video!.title).toBe("Act 01");

    // Simulate load failure -> replaces <video> with dashed Missing video fallback
    video!.dispatchEvent(new FakeEvent("error", video));
    expect(wrap.querySelector("video")).toBeNull();
    const fallback = wrap.querySelector(".cm-md-img-fallback");
    expect(fallback).not.toBeNull();
    expect(fallback!.textContent).toBe(
      "Missing video: Opening clip (video/act01.mp4)",
    );

    // Unresolved/unsafe URL shows [Video: ...] placeholder
    const badWrap = createMarkdownImageElement(
      "javascript:evil.mp4",
      "",
      null,
      "notes/demo.md",
      "cm-md-video",
    ) as unknown as FakeElement;
    expect(badWrap.querySelector("video")).toBeNull();
    expect(badWrap.querySelector(".cm-md-img-fallback")?.textContent).toBe(
      "[Video: javascript:evil.mp4]",
    );
  });

  test("MarkdownImageWidget ignores clicks on <video> and enters source mode only via </> button or non-video click", () => {
    restoreDom = installFakeDom();
    const { view, dispatches, getFocusCalls } = createFakeView();

    const widget = new MarkdownImageWidget(
      "clips/demo.mp4",
      "Demo",
      null,
      "notes/test.md",
    );

    // Must ignore all CM6 events for video widgets so CM6 never kicks to source on mousedown
    expect(
      widget.ignoreEvent(new FakeEvent("mousedown") as unknown as Event),
    ).toBe(true);
    expect(widget.ignoreEvent(new FakeEvent("click") as unknown as Event)).toBe(
      true,
    );

    const dom = widget.toDOM(view) as unknown as FakeElement;
    const video = dom.querySelector("video")!;
    const sourceBtn = dom.querySelector(".cm-md-media-action")!;
    expect(video).not.toBeNull();
    expect(sourceBtn).not.toBeNull();

    // Clicking/dragging directly on <video> must NOT kick back to source
    const videoDown = new FakeEvent("mousedown", video);
    video.dispatchEvent(videoDown);
    expect(videoDown.defaultPrevented).toBe(false);
    expect(dispatches).toHaveLength(0);

    // Clicking the hover </> button enters Markdown source mode
    const btnClick = new FakeEvent("click", sourceBtn);
    sourceBtn.dispatchEvent(btnClick);
    expect(btnClick.defaultPrevented).toBe(true);
    expect(dispatches).toHaveLength(1);
    expect(getFocusCalls()).toBe(1);

    // After video error, clicking the Missing video fallback enters source mode cleanly
    video.dispatchEvent(new FakeEvent("error", video));
    expect(dom.querySelector(".cm-md-media-toolbar")).toBeNull();
    const fallback = dom.querySelector(".cm-md-img-fallback")!;
    const fallbackDown = new FakeEvent("mousedown", fallback);
    fallback.dispatchEvent(fallbackDown);
    expect(fallbackDown.defaultPrevented).toBe(true);
    expect(dispatches).toHaveLength(2);
  });

  test("MarkdownImageWidget preserves direct click-to-source for regular images", () => {
    restoreDom = installFakeDom();
    const { view, dispatches } = createFakeView();

    const imgWidget = new MarkdownImageWidget(
      "pics/cat.png",
      "Cat",
      null,
      "notes/test.md",
    );
    expect(
      imgWidget.ignoreEvent(new FakeEvent("mousedown") as unknown as Event),
    ).toBe(false);

    const dom = imgWidget.toDOM(view) as unknown as FakeElement;
    const img = dom.querySelector("img")!;
    expect(img).not.toBeNull();
    img.dispatchEvent(new FakeEvent("mousedown", img));
    expect(dispatches).toHaveLength(1);
  });
});

describe("notistPreview video widget interaction & error fallback", () => {
  let restoreDom: (() => void) | null = null;

  afterEach(() => {
    restoreDom?.();
    restoreDom = null;
  });

  test("eventTargetsInteractiveControl recognizes video and audio elements", () => {
    restoreDom = installFakeDom();
    const doc = (globalThis as unknown as { document: FakeDocument }).document;
    const wrap = doc.createElement("span");
    const video = doc.createElement("video");
    const audio = doc.createElement("audio");
    const plain = doc.createElement("span");
    wrap.appendChild(video);
    wrap.appendChild(audio);
    wrap.appendChild(plain);

    expect(
      eventTargetsInteractiveControl(
        new FakeEvent("mousedown", video) as unknown as Event,
      ),
    ).toBe(true);
    expect(
      eventTargetsInteractiveControl(
        new FakeEvent("mousedown", audio) as unknown as Event,
      ),
    ).toBe(true);
    expect(
      eventTargetsInteractiveControl(
        new FakeEvent("mousedown", plain) as unknown as Event,
      ),
    ).toBe(false);
  });

  test("inline NotistHtmlWidget with <video> blocks accidental source entry, exposes </> button, and handles error fallback", () => {
    restoreDom = installFakeDom();
    const { view, dispatches, getFocusCalls } = createFakeView();

    const widget = new NotistHtmlWidget(
      1,
      "image",
      '<video controls preload="metadata" playsinline src="/api/files/clips/demo.mp4" aria-label="Demo clip"></video>',
      false,
      new Map(),
    );

    expect(
      widget.ignoreEvent(new FakeEvent("mousedown") as unknown as Event),
    ).toBe(true);

    const dom = widget.toDOM(view) as unknown as FakeElement;
    expect(dom.classList.contains("cm-notist-inline-media")).toBe(true);

    const video = dom.querySelector("video")!;
    const sourceBtn = dom.querySelector(".cm-notist-block-action")!;
    expect(video).not.toBeNull();
    expect(sourceBtn).not.toBeNull();

    // Clicking <video> controls must NOT trigger enterInlineSourceMode
    const videoDown = new FakeEvent("mousedown", video);
    video.dispatchEvent(videoDown);
    expect(videoDown.defaultPrevented).toBe(false);
    expect(dispatches).toHaveLength(0);

    // Clicking </> button enters Notist source mode
    const btnClick = new FakeEvent("click", sourceBtn);
    sourceBtn.dispatchEvent(btnClick);
    expect(btnClick.defaultPrevented).toBe(true);
    expect(dispatches).toHaveLength(1);
    expect(getFocusCalls()).toBe(1);

    // Firing error on <video> renders dashed Missing video fallback and clears floating toolbar
    video.dispatchEvent(new FakeEvent("error", video));
    expect(dom.querySelector("video")).toBeNull();
    expect(dom.querySelector(".cm-notist-media-toolbar")).toBeNull();
    expect(dom.classList.contains("cm-notist-inline-media")).toBe(false);

    const fallback = dom.querySelector(".cm-notist-media-fallback")!;
    expect(fallback).not.toBeNull();
    expect(fallback.textContent).toBe(
      "Missing video: Demo clip (/api/files/clips/demo.mp4)",
    );

    // Clicking the fallback lets user edit the broken path
    fallback.dispatchEvent(new FakeEvent("mousedown", fallback));
    expect(dispatches).toHaveLength(2);
  });
});
