import { createSignal, type Accessor, type Setter } from "solid-js";
import type { FileStatInfo, WorkspaceChangeEvent } from "../../../shared/ipc";
import { getTransport } from "../transport";
import { collectParentDirChain, isFileNotFoundError } from "./externalSync";

const CELESTITE_WORKSPACE_PREFIX = "celestite-file://workspace/";
const API_FILES_SEGMENT = "/api/files/";
const NOTIST_VIRTUAL_PREFIX = "_notist/";
const FOCUS_RECONCILE_THROTTLE_MS = 400;
const VIDEO_HEIGHT_RELEASE_TIMEOUT_MS = 2000;

export interface AssetHotReloadTransportLike {
  onWorkspaceChanged: (
    listener: (event?: WorkspaceChangeEvent) => void,
  ) => () => void;
  onReconnected?: (listener: () => void) => () => void;
  statFile: (relPath: string) => Promise<FileStatInfo>;
  assets: {
    workspaceFileUrl: (relPath: string, query?: string) => string;
    notistAssetBaseUrl?: () => string;
  };
}

export interface AssetHotReloadOptions {
  getTransportFn?: () => AssetHotReloadTransportLike;
  createImage?: () => HTMLImageElement;
  enableWindowListeners?: boolean;
}

/**
 * Extracts a normalized workspace-relative POSIX path from a Celestite local
 * workspace asset URL (`celestite-file://workspace/...`, `/api/files/...`, or
 * `https://host/api/files/...`), stripping query params and `#fragment` hashes.
 * Returns `null` for external URLs, `data:` URLs, `_notist/` virtual mounts,
 * or unsafe/malformed paths.
 */
export function extractWorkspaceAssetRelPath(
  rawUrl: string | null | undefined,
): string | null {
  if (!rawUrl) return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;

  const withoutHash = trimmed.split("#", 1)[0] ?? "";
  const withoutQuery = withoutHash.split("?", 1)[0] ?? "";
  if (!withoutQuery) return null;

  let encodedPath: string | null = null;
  const lower = withoutQuery.toLowerCase();

  if (lower.startsWith(CELESTITE_WORKSPACE_PREFIX)) {
    encodedPath = withoutQuery.slice(CELESTITE_WORKSPACE_PREFIX.length);
  } else if (withoutQuery.startsWith(API_FILES_SEGMENT)) {
    encodedPath = withoutQuery.slice(API_FILES_SEGMENT.length);
  } else if (lower.startsWith("http://") || lower.startsWith("https://")) {
    try {
      const parsed = new URL(withoutQuery);
      if (parsed.pathname.startsWith(API_FILES_SEGMENT)) {
        encodedPath = parsed.pathname.slice(API_FILES_SEGMENT.length);
      }
    } catch {
      return null;
    }
  }

  if (!encodedPath) return null;
  const cleanEncoded = encodedPath.replace(/^\/+/, "");
  if (!cleanEncoded) return null;

  const decodedParts: string[] = [];
  for (const rawSeg of cleanEncoded.split("/")) {
    if (!rawSeg) continue;
    let decoded: string;
    try {
      decoded = decodeURIComponent(rawSeg);
    } catch {
      return null;
    }
    if (
      !decoded ||
      decoded === "." ||
      decoded === ".." ||
      decoded.includes("/") ||
      decoded.includes("\\") ||
      decoded.includes("\0")
    ) {
      return null;
    }
    decodedParts.push(decoded);
  }

  if (decodedParts.length === 0) return null;
  const relPath = decodedParts.join("/");
  if (relPath.startsWith(NOTIST_VIRTUAL_PREFIX)) {
    return null;
  }
  return relPath;
}

/**
 * Strips the cache-busting `v` query parameter while preserving any other query
 * parameters and media `#fragment` hashes (e.g. `#t=12.5`).
 */
export function stripAssetVersionParam(rawUrl: string): string {
  const hashIdx = rawUrl.indexOf("#");
  const baseWithQuery = hashIdx >= 0 ? rawUrl.slice(0, hashIdx) : rawUrl;
  const hash = hashIdx >= 0 ? rawUrl.slice(hashIdx) : "";

  const queryIdx = baseWithQuery.indexOf("?");
  if (queryIdx === -1) return rawUrl;

  const base = baseWithQuery.slice(0, queryIdx);
  const query = baseWithQuery.slice(queryIdx + 1);
  const params = new URLSearchParams(query);
  params.delete("v");
  const nextQuery = params.toString();
  return nextQuery ? `${base}?${nextQuery}${hash}` : `${base}${hash}`;
}

