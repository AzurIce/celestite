import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { EditorView } from "@codemirror/view";
import type { NoteDocument } from "../../types";
import { createEditorResolver } from "../../workbench/resolver";
import type { EditorProviderDefinition } from "../../workbench/types";
import {
  buildAudioMetaSummary,
  buildAudioStatusItems,
  computeClampedAudioRestoreTime,
  getAudioFormatLabel,
} from "../audioModel";
import {
  AUDIO_EXTENSIONS,
  isAudioPath,
  isBinaryMediaFile,
  isVideoPath,
} from "../extensions";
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

  set className(value: string) {
    this.classList.setFromString(value);
  }

  get innerHTML(): string {
    return this._innerHTML;
  }

  set innerHTML(html: string) {
    this._innerHTML = html;
    this.children.length = 0;
    const tagRe = /<(video|audio|img|source|p)\b([^>]*)\/?>/gi;
    let match: RegExpExecArray | null;
    while ((match = tagRe.exec(html)) !== null) {
      const child = this.ownerDocument.createElement(match[1]!);
      const attrStr = match[2] ?? "";
      const attrRe = /([a-zA-Z0-9_-]+)(?:="([^"]*)")?/g;
      let am: RegExpExecArray | null;
      while ((am = attrRe.exec(attrStr)) !== null) {
        child.setAttribute(am[1]!, am[2] ?? "");
      }
      this.appendChild(child);
    }
  }

  setAttribute(name: string, value: string): void {
    this.attrs.set(name, value);
    if (name === "class") this.classList.setFromString(value);
    if (name === "src") this.src = value;
    if (name === "alt") this.alt = value;
    if (name === "title") this.title = value;
    if (name === "controls") this.controls = true;
    if (name === "preload") this.preload = value;
  }

  getAttribute(name: string): string | null {
    if (name === "class") return this.className;
    if (name === "src") return this.attrs.get("src") ?? (this.src || null);
    return this.attrs.get(name) ?? null;
  }

  hasAttribute(name: string): boolean {
    if (name === "src") return this.attrs.has("src") || Boolean(this.src);
    return this.attrs.has(name);
  }

  appendChild<T extends FakeElement>(child: T): T {
    if (child.parentNode) {
      child.remove();
    }
    child.parentNode = this;
    this.children.push(child);
    return child;
  }

  replaceChild<T extends FakeElement>(
    newChild: T,
    oldChild: FakeElement,
  ): FakeElement {
    const idx = this.children.indexOf(oldChild);
    if (idx === -1) return oldChild;
    if (newChild.parentNode) newChild.remove();
    newChild.parentNode = this;
    oldChild.parentNode = null;
    this.children[idx] = newChild;
    return oldChild;
  }

  remove(): void {
    if (!this.parentNode) return;
    const idx = this.parentNode.children.indexOf(this);
    if (idx >= 0) this.parentNode.children.splice(idx, 1);
    this.parentNode = null;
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

  dispatchEvent(event: FakeEvent): void {
    if (!event.target) event.target = this;
    for (const node of this.ancestorChain()) {
      for (const fn of [...(node.listeners.get(event.type) ?? [])]) {
        fn(event);
      }
      if (event.propagationStopped) break;
    }
  }

  ancestorChain(): FakeElement[] {
    const chain: FakeElement[] = [];
    let cur: FakeElement | null = this;
    while (cur) {
      chain.push(cur);
      cur = cur.parentNode;
    }
    return chain;
  }

  matches(selector: string): boolean {
    return selector
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
      .some((part) => this.matchesSingle(part));
  }

  private matchesSingle(part: string): boolean {
    if (part.startsWith(".")) {
      return this.classList.contains(part.slice(1));
    }
    const attrEq = /^\[([^=\]]+)='([^']*)'\]$/.exec(part);
    if (attrEq) {
      return this.getAttribute(attrEq[1]!) === attrEq[2];
    }
    const attrPresence = /^\[([^\]]+)\]$/.exec(part);
    if (attrPresence) {
      return this.attrs.has(attrPresence[1]!);
    }
    return this.tagName.toLowerCase() === part.toLowerCase();
  }

  closest(selector: string): FakeElement | null {
    for (const node of this.ancestorChain()) {
      if (node.matches(selector)) return node;
    }
    return null;
  }

  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  querySelectorAll(selector: string): FakeElement[] {
    const out: FakeElement[] = [];
    const walk = (el: FakeElement) => {
      for (const child of el.children) {
        if (child.matches(selector)) out.push(child);
        walk(child);
      }
    };
    walk(this);
    return out;
  }

  getBoundingClientRect() {
    return { top: 0, left: 0, right: 480, bottom: 48, width: 480, height: 48 };
  }
}

