import { afterEach, describe, expect, it } from "bun:test";
import { createRoot, flush } from "solid-js";
import type { FileStatInfo, WorkspaceChangeEvent } from "../../../shared/ipc";
import {
  AssetHotReloadRegistry,
  extractWorkspaceAssetRelPath,
  stripAssetVersionParam,
  withAssetVersion,
  type AssetHotReloadTransportLike,
} from "./assetHotReload";
import { buildPrioritizedWatchedDirs } from "./externalSync";

type Listener = (event?: unknown) => void;

class MockDomElement {
  readonly nodeType = 1;
  readonly tagName: string;
  readonly attrs = new Map<string, string>();
  readonly children: MockDomElement[] = [];
  readonly style: { minHeight: string } = { minHeight: "" };
  parentNode: MockDomElement | null = null;
  isConnected = true;
  src = "";
  paused = true;
  ended = false;
  currentTime = 0;
  duration = 10;
  volume = 1;
  muted = false;
  playbackRate = 1;
  loadCalls = 0;
  playCalls = 0;
  rectHeight = 240;
  private readonly listeners = new Map<string, Listener[]>();

  constructor(tag: string) {
    this.tagName = tag.toUpperCase();
  }

  setAttribute(name: string, value: string): void {
    this.attrs.set(name, value);
    if (name === "src") this.src = value;
  }

  getAttribute(name: string): string | null {
    if (name === "src") return this.attrs.get("src") ?? (this.src || null);
    return this.attrs.get(name) ?? null;
  }

  hasAttribute(name: string): boolean {
    return this.getAttribute(name) !== null;
  }

  appendChild(child: MockDomElement): MockDomElement {
    child.parentNode = this;
    this.children.push(child);
    return child;
  }

  replaceChild(next: MockDomElement, old: MockDomElement): void {
    const idx = this.children.indexOf(old);
    if (idx >= 0) {
      old.parentNode = null;
      old.isConnected = false;
      next.parentNode = this;
      next.isConnected = true;
      this.children[idx] = next;
    }
  }

  querySelectorAll(selector: string): MockDomElement[] {
    const tags = new Set(
      selector
        .split(",")
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean),
    );
    const out: MockDomElement[] = [];
    const walk = (node: MockDomElement) => {
      for (const c of node.children) {
        if (tags.has(c.tagName.toLowerCase())) {
          out.push(c);
        }
        walk(c);
      }
    };
    walk(this);
    return out;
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

  emit(type: string): void {
    for (const fn of [...(this.listeners.get(type) ?? [])]) {
      fn();
    }
  }

  getBoundingClientRect() {
    return { height: this.rectHeight, width: 420 };
  }

  load(): void {
    this.loadCalls += 1;
  }

  play(): Promise<void> {
    this.playCalls += 1;
    this.paused = false;
    return Promise.resolve();
  }
}

class MockProbeImage {
  src = "";
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  private resolveDecode!: () => void;
  private rejectDecode!: (err?: unknown) => void;
  private readonly decodePromise: Promise<void>;

  constructor() {
    this.decodePromise = new Promise<void>((res, rej) => {
      this.resolveDecode = res;
      this.rejectDecode = rej;
    });
  }

  decode(): Promise<void> {
    return this.decodePromise;
  }

  succeed(): void {
    this.resolveDecode();
    this.onload?.();
  }

  fail(): void {
    this.rejectDecode(new Error("load failed"));
    this.onerror?.();
  }
}