/**
 * Idempotently sets or updates the `?v=<version>` query parameter on an asset
 * URL while preserving other query params and `#fragment` hashes (e.g. `#t=10`).
 */
export function withAssetVersion(
  rawUrl: string,
  version: string | number | null | undefined,
): string {
  const versionStr =
    version !== null && version !== undefined ? String(version).trim() : "";
  if (!versionStr || versionStr === "0") {
    return stripAssetVersionParam(rawUrl);
  }

  const hashIdx = rawUrl.indexOf("#");
  const baseWithQuery = hashIdx >= 0 ? rawUrl.slice(0, hashIdx) : rawUrl;
  const hash = hashIdx >= 0 ? rawUrl.slice(hashIdx) : "";

  const queryIdx = baseWithQuery.indexOf("?");
  const base = queryIdx >= 0 ? baseWithQuery.slice(0, queryIdx) : baseWithQuery;
  const query = queryIdx >= 0 ? baseWithQuery.slice(queryIdx + 1) : "";

  const params = new URLSearchParams(query);
  params.set("v", versionStr);
  return `${base}?${params.toString()}${hash}`;
}

type BoundMediaKind = "img" | "video" | "audio";

interface BoundAssetEntry {
  kind: BoundMediaKind;
  relPath: string;
  cleanUrl: string;
  element: HTMLElement;
  state: "active" | "fallback";
  fallbackEl: HTMLElement | null;
  recoverFn: ((nextUrl: string) => void) | null;
  reloadSeq: number;
  cleanupActiveReload: (() => void) | null;
  disposed: boolean;
}

function getElementMediaSrc(el: HTMLElement): string | null {
  const direct =
    el.getAttribute("src") ??
    ("src" in el && typeof (el as { src?: unknown }).src === "string"
      ? (el as { src: string }).src
      : "");
  if (direct && extractWorkspaceAssetRelPath(direct)) {
    return direct;
  }
  const tag = el.tagName.toLowerCase();
  if (tag === "video" || tag === "audio") {
    const sources = Array.from(el.querySelectorAll("source"));
    for (const source of sources) {
      const s = source.getAttribute("src") ?? "";
      if (s && extractWorkspaceAssetRelPath(s)) {
        return s;
      }
    }
  }
  return null;
}

function applySrcToMediaElement(
  el: HTMLElement,
  relPath: string,
  nextUrl: string,
): void {
  const tag = el.tagName.toLowerCase();
  let updatedSource = false;

  if (tag === "video" || tag === "audio") {
    const sources = Array.from(el.querySelectorAll("source"));
    for (const source of sources) {
      const s = source.getAttribute("src") ?? "";
      if (extractWorkspaceAssetRelPath(s) === relPath) {
        source.setAttribute("src", nextUrl);
        if ("src" in source) {
          (source as HTMLSourceElement).src = nextUrl;
        }
        updatedSource = true;
      }
    }
  }

  const directSrc = el.getAttribute("src");
  if (
    !updatedSource ||
    (directSrc && extractWorkspaceAssetRelPath(directSrc) === relPath)
  ) {
    el.setAttribute("src", nextUrl);
    if ("src" in el) {
      (el as HTMLImageElement | HTMLMediaElement).src = nextUrl;
    }
  }
}

function collectMediaElements(container: HTMLElement): HTMLElement[] {
  const results: HTMLElement[] = [];
  const seen = new Set<HTMLElement>();
  const add = (el: HTMLElement) => {
    if (seen.has(el)) return;
    const tag = el.tagName.toLowerCase();
    if (tag === "img" || tag === "video" || tag === "audio") {
      seen.add(el);
      results.push(el);
    }
  };

  add(container);
  if (typeof container.querySelectorAll === "function") {
    for (const el of Array.from(
      container.querySelectorAll("img, video, audio"),
    )) {
      add(el as HTMLElement);
    }
  }
  return results;
}