class FakeDocument {
  createElement(tag: string): FakeElement {
    return new FakeElement(tag, this);
  }
}

const origDocument = globalThis.document;
const origWindow = globalThis.window;
const origHTMLElement = globalThis.HTMLElement;

function installFakeDom(): FakeDocument {
  const doc = new FakeDocument();
  (globalThis as unknown as { document: FakeDocument }).document = doc;
  (globalThis as unknown as { HTMLElement: typeof FakeElement }).HTMLElement =
    FakeElement;
  (
    globalThis as unknown as {
      window: {
        setTimeout: typeof setTimeout;
        clearTimeout: typeof clearTimeout;
        requestAnimationFrame: (cb: () => void) => number;
      };
    }
  ).window = {
    setTimeout,
    clearTimeout,
    requestAnimationFrame: (cb) => {
      cb();
      return 1;
    },
  };
  return doc;
}

afterEach(() => {
  (globalThis as unknown as { document: typeof origDocument }).document =
    origDocument;
  (globalThis as unknown as { window: typeof origWindow }).window = origWindow;
  (
    globalThis as unknown as { HTMLElement: typeof origHTMLElement }
  ).HTMLElement = origHTMLElement;
});

function createMockEditorView() {
  const dispatches: unknown[] = [];
  let focused = 0;
  const view = {
    posAtDOM: () => 42,
    dispatch: (spec: unknown) => {
      dispatches.push(spec);
    },
    focus: () => {
      focused += 1;
    },
    contentDOM: {
      focus: () => {
        focused += 1;
      },
    },
    scrollDOM: {
      getBoundingClientRect: () => ({ top: 0 }),
    },
  } as unknown as EditorView;
  return { view, dispatches, getFocused: () => focused };
}

describe("isAudioPath & audio registry", () => {
  test("recognizes all supported audio extensions case-insensitively with queries, fragments, angle brackets, and URLs", () => {
    for (const ext of AUDIO_EXTENSIONS) {
      expect(isAudioPath(`audio/take.${ext}`)).toBe(true);
      expect(isAudioPath(`audio/TAKE.${ext.toUpperCase()}`)).toBe(true);
      expect(isAudioPath(`<audio/my stem.${ext}>`)).toBe(true);
      expect(isAudioPath(`audio/take.${ext}?v=3&raw=1`)).toBe(true);
      expect(isAudioPath(`audio/take.${ext}#t=1.5`)).toBe(true);
      expect(isAudioPath(`https://cdn.example.com/a/b.${ext}?sig=1#t=2`)).toBe(
        true,
      );
      expect(isAudioPath(`celestite-file://workspace/audio/a.${ext}`)).toBe(
        true,
      );
      expect(isBinaryMediaFile(`stem.${ext}`)).toBe(true);
      expect(isVideoPath(`audio/take.${ext}`)).toBe(false);
    }
  });

  test("rejects non-audio paths, video/image paths, empty strings, and host-only URLs", () => {
    expect(isAudioPath("")).toBe(false);
    expect(isAudioPath("   ")).toBe(false);
    expect(isAudioPath("cover.png")).toBe(false);
    expect(isAudioPath("clip.mp4")).toBe(false);
    expect(isAudioPath("clip.ogv")).toBe(false);
    expect(isAudioPath("notes/audio.md")).toBe(false);
    expect(isAudioPath("https://example.wav")).toBe(false);
    expect(isAudioPath("javascript:alert(1).wav")).toBe(true);
  });

  test("resolves audio files to AudioViewer provider with loadsText: false and excludes plain-text fallback", () => {
    const providers: EditorProviderDefinition[] = [
      {
        id: "audio",
        label: "Audio",
        role: "default",
        loadsText: false,
        extensions: AUDIO_EXTENSIONS,
        render: () => null,
      },
      {
        id: "plain-text",
        label: "Plain text",
        role: "fallback",
        canOpen: (doc) => !isBinaryMediaFile(doc.name),
        render: () => null,
      },
    ];
    const resolver = createEditorResolver(providers);
    const makeDoc = (name: string): NoteDocument => ({
      id: `audio/${name}`,
      name,
      folder: "audio",
      loaded: false,
      savedContent: "",
      content: "",
    });

    for (const ext of AUDIO_EXTENSIONS) {
      const doc = makeDoc(`stem.${ext.toUpperCase()}`);
      const defaultProvider = resolver.resolveDefault(doc);
      expect(defaultProvider?.id).toBe("audio");
      expect(defaultProvider?.loadsText).toBe(false);
      expect(resolver.getAvailableEditors(doc).map((p) => p.id)).toEqual([
        "audio",
      ]);
    }
    const txtDoc = makeDoc("notes.txt");
    expect(resolver.resolveDefault(txtDoc)?.id).toBe("plain-text");

    // Verify editors/index.tsx registers AudioViewer with AUDIO_EXTENSIONS & loadsText: false
    const indexSrc = readFileSync(
      resolve(import.meta.dir, "../index.tsx"),
      "utf8",
    );
    expect(indexSrc).toContain('id: "audio"');
    expect(indexSrc).toContain("extensions: AUDIO_EXTENSIONS");
    expect(indexSrc).toContain("<AudioViewer ctx={ctx} />");
  });

  test("AudioViewer metadata helpers format format badge, duration, file size, and clamped restore time", () => {
    expect(getAudioFormatLabel("audio/stem.wav")).toBe("WAV");
    expect(getAudioFormatLabel("audio/voice.OPUS")).toBe("OPUS");
    expect(getAudioFormatLabel("untitled")).toBe("AUDIO");

    const items = buildAudioStatusItems({
      format: "WAV",
      duration: 95.4,
      fileSize: 132_400,
    });
    expect(items).toEqual([
      { id: "format", label: "WAV" },
      { id: "duration", label: "1:35" },
      { id: "size", label: "129.3 KB" },
    ]);
    expect(
      buildAudioMetaSummary({
        format: "FLAC",
        duration: 3.5,
        fileSize: 2048,
      }),
    ).toBe("FLAC · 0:03 · 2.0 KB");
    expect(computeClampedAudioRestoreTime(5.0, 3.5)).toBeCloseTo(3.45, 2);
    expect(computeClampedAudioRestoreTime(1.2, 3.5)).toBeCloseTo(1.2, 2);
    expect(computeClampedAudioRestoreTime(0, 3.5)).toBeNull();
  });
});