function createHarness() {
  const stats = new Map<string, FileStatInfo>();
  const wsListeners = new Set<(event?: WorkspaceChangeEvent) => void>();
  const reconnectListeners = new Set<() => void>();
  const probes: MockProbeImage[] = [];

  const transport: AssetHotReloadTransportLike = {
    onWorkspaceChanged: (listener) => {
      wsListeners.add(listener);
      return () => wsListeners.delete(listener);
    },
    onReconnected: (listener) => {
      reconnectListeners.add(listener);
      return () => reconnectListeners.delete(listener);
    },
    statFile: async (relPath: string) => {
      const info = stats.get(relPath);
      if (!info) {
        const err = new Error(`ENOENT: ${relPath}`) as NodeJS.ErrnoException;
        err.code = "ENOENT";
        throw err;
      }
      return info;
    },
    assets: {
      workspaceFileUrl: (relPath: string) =>
        `celestite-file://workspace/${relPath
          .split("/")
          .map((s) => encodeURIComponent(s))
          .join("/")}`,
    },
  };

  let disposeRoot!: () => void;
  let registry!: AssetHotReloadRegistry;

  createRoot((dispose) => {
    disposeRoot = dispose;
    registry = new AssetHotReloadRegistry({
      getTransportFn: () => transport,
      createImage: () => {
        const img = new MockProbeImage();
        probes.push(img);
        return img as unknown as HTMLImageElement;
      },
      enableWindowListeners: false,
    });
  });

  const emitChange = (event?: WorkspaceChangeEvent) => {
    for (const fn of wsListeners) fn(event);
  };

  const emitReconnect = () => {
    for (const fn of reconnectListeners) fn();
  };

  return {
    stats,
    probes,
    registry,
    emitChange,
    emitReconnect,
    dispose: () => {
      registry.dispose();
      disposeRoot();
    },
  };
}

describe("assetHotReload URL helpers", () => {
  it("extracts workspace relative POSIX paths from electron & http asset URLs and ignores external/virtual URLs", () => {
    expect(
      extractWorkspaceAssetRelPath(
        "celestite-file://workspace/scopes/default/video/output/act01%20open.mp4?v=12#t=3.5",
      ),
    ).toBe("scopes/default/video/output/act01 open.mp4");

    expect(
      extractWorkspaceAssetRelPath(
        "/api/files/notes/%E6%96%87%E6%A1%88/pic.png?v=99",
      ),
    ).toBe("notes/文案/pic.png");

    expect(
      extractWorkspaceAssetRelPath(
        "https://vault.example.ts.net/api/files/video/output/demo.mp4#t=2",
      ),
    ).toBe("video/output/demo.mp4");

    // Virtual Notist package/rev mounts & external URLs return null
    expect(
      extractWorkspaceAssetRelPath(
        "celestite-file://workspace/_notist/pkgs/pkg/index.js",
      ),
    ).toBeNull();
    expect(
      extractWorkspaceAssetRelPath("https://cdn.example.com/clip.mp4"),
    ).toBeNull();
    expect(
      extractWorkspaceAssetRelPath("data:image/png;base64,abc"),
    ).toBeNull();
    expect(
      extractWorkspaceAssetRelPath("celestite-file://workspace/../secret.png"),
    ).toBeNull();
  });

  it("idempotently sets/strips ?v= while preserving #t= fragments and other query parameters", () => {
    const base = "celestite-file://workspace/video/output/demo.mp4#t=4.5";
    const v1 = withAssetVersion(base, "1000-2048");
    expect(v1).toBe(
      "celestite-file://workspace/video/output/demo.mp4?v=1000-2048#t=4.5",
    );

    const v2 = withAssetVersion(v1, "2000-4096");
    expect(v2).toBe(
      "celestite-file://workspace/video/output/demo.mp4?v=2000-4096#t=4.5",
    );

    const withOtherParam = withAssetVersion(
      "/api/files/img/a.png?foo=bar&v=1#top",
      "2",
    );
    expect(withOtherParam).toBe("/api/files/img/a.png?foo=bar&v=2#top");
    expect(stripAssetVersionParam(withOtherParam)).toBe(
      "/api/files/img/a.png?foo=bar#top",
    );
  });
});