export class AssetHotReloadRegistry {
  private readonly getTransportFn: () => AssetHotReloadTransportLike;
  private readonly createImageFn: (() => HTMLImageElement) | null;
  private readonly enableWindowListeners: boolean;

  private readonly versions = new Map<string, string>();
  private readonly lastStats = new Map<string, FileStatInfo>();
  private readonly versionSignals = new Map<
    string,
    [Accessor<string>, Setter<string>]
  >();
  private readonly bindingsByPath = new Map<string, Set<BoundAssetEntry>>();
  private readonly entryByElement = new WeakMap<Element, BoundAssetEntry>();
  private readonly pathWatchRefCounts = new Map<string, number>();
  private readonly dirRefCounts = new Map<string, number>();
  private readonly inflightReconciles = new Map<string, Promise<void>>();
  private readonly inflightSeedStats = new Set<string>();

  private readonly referencedDirsSignal: [Accessor<string[]>, Setter<string[]>];

  private versionSeq = 0;
  private lastFocusReconcileAt = 0;
  private unsubWorkspaceChanged: (() => void) | null = null;
  private unsubReconnected: (() => void) | null = null;
  private windowListenersBound = false;
  private onWindowFocus: (() => void) | null = null;
  private onVisibilityChange: (() => void) | null = null;

  constructor(options: AssetHotReloadOptions = {}) {
    this.getTransportFn =
      options.getTransportFn ??
      (() => getTransport() as unknown as AssetHotReloadTransportLike);
    this.createImageFn =
      options.createImage ??
      (typeof Image === "function" ? () => new Image() : null);
    this.enableWindowListeners = options.enableWindowListeners ?? true;
    this.referencedDirsSignal = createSignal<string[]>([]);
  }

  /**
   * Reactive sorted list of ancestor directories for all currently mounted
   * local media assets (highest-priority input for `setWatchedDirs`).
   */
  get referencedAssetDirs(): Accessor<string[]> {
    return this.referencedDirsSignal[0];
  }

  private ensureListeners(): void {
    if (!this.unsubWorkspaceChanged) {
      try {
        const transport = this.getTransportFn();
        this.unsubWorkspaceChanged = transport.onWorkspaceChanged((event) => {
          this.handleWorkspaceChanged(event);
        });
        this.unsubReconnected =
          transport.onReconnected?.(() => {
            void this.reconcileActiveAssets();
          }) ?? null;
      } catch {
        // Ignore in headless/non-DOM unit tests without a bound transport
      }
    }

    if (
      this.enableWindowListeners &&
      !this.windowListenersBound &&
      typeof window !== "undefined" &&
      typeof window.addEventListener === "function"
    ) {
      this.windowListenersBound = true;
      const triggerThrottledReconcile = () => {
        if (!this.hasActivePaths()) return;
        const now = Date.now();
        if (now - this.lastFocusReconcileAt < FOCUS_RECONCILE_THROTTLE_MS) {
          return;
        }
        this.lastFocusReconcileAt = now;
        void this.reconcileActiveAssets();
      };

      this.onWindowFocus = triggerThrottledReconcile;
      this.onVisibilityChange = () => {
        if (
          typeof document !== "undefined" &&
          document.visibilityState === "visible"
        ) {
          triggerThrottledReconcile();
        }
      };

      window.addEventListener("focus", this.onWindowFocus);
      if (
        typeof document !== "undefined" &&
        typeof document.addEventListener === "function"
      ) {
        document.addEventListener("visibilitychange", this.onVisibilityChange);
      }
    }
  }

  private hasActivePaths(): boolean {
    return this.bindingsByPath.size > 0 || this.pathWatchRefCounts.size > 0;
  }

  private getAllActivePaths(): string[] {
    const paths = new Set<string>();
    for (const p of this.bindingsByPath.keys()) paths.add(p);
    for (const p of this.pathWatchRefCounts.keys()) paths.add(p);
    return Array.from(paths);
  }