describe("tablePreview & MarkdownImageWidget audio embedding", () => {
  test("createMarkdownImageElement renders <audio controls preload=metadata> and handles Missing audio error fallback", () => {
    installFakeDom();
    const wrap = createMarkdownImageElement(
      "./audio/stem.wav",
      "Bass stem",
      "Master bus",
      "notes/mix.md",
      "cm-md-audio",
    ) as unknown as FakeElement;

    expect(wrap.classList.contains("cm-md-img-wrap")).toBe(true);
    expect(wrap.classList.contains("cm-md-audio-wrap")).toBe(true);
    const audio = wrap.querySelector("audio");
    expect(audio).not.toBeNull();
    expect(audio!.controls).toBe(true);
    expect(audio!.preload).toBe("metadata");
    expect(audio!.src).toBe(
      resolveMarkdownAssetUrl("notes/mix.md", "./audio/stem.wav")!,
    );
    expect(audio!.getAttribute("aria-label")).toBe("Bass stem");
    expect(audio!.title).toBe("Master bus");

    audio!.dispatchEvent(new FakeEvent("error", audio));
    expect(wrap.querySelector("audio")).toBeNull();
    expect(wrap.classList.contains("cm-md-audio-wrap")).toBe(false);
    const fallback = wrap.querySelector(".cm-md-img-fallback");
    expect(fallback).not.toBeNull();
    expect(fallback!.textContent).toBe(
      "Missing audio: Bass stem (./audio/stem.wav)",
    );
  });

  test("createMarkdownImageElement shows [Audio: ...] fallback for unresolvable URLs", () => {
    installFakeDom();
    const wrap = createMarkdownImageElement(
      "javascript:alert(1).wav",
      "Bad audio",
      null,
      "notes/mix.md",
      "cm-md-audio",
    ) as unknown as FakeElement;
    expect(wrap.querySelector("audio")).toBeNull();
    expect(wrap.querySelector(".cm-md-img-fallback")?.textContent).toBe(
      "[Audio: Bad audio]",
    );
  });

  test("MarkdownImageWidget ignores clicks on <audio> and enters source mode only via </> button or wrapper", () => {
    installFakeDom();
    const { view, dispatches, getFocused } = createMockEditorView();
    const widget = new MarkdownImageWidget(
      "./audio/take1.wav",
      "Take 1",
      null,
      "notes/mix.md",
    );
    const dom = widget.toDOM(view) as unknown as FakeElement;

    expect(
      widget.ignoreEvent(new FakeEvent("mousedown") as unknown as Event),
    ).toBe(true);
    expect(dom.classList.contains("cm-md-audio-wrap")).toBe(true);
    const audio = dom.querySelector("audio");
    const sourceBtn = dom.querySelector(".cm-md-media-action");
    expect(audio).not.toBeNull();
    expect(sourceBtn).not.toBeNull();

    // Clicking/dragging directly on <audio> must NOT enter source mode
    const audioDown = new FakeEvent("mousedown", audio);
    audio!.dispatchEvent(audioDown);
    expect(dispatches).toHaveLength(0);
    expect(getFocused()).toBe(0);

    // Clicking the </> button enters source mode cleanly
    const btnClick = new FakeEvent("click", sourceBtn);
    sourceBtn!.dispatchEvent(btnClick);
    expect(dispatches).toHaveLength(1);
    expect(getFocused()).toBe(1);
  });
});