describe("AssetHotReloadRegistry", () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    for (const fn of cleanups.splice(0)) fn();
  });

  it("tracks reference-counted asset directories and prioritizes them in buildPrioritizedWatchedDirs", () => {
    const h = createHarness();
    cleanups.push(h.dispose);

    const c1 = new MockDomElement("div");
    const v1 = new MockDomElement("video");
    v1.setAttribute(
      "src",
      "celestite-file://workspace/campaign/video/output/clip.mp4",
    );
    c1.appendChild(v1);

    const c2 = new MockDomElement("div");
    const v2 = new MockDomElement("video");
    v2.setAttribute(
      "src",
      "celestite-file://workspace/campaign/video/output/clip.mp4",
    );
    const img = new MockDomElement("img");
    img.setAttribute("src", "/api/files/campaign/assets/shot.png");
    c2.appendChild(v2);
    c2.appendChild(img);

    const unbind1 = h.registry.bindAssetContainer(c1 as unknown as HTMLElement);
    flush();
    expect(h.registry.referencedAssetDirs()).toEqual([
      "campaign",
      "campaign/video",
      "campaign/video/output",
    ]);

    const unbind2 = h.registry.bindAssetContainer(c2 as unknown as HTMLElement);
    flush();
    expect(h.registry.referencedAssetDirs()).toEqual([
      "campaign",
      "campaign/assets",
      "campaign/video",
      "campaign/video/output",
    ]);

    const prioritized = buildPrioritizedWatchedDirs({
      openDocPaths: ["campaign/doc.md"],
      referencedAssetDirs: h.registry.referencedAssetDirs(),
      activeScopePath: "scope/dir",
      expandedFolders: { z_folder: true },
    });
    expect(prioritized.indexOf("campaign/video/output")).toBeGreaterThan(
      prioritized.indexOf("campaign"),
    );
    expect(prioritized.indexOf("campaign/video/output")).toBeLessThan(
      prioritized.indexOf("z_folder"),
    );

    // Unbinding c2 drops campaign/assets but keeps campaign/video/output (still held by c1)
    unbind2();
    flush();
    expect(h.registry.referencedAssetDirs()).toEqual([
      "campaign",
      "campaign/video",
      "campaign/video/output",
    ]);

    // Unbinding c1 clears all asset dirs
    unbind1();
    flush();
    expect(h.registry.referencedAssetDirs()).toEqual([]);
  });

  it("double-buffers <img> updates via offscreen decode() and cancels stale preloads", async () => {
    const h = createHarness();
    cleanups.push(h.dispose);

    const container = new MockDomElement("div");
    const img = new MockDomElement("img");
    img.setAttribute("src", "/api/files/pics/hero.png");
    container.appendChild(img);

    h.stats.set("pics/hero.png", { mtimeMs: 1000, size: 100 });
    const unbind = h.registry.bindAssetContainer(
      container as unknown as HTMLElement,
    );

    // Trigger v2 update -> img.src must remain untouched until offscreen probe succeeds
    h.emitChange({
      changes: [
        { path: "pics/hero.png", kind: "changed", mtimeMs: 2000, size: 200 },
      ],
      hasUnknownChanges: false,
    });
    expect(h.probes).toHaveLength(1);
    expect(img.src).toBe("/api/files/pics/hero.png");

    // Trigger v3 before v2 probe resolves -> v2 probe must be ignored when it settles
    h.emitChange({
      changes: [
        { path: "pics/hero.png", kind: "changed", mtimeMs: 3000, size: 300 },
      ],
      hasUnknownChanges: false,
    });
    expect(h.probes).toHaveLength(2);

    h.probes[0]!.succeed();
    await Promise.resolve();
    expect(img.src).toBe("/api/files/pics/hero.png");

    h.probes[1]!.succeed();
    await Promise.resolve();
    expect(img.src).toBe("/api/files/pics/hero.png?v=3000-300");

    unbind();
  });

  it("reloads <video> in-place, locks minHeight, preserves playback state, and clamps currentTime", () => {
    const h = createHarness();
    cleanups.push(h.dispose);

    const container = new MockDomElement("div");
    const video = new MockDomElement("video");
    video.setAttribute(
      "src",
      "celestite-file://workspace/video/output/demo.mp4#t=1",
    );
    video.rectHeight = 360;
    video.paused = false;
    video.currentTime = 8.0;
    video.volume = 0.6;
    video.muted = true;
    video.playbackRate = 1.5;
    container.appendChild(video);

    h.stats.set("video/output/demo.mp4", { mtimeMs: 1000, size: 5000 });
    const unbind = h.registry.bindAssetContainer(
      container as unknown as HTMLElement,
    );

    h.emitChange({
      changes: [
        {
          path: "video/output/demo.mp4",
          kind: "changed",
          mtimeMs: 2500,
          size: 9000,
        },
      ],
      hasUnknownChanges: false,
    });

    expect(video.src).toBe(
      "celestite-file://workspace/video/output/demo.mp4?v=2500-9000#t=1",
    );
    expect(video.loadCalls).toBe(1);
    expect(video.style.minHeight).toBe("360px");

    // Simulate new video being shorter (duration = 4s) and loadedmetadata firing
    video.duration = 4.0;
    video.currentTime = 0;
    video.paused = true;
    video.emit("loadedmetadata");

    expect(video.volume).toBe(0.6);
    expect(video.muted).toBe(true);
    expect(video.playbackRate).toBe(1.5);
    expect(video.currentTime).toBeCloseTo(3.95, 2);
    expect(video.playCalls).toBe(1);
    expect(video.style.minHeight).toBe("");

    unbind();
  });

  it("self-heals errored <video> and <img> fallbacks when the asset is recreated on disk", async () => {
    const h = createHarness();
    cleanups.push(h.dispose);

    const wrap = new MockDomElement("span");
    const video = new MockDomElement("video");
    video.setAttribute("src", "/api/files/video/output/clip.mp4");
    wrap.appendChild(video);

    const imgWrap = new MockDomElement("span");
    const img = new MockDomElement("img");
    img.setAttribute("src", "/api/files/pics/cover.png");
    imgWrap.appendChild(img);

    const root = new MockDomElement("div");
    root.appendChild(wrap);
    root.appendChild(imgWrap);

    const unbind = h.registry.bindAssetContainer(
      root as unknown as HTMLElement,
    );

    // Simulate both assets entering error fallback state
    const videoFallback = new MockDomElement("span");
    wrap.replaceChild(videoFallback, video);
    h.registry.markAssetElementErrored(
      video as unknown as Element,
      videoFallback as unknown as HTMLElement,
      (nextUrl) => {
        video.setAttribute("src", nextUrl);
        wrap.replaceChild(video, videoFallback);
      },
    );

    const imgFallback = new MockDomElement("span");
    imgWrap.replaceChild(imgFallback, img);
    h.registry.markAssetElementErrored(
      img as unknown as Element,
      imgFallback as unknown as HTMLElement,
      (nextUrl) => {
        img.setAttribute("src", nextUrl);
        imgWrap.replaceChild(img, imgFallback);
      },
    );

    expect(wrap.children[0]).toBe(videoFallback);
    expect(imgWrap.children[0]).toBe(imgFallback);

    // Now files are written back on disk!
    h.emitChange({
      changes: [
        {
          path: "video/output/clip.mp4",
          kind: "changed",
          mtimeMs: 4000,
          size: 8192,
        },
        {
          path: "pics/cover.png",
          kind: "changed",
          mtimeMs: 4100,
          size: 2048,
        },
      ],
      hasUnknownChanges: false,
    });

    // Video restores immediately and calls load()
    expect(wrap.children[0]).toBe(video);
    expect(video.src).toBe("/api/files/video/output/clip.mp4?v=4000-8192");
    expect(video.loadCalls).toBe(1);

    // Image waits for offscreen preload before restoring
    expect(imgWrap.children[0]).toBe(imgFallback);
    expect(h.probes).toHaveLength(1);
    h.probes[0]!.succeed();
    await Promise.resolve();
    expect(imgWrap.children[0]).toBe(img);
    expect(img.src).toBe("/api/files/pics/cover.png?v=4100-2048");

    unbind();
  });

  it("reconciles active assets via statFile on reconnect or unknown watcher events", async () => {
    const h = createHarness();
    cleanups.push(h.dispose);

    const container = new MockDomElement("div");
    const video = new MockDomElement("video");
    video.setAttribute("src", "/api/files/video/output/demo.mp4");
    container.appendChild(video);

    h.stats.set("video/output/demo.mp4", { mtimeMs: 1000, size: 1000 });
    const unbind = h.registry.bindAssetContainer(
      container as unknown as HTMLElement,
    );
    await Promise.resolve();

    // Update stat silently without a targeted watcher event, then simulate reconnect
    h.stats.set("video/output/demo.mp4", { mtimeMs: 9999, size: 2222 });
    h.emitReconnect();
    await new Promise((r) => setTimeout(r, 10));

    expect(video.src).toBe("/api/files/video/output/demo.mp4?v=9999-2222");
    expect(video.loadCalls).toBe(1);

    unbind();
  });

  it("reloads <audio> in-place preserving currentTime/volume/muted/playbackRate/paused and self-heals error fallback", () => {
    const h = createHarness();
    cleanups.push(h.dispose);

    const wrap = new MockDomElement("span");
    const audio = new MockDomElement("audio");
    audio.setAttribute("src", "/api/files/audio/mix.wav");
    audio.rectHeight = 48;
    audio.paused = false;
    audio.currentTime = 3.2;
    audio.volume = 0.45;
    audio.muted = true;
    audio.playbackRate = 1.25;
    wrap.appendChild(audio);

    h.stats.set("audio/mix.wav", { mtimeMs: 1000, size: 4096 });
    const unbind = h.registry.bindAssetContainer(
      wrap as unknown as HTMLElement,
    );

    // 1. In-place overwrite preserves playback state and clamps currentTime
    h.emitChange({
      changes: [
        { path: "audio/mix.wav", kind: "changed", mtimeMs: 2000, size: 8192 },
      ],
      hasUnknownChanges: false,
    });
    expect(audio.src).toBe("/api/files/audio/mix.wav?v=2000-8192");
    expect(audio.loadCalls).toBe(1);
    expect(audio.style.minHeight).toBe("48px");

    audio.duration = 2.0;
    audio.currentTime = 0;
    audio.paused = true;
    audio.emit("loadedmetadata");

    expect(audio.volume).toBe(0.45);
    expect(audio.muted).toBe(true);
    expect(audio.playbackRate).toBe(1.25);
    expect(audio.currentTime).toBeCloseTo(1.95, 2);
    expect(audio.playCalls).toBe(1);
    expect(audio.style.minHeight).toBe("");

    // 2. Paused audio stays paused across reload
    audio.paused = true;
    audio.currentTime = 0.5;
    h.emitChange({
      changes: [
        { path: "audio/mix.wav", kind: "changed", mtimeMs: 2500, size: 9000 },
      ],
      hasUnknownChanges: false,
    });
    audio.duration = 3.5;
    audio.emit("loadedmetadata");
    expect(audio.playCalls).toBe(1);
    expect(audio.currentTime).toBeCloseTo(0.5, 2);

    // 3. Error fallback self-heals when audio file is recreated
    const fallback = new MockDomElement("span");
    wrap.replaceChild(fallback, audio);
    h.registry.markAssetElementErrored(
      audio as unknown as Element,
      fallback as unknown as HTMLElement,
      (nextUrl) => {
        audio.setAttribute("src", nextUrl);
        wrap.replaceChild(audio, fallback);
      },
    );
    expect(wrap.children[0]).toBe(fallback);

    h.emitChange({
      changes: [
        { path: "audio/mix.wav", kind: "changed", mtimeMs: 3000, size: 12000 },
      ],
      hasUnknownChanges: false,
    });
    expect(wrap.children[0]).toBe(audio);
    expect(audio.src).toBe("/api/files/audio/mix.wav?v=3000-12000");
    expect(audio.loadCalls).toBe(3);

    unbind();
  });
});