  private bumpDirRefCounts(relPath: string, delta: 1 | -1): void {
    const dirs = collectParentDirChain(relPath);
    if (dirs.length === 0) return;

    let changed = false;
    for (const dir of dirs) {
      const prev = this.dirRefCounts.get(dir) ?? 0;
      const next = prev + delta;
      if (next <= 0) {
        if (this.dirRefCounts.delete(dir)) {
          changed = true;
        }
      } else {
        this.dirRefCounts.set(dir, next);
        if (prev === 0) {
          changed = true;
        }
      }
    }

    if (changed) {
      this.referencedDirsSignal[1](Array.from(this.dirRefCounts.keys()).sort());
    }
  }

  private seedInitialStat(relPath: string): void {
    if (this.lastStats.has(relPath) || this.inflightSeedStats.has(relPath)) {
      return;
    }
    let transport: AssetHotReloadTransportLike;
    try {
      transport = this.getTransportFn();
    } catch {
      return;
    }
    if (typeof transport.statFile !== "function") return;

    this.inflightSeedStats.add(relPath);
    void transport
      .statFile(relPath)
      .then((info) => {
        if (!this.lastStats.has(relPath)) {
          this.lastStats.set(relPath, info);
        }
      })
      .catch(() => undefined)
      .finally(() => {
        this.inflightSeedStats.delete(relPath);
      });
  }

  /**
   * Returns the current reactive version string for `relPath` (`""` when no
   * reload has occurred yet in this session).
   */
  getAssetVersion(relPath: string): string {
    const normalized = relPath.trim().replace(/^\/+/, "");
    if (!normalized) return "";
    let sig = this.versionSignals.get(normalized);
    if (!sig) {
      sig = createSignal<string>(this.versions.get(normalized) ?? "");
      this.versionSignals.set(normalized, sig);
    }
    return sig[0]();
  }

  /**
   * Non-reactive lookup used when constructing URLs synchronously (e.g. inside
   * CodeMirror decorations or Markdown fallback HTML rendering).
   */
  peekAssetVersion(relPath: string): string | undefined {
    return this.versions.get(relPath.trim().replace(/^\/+/, ""));
  }

  /**
   * Resolves a workspace-relative asset path into its active transport URL,
   * automatically appending the latest `?v=<version>` when known.
   */
  resolveVersionedAssetUrl(relPath: string, baseUrl?: string): string {
    const cleanRel = relPath.trim().replace(/^\/+/, "");
    const resolvedBase =
      baseUrl ?? this.getTransportFn().assets.workspaceFileUrl(cleanRel);
    const version = this.versions.get(cleanRel);
    return version ? withAssetVersion(resolvedBase, version) : resolvedBase;
  }

  /**
   * Registers interest in a standalone asset path (e.g. `ImageViewer` /
   * `VideoViewer`) so its parent directory chain is watched and focus/reconnect
   * stat checks include it.
   */
  watchAssetPath(relPath: string): () => void {
    const clean = relPath.trim().replace(/^\/+/, "");
    if (!clean) return () => {};
    this.ensureListeners();

    const prev = this.pathWatchRefCounts.get(clean) ?? 0;
    this.pathWatchRefCounts.set(clean, prev + 1);
    if (prev === 0) {
      this.bumpDirRefCounts(clean, 1);
      this.seedInitialStat(clean);
    }

    let released = false;
    return () => {
      if (released) return;
      released = true;
      const cur = this.pathWatchRefCounts.get(clean) ?? 0;
      if (cur <= 1) {
        this.pathWatchRefCounts.delete(clean);
        this.bumpDirRefCounts(clean, -1);
      } else {
        this.pathWatchRefCounts.set(clean, cur - 1);
      }
    };
  }