describe("notistPreview audio widget interaction, img upgrade & error fallback", () => {
  test("eventTargetsInteractiveControl recognizes audio elements", () => {
    installFakeDom();
    const audio = document.createElement("audio") as unknown as FakeElement;
    expect(
      eventTargetsInteractiveControl(
        new FakeEvent("mousedown", audio) as unknown as Event,
      ),
    ).toBe(true);
  });

  test("inline NotistHtmlWidget upgrades audio <img> to <audio>, marks cm-notist-inline-audio, protects playback clicks, and falls back on error", () => {
    installFakeDom();
    const { view, dispatches, getFocused } = createMockEditorView();
    const widget = new NotistHtmlWidget(
      1,
      "image",
      '<img src="/api/files/audio/demo.wav" alt="Demo tone" />',
      false,
      new Map(),
    );

    expect(
      widget.ignoreEvent(new FakeEvent("mousedown") as unknown as Event),
    ).toBe(true);

    const dom = widget.toDOM(view) as unknown as FakeElement;
    expect(dom.classList.contains("cm-notist-inline-media")).toBe(true);
    expect(dom.classList.contains("cm-notist-inline-audio")).toBe(true);
    const audio = dom.querySelector("audio");
    const sourceBtn = dom.querySelector(".cm-notist-block-action");
    expect(audio).not.toBeNull();
    expect(sourceBtn).not.toBeNull();
    expect(audio!.getAttribute("aria-label")).toBe("Demo tone");

    // Clicking <audio> does not enter source mode
    audio!.dispatchEvent(new FakeEvent("mousedown", audio));
    expect(dispatches).toHaveLength(0);
    expect(getFocused()).toBe(0);

    // Clicking </> enters source mode
    sourceBtn!.dispatchEvent(new FakeEvent("click", sourceBtn));
    expect(dispatches).toHaveLength(1);
    expect(getFocused()).toBe(1);

    // Error on <audio> replaces with Missing audio notice and cleans up toolbar
    audio!.dispatchEvent(new FakeEvent("error", audio));
    expect(dom.querySelector("audio")).toBeNull();
    expect(dom.classList.contains("cm-notist-inline-media")).toBe(false);
    expect(dom.classList.contains("cm-notist-inline-audio")).toBe(false);
    expect(dom.querySelector(".cm-notist-media-fallback")?.textContent).toBe(
      "Missing audio: Demo tone (/api/files/audio/demo.wav)",
    );
  });

  test("block NotistHtmlWidget with <audio> marks cm-notist-block-audio so toolbar never covers audio controls", () => {
    installFakeDom();
    const { view } = createMockEditorView();
    const widget = new NotistHtmlWidget(
      2,
      "notist-block-expr",
      '<audio controls preload="metadata" src="/api/files/audio/take.mp3"></audio>',
      true,
      new Map(),
    );
    const wrap = widget.toDOM(view) as unknown as FakeElement;
    const blockWidget = wrap.querySelector(".cm-notist-block-widget");
    expect(blockWidget).not.toBeNull();
    expect(blockWidget!.classList.contains("cm-notist-block-audio")).toBe(true);
    widget.destroy(wrap as unknown as HTMLElement);
  });
});