  /**
   * Scans `container` for mounted local workspace `<img>`, `<video>`, and
   * `<audio>` elements, registers their directory chains for watching, applies
   * any already-known asset version immediately, and subscribes them to
   * in-place flicker-free hot reload.
   */
  bindAssetContainer(container: HTMLElement): () => void {
    this.ensureListeners();
    const mediaEls = collectMediaElements(container);
    if (mediaEls.length === 0) {
      return () => {};
    }

    const ownedEntries: BoundAssetEntry[] = [];

    for (const el of mediaEls) {
      const rawSrc = getElementMediaSrc(el);
      if (!rawSrc) continue;
      const relPath = extractWorkspaceAssetRelPath(rawSrc);
      if (!relPath) continue;

      const cleanUrl = stripAssetVersionParam(rawSrc);
      const tag = el.tagName.toLowerCase();
      const kind: BoundMediaKind =
        tag === "video" ? "video" : tag === "audio" ? "audio" : "img";

      el.setAttribute("data-celestite-asset-path", relPath);
      el.setAttribute("data-celestite-asset-src", cleanUrl);

      // Apply existing session version immediately so re-entering preview from
      // source mode never reverts to an older MemoryCache entry.
      const existingVersion = this.versions.get(relPath);
      if (existingVersion) {
        const versioned = withAssetVersion(cleanUrl, existingVersion);
        if (versioned !== rawSrc) {
          applySrcToMediaElement(el, relPath, versioned);
        }
      }

      const entry: BoundAssetEntry = {
        kind,
        relPath,
        cleanUrl,
        element: el,
        state: "active",
        fallbackEl: null,
        recoverFn: null,
        reloadSeq: 0,
        cleanupActiveReload: null,
        disposed: false,
      };

      let bucket = this.bindingsByPath.get(relPath);
      if (!bucket) {
        bucket = new Set();
        this.bindingsByPath.set(relPath, bucket);
        this.bumpDirRefCounts(relPath, 1);
        this.seedInitialStat(relPath);
      }
      bucket.add(entry);
      this.entryByElement.set(el, entry);
      ownedEntries.push(entry);
    }

    if (ownedEntries.length === 0) {
      return () => {};
    }

    let disposed = false;
    return () => {
      if (disposed) return;
      disposed = true;
      for (const entry of ownedEntries) {
        entry.disposed = true;
        entry.cleanupActiveReload?.();
        entry.cleanupActiveReload = null;
        this.entryByElement.delete(entry.element);
        const bucket = this.bindingsByPath.get(entry.relPath);
        if (bucket) {
          bucket.delete(entry);
          if (bucket.size === 0) {
            this.bindingsByPath.delete(entry.relPath);
            this.bumpDirRefCounts(entry.relPath, -1);
          }
        }
      }
    };
  }

  /**
   * Records that a bound media element transitioned into an error fallback
   * placeholder, registering a recovery callback invoked automatically when
   * the underlying workspace file is rewritten or recreated.
   */
  markAssetElementErrored(
    mediaEl: Element,
    fallbackEl: HTMLElement,
    recover: (nextUrl: string) => void,
  ): void {
    const entry = this.entryByElement.get(mediaEl);
    if (!entry || entry.disposed) return;
    entry.cleanupActiveReload?.();
    entry.cleanupActiveReload = null;
    entry.state = "fallback";
    entry.fallbackEl = fallbackEl;
    entry.recoverFn = recover;
    fallbackEl.setAttribute("data-celestite-asset-path", entry.relPath);
  }

  private allocateVersionToken(
    relPath: string,
    statInfo?: FileStatInfo,
  ): string {
    const prev = this.versions.get(relPath);
    if (statInfo) {
      const base = `${Math.trunc(statInfo.mtimeMs)}-${statInfo.size}`;
      if (base !== prev) return base;
    }
    this.versionSeq += 1;
    return statInfo
      ? `${Math.trunc(statInfo.mtimeMs)}-${statInfo.size}-${this.versionSeq}`
      : `r${this.versionSeq}`;
  }

  private commitVersionAndReload(
    relPath: string,
    versionToken: string,
    isDeleted = false,
  ): void {
    this.versions.set(relPath, versionToken);
    const sig = this.versionSignals.get(relPath);
    if (sig) {
      sig[1](versionToken);
    }

    const bucket = this.bindingsByPath.get(relPath);
    if (!bucket || bucket.size === 0) return;

    for (const entry of Array.from(bucket)) {
      if (entry.disposed) continue;
      this.reloadBoundEntry(entry, versionToken, isDeleted);
    }
  }

  private reloadBoundEntry(
    entry: BoundAssetEntry,
    versionToken: string,
    isDeleted: boolean,
  ): void {
    const nextUrl = withAssetVersion(entry.cleanUrl, versionToken);
    const seq = ++entry.reloadSeq;
    entry.cleanupActiveReload?.();
    entry.cleanupActiveReload = null;

    if (entry.state === "fallback") {
      if (isDeleted || !entry.fallbackEl || !entry.recoverFn) return;
      if (!entry.fallbackEl.isConnected) return;

      if (entry.kind === "img" && this.createImageFn) {
        const probe = this.createImageFn();
        let finished = false;
        const finishRecover = () => {
          if (finished || entry.disposed || entry.reloadSeq !== seq) return;
          finished = true;
          if (!entry.fallbackEl?.isConnected || !entry.recoverFn) return;
          const recover = entry.recoverFn;
          entry.state = "active";
          entry.fallbackEl = null;
          entry.recoverFn = null;
          recover(nextUrl);
        };
        probe.onload = finishRecover;
        probe.onerror = () => {
          finished = true;
        };
        probe.src = nextUrl;
        if (typeof probe.decode === "function") {
          void probe.decode().then(finishRecover, () => undefined);
        }
        return;
      }

      const recover = entry.recoverFn;
      entry.state = "active";
      entry.fallbackEl = null;
      entry.recoverFn = null;
      recover(nextUrl);
      if (entry.kind === "video" || entry.kind === "audio") {
        (entry.element as HTMLMediaElement).load?.();
      }
      return;
    }

    if (!entry.element.isConnected) return;

    if (entry.kind === "img") {
      this.reloadImageInPlace(entry, nextUrl, seq, isDeleted);
    } else if (entry.kind === "video" || entry.kind === "audio") {
      this.reloadMediaInPlace(entry, nextUrl, seq);
    } else {
      applySrcToMediaElement(entry.element, entry.relPath, nextUrl);
      (entry.element as HTMLMediaElement).load?.();
    }
  }

  private reloadImageInPlace(
    entry: BoundAssetEntry,
    nextUrl: string,
    seq: number,
    isDeleted: boolean,
  ): void {
    const img = entry.element as HTMLImageElement;

    if (isDeleted || !this.createImageFn) {
      applySrcToMediaElement(img, entry.relPath, nextUrl);
      return;
    }

    const probe = this.createImageFn();
    let settled = false;
    const apply = () => {
      if (settled || entry.disposed || entry.reloadSeq !== seq) return;
      settled = true;
      if (!img.isConnected) return;
      applySrcToMediaElement(img, entry.relPath, nextUrl);
    };

    entry.cleanupActiveReload = () => {
      settled = true;
      probe.onload = null;
      probe.onerror = null;
    };

    probe.onload = apply;
    probe.onerror = () => {
      // File may have been deleted or become invalid; push the URL to the real
      // <img> so its error fallback handler can run consistently.
      apply();
    };
    probe.src = nextUrl;
    if (typeof probe.decode === "function") {
      void probe.decode().then(apply, () => {
        // Let onload/onerror settle cleanly without double-applying
      });
    }
  }

  private reloadMediaInPlace(
    entry: BoundAssetEntry,
    nextUrl: string,
    seq: number,
  ): void {
    const media = entry.element as HTMLMediaElement;

    const prevMinHeight = media.style?.minHeight ?? "";
    const rect =
      typeof media.getBoundingClientRect === "function"
        ? media.getBoundingClientRect()
        : null;
    const lockedHeight = Boolean(rect && rect.height > 20 && media.style);
    if (lockedHeight && rect) {
      media.style.minHeight = `${Math.round(rect.height)}px`;
    }

    const wasPlaying = Boolean(!media.paused && !media.ended);
    const prevTime =
      typeof media.currentTime === "number" &&
      Number.isFinite(media.currentTime)
        ? media.currentTime
        : 0;
    const prevVolume =
      typeof media.volume === "number" && Number.isFinite(media.volume)
        ? media.volume
        : 1;
    const prevMuted = Boolean(media.muted);
    const prevRate =
      typeof media.playbackRate === "number" &&
      Number.isFinite(media.playbackRate) &&
      media.playbackRate > 0
        ? media.playbackRate
        : 1;

    let released = false;
    let releaseTimer: ReturnType<typeof setTimeout> | null = null;

    const releaseHeight = () => {
      if (released) return;
      released = true;
      if (releaseTimer !== null) {
        clearTimeout(releaseTimer);
        releaseTimer = null;
      }
      if (lockedHeight && media.style) {
        media.style.minHeight = prevMinHeight;
      }
    };

    const onLoadedMetadata = () => {
      cleanupListeners();
      if (entry.disposed || entry.reloadSeq !== seq) {
        releaseHeight();
        return;
      }
      try {
        media.volume = prevVolume;
        media.muted = prevMuted;
        media.playbackRate = prevRate;
        const dur = media.duration;
        if (prevTime > 0 && Number.isFinite(dur) && dur > 0) {
          media.currentTime = Math.min(prevTime, Math.max(0, dur - 0.05));
        }
      } catch {
        // Ignore seek/property errors on partial or non-seekable streams
      }

      if (typeof requestAnimationFrame === "function") {
        requestAnimationFrame(releaseHeight);
      } else {
        releaseHeight();
      }

      if (wasPlaying && typeof media.play === "function") {
        void Promise.resolve(media.play()).catch(() => undefined);
      }
    };

    const onError = () => {
      cleanupListeners();
      releaseHeight();
    };

    const cleanupListeners = () => {
      media.removeEventListener?.("loadedmetadata", onLoadedMetadata);
      media.removeEventListener?.("error", onError);
    };

    media.addEventListener?.("loadedmetadata", onLoadedMetadata);
    media.addEventListener?.("error", onError);
    releaseTimer = setTimeout(releaseHeight, VIDEO_HEIGHT_RELEASE_TIMEOUT_MS);

    entry.cleanupActiveReload = () => {
      cleanupListeners();
      releaseHeight();
    };

    applySrcToMediaElement(media, entry.relPath, nextUrl);
    media.load?.();
  }

  /**
   * Processes a `WorkspaceChangeEvent` from the active transport, updating
   * only affected active media assets.
   */
  handleWorkspaceChanged(event?: WorkspaceChangeEvent): void {
    if (!this.hasActivePaths()) return;

    if (!event || event.hasUnknownChanges || event.changes.length === 0) {
      void this.reconcileActiveAssets();
      return;
    }

    const activePaths = this.getAllActivePaths();
    const activeSet = new Set(activePaths);
    const dirAffectedPaths = new Set<string>();

    for (const change of event.changes) {
      const changePath = change.path;
      if (!changePath) {
        void this.reconcileActiveAssets();
        return;
      }

      if (activeSet.has(changePath)) {
        if (change.kind === "deleted") {
          this.lastStats.delete(changePath);
          const token = this.allocateVersionToken(changePath);
          this.commitVersionAndReload(changePath, token, true);
          continue;
        }

        const bucket = this.bindingsByPath.get(changePath);
        const hasFallback = bucket
          ? Array.from(bucket).some((b) => b.state === "fallback")
          : false;

        if (
          typeof change.mtimeMs === "number" &&
          typeof change.size === "number"
        ) {
          const prev = this.lastStats.get(changePath);
          const unchanged =
            prev &&
            prev.mtimeMs === change.mtimeMs &&
            prev.size === change.size;
          this.lastStats.set(changePath, {
            mtimeMs: change.mtimeMs,
            size: change.size,
          });
          if (unchanged && !hasFallback) {
            continue;
          }
          const token = this.allocateVersionToken(changePath, {
            mtimeMs: change.mtimeMs,
            size: change.size,
          });
          this.commitVersionAndReload(changePath, token, false);
        } else {
          const token = this.allocateVersionToken(changePath);
          this.commitVersionAndReload(changePath, token, false);
        }
        continue;
      }

      // Ancestor directory changed/recreated -> verify descendant active assets
      const prefix = `${changePath}/`;
      for (const activePath of activePaths) {
        if (activePath.startsWith(prefix)) {
          dirAffectedPaths.add(activePath);
        }
      }
    }

    if (dirAffectedPaths.size > 0) {
      void this.reconcileActiveAssets(Array.from(dirAffectedPaths));
    }
  }

  /**
   * Reconciles active bound media assets against disk `statFile` (used on
   * window focus, visibility restore, WebSocket reconnect, and unknown/dir
   * watcher events).
   */
  async reconcileActiveAssets(targetPaths?: readonly string[]): Promise<void> {
    const paths = targetPaths
      ? targetPaths.filter(
          (p) => this.bindingsByPath.has(p) || this.pathWatchRefCounts.has(p),
        )
      : this.getAllActivePaths();
    if (paths.length === 0) return;

    let transport: AssetHotReloadTransportLike;
    try {
      transport = this.getTransportFn();
    } catch {
      return;
    }
    if (typeof transport.statFile !== "function") return;

    await Promise.all(
      paths.map((relPath) => {
        const existing = this.inflightReconciles.get(relPath);
        if (existing) return existing;

        const task = (async () => {
          try {
            const info = await transport.statFile(relPath);
            const prev = this.lastStats.get(relPath);
            this.lastStats.set(relPath, info);

            const bucket = this.bindingsByPath.get(relPath);
            const hasFallback = bucket
              ? Array.from(bucket).some((b) => b.state === "fallback")
              : false;

            const statChanged = Boolean(
              prev &&
              (prev.mtimeMs !== info.mtimeMs || prev.size !== info.size),
            );
            if (statChanged || hasFallback) {
              const token = this.allocateVersionToken(relPath, info);
              this.commitVersionAndReload(relPath, token, false);
            }
          } catch (err) {
            if (isFileNotFoundError(err)) {
              const hadStat = this.lastStats.delete(relPath);
              const bucket = this.bindingsByPath.get(relPath);
              const hasActive = bucket
                ? Array.from(bucket).some((b) => b.state === "active")
                : false;
              if (hadStat || hasActive) {
                const token = this.allocateVersionToken(relPath);
                this.commitVersionAndReload(relPath, token, true);
              }
            }
          }
        })().finally(() => {
          if (this.inflightReconciles.get(relPath) === task) {
            this.inflightReconciles.delete(relPath);
          }
        });

        this.inflightReconciles.set(relPath, task);
        return task;
      }),
    );
  }

  resetWorkspace(): void {
    this.versions.clear();
    this.lastStats.clear();
    this.inflightReconciles.clear();
    this.inflightSeedStats.clear();
    for (const [, setVer] of this.versionSignals.values()) {
      setVer("");
    }
  }

  rebindTransport(): void {
    this.unsubWorkspaceChanged?.();
    this.unsubWorkspaceChanged = null;
    this.unsubReconnected?.();
    this.unsubReconnected = null;
    this.resetWorkspace();
    if (this.hasActivePaths()) {
      this.ensureListeners();
    }
  }

  dispose(): void {
    this.unsubWorkspaceChanged?.();
    this.unsubWorkspaceChanged = null;
    this.unsubReconnected?.();
    this.unsubReconnected = null;

    if (this.windowListenersBound) {
      if (this.onWindowFocus && typeof window !== "undefined") {
        window.removeEventListener("focus", this.onWindowFocus);
      }
      if (this.onVisibilityChange && typeof document !== "undefined") {
        document.removeEventListener(
          "visibilitychange",
          this.onVisibilityChange,
        );
      }
      this.windowListenersBound = false;
      this.onWindowFocus = null;
      this.onVisibilityChange = null;
    }

    for (const bucket of this.bindingsByPath.values()) {
      for (const entry of bucket) {
        entry.disposed = true;
        entry.cleanupActiveReload?.();
        entry.cleanupActiveReload = null;
      }
    }
    this.bindingsByPath.clear();
    this.pathWatchRefCounts.clear();
    this.dirRefCounts.clear();
    this.referencedDirsSignal[1]([]);
    this.resetWorkspace();
  }
}

let singletonRegistry: AssetHotReloadRegistry | null = null;

export function getAssetHotReload(): AssetHotReloadRegistry {
  if (!singletonRegistry) {
    singletonRegistry = new AssetHotReloadRegistry();
  }
  return singletonRegistry;
}

export function bindAssetContainer(container: HTMLElement): () => void {
  return getAssetHotReload().bindAssetContainer(container);
}

export function markAssetElementErrored(
  mediaEl: Element,
  fallbackEl: HTMLElement,
  recover: (nextUrl: string) => void,
): void {
  getAssetHotReload().markAssetElementErrored(mediaEl, fallbackEl, recover);
}

export function resolveVersionedAssetUrl(
  relPath: string,
  baseUrl?: string,
): string {
  return getAssetHotReload().resolveVersionedAssetUrl(relPath, baseUrl);
}
