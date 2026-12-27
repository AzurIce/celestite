import type { JSX } from "@solidjs/web";
import { getTransport } from "../transport";
import type { AssetUrlResolver } from "../transport/types";
import type { NoteDocument } from "../types";
import {
  createSourceOffsetIndex,
  isNotistInspectablePath,
  type SourceOffsetIndex,
} from "../views/irTreeModel";
import type {
  DynamicEditorProviderSource,
  EditorContext,
  EditorProviderDefinition,
} from "../workbench/types";
import type {
  InspectDocumentOptions,
  RenderDocumentOptions,
  RequiredComponent,
} from "./types";

export const CELESTITE_VIEW_PROTOCOL_VERSION = 1 as const;
export const NOTIST_PKG_VIEW_EDITOR_PREFIX = "notist-pkg-view:";

export type CelestiteThemeMode = "light" | "dark";

export interface SourceSpan {
  byteStart?: number;
  byteEnd?: number;
  startLine?: number; // 0-based
  startCharacter?: number; // 0-based UTF-16
  endLine?: number; // 0-based
  endCharacter?: number; // 0-based UTF-16
}

export interface CelestiteCursorInfo {
  line: number; // 1-based
  column: number; // 1-based
  utf8Offset?: number;
}

export interface CelestiteViewHost {
  readonly protocolVersion: 1;
  readonly docPath: string;
  readonly docId: string;
  readonly componentModulePath: string;
  readonly theme: CelestiteThemeMode;
  getDocumentText(): string;
  inspectDocument(options?: {
    stages?: ("ast" | "lowered" | "evaluated")[];
    maxNodes?: number;
    selector?: string;
  }): Promise<unknown>;
  renderDocument(options?: { sourceMap?: boolean }): Promise<unknown>;
  resolveAssetUrl(path: string, options?: { relativeToDoc?: boolean }): string;
  revealSource(span: SourceSpan): void;
  hoverSource(span: SourceSpan | null): void;
  onDocumentChange(listener: (text: string) => void): () => void;
  onCursorChange(listener: (cursor: CelestiteCursorInfo) => void): () => void;
  onThemeChange(listener: (theme: CelestiteThemeMode) => void): () => void;
}

export interface CelestiteViewInstance {
  update?(): void;
  dispose(): void;
}

export interface CelestiteViewDefinition {
  id: string;
  title: string;
  description?: string;
  mount(
    container: HTMLElement,
    host: CelestiteViewHost,
  ): CelestiteViewInstance | Promise<CelestiteViewInstance>;
}

export interface NotistComponentModule {
  default?: CustomElementConstructor;
  celestiteView?: unknown;
  celestiteViews?: unknown;
}

export interface DiscoveredPackageView {
  viewKey: string;
  editorId: string;
  componentTag: string;
  componentModulePath: string;
  componentName: string;
  revision: number;
  definition: CelestiteViewDefinition;
}

export interface ResolvedSourceSpan {
  /** 0-based start line */
  startLine: number;
  /** 0-based UTF-16 start character */
  startCharacter: number;
  /** 0-based end line */
  endLine: number;
  /** 0-based UTF-16 end character */
  endCharacter: number;
  /** UTF-16 start offset in document */
  utf16From: number;
  /** UTF-16 end offset in document (highlight-trimmed for block spans) */
  utf16To: number;
}

export function buildPackageViewKey(
  comp: Pick<RequiredComponent, "tag" | "modulePath" | "name">,
  viewId: string,
): string {
  const scope = (comp.tag || comp.modulePath || comp.name || "pkg").trim();
  return `${scope}:${viewId.trim()}`;
}

export function buildPackageViewEditorId(viewKey: string): string {
  return `${NOTIST_PKG_VIEW_EDITOR_PREFIX}${viewKey}`;
}

export function isNotistPackageViewEditorId(editorId: string): boolean {
  return editorId.startsWith(NOTIST_PKG_VIEW_EDITOR_PREFIX);
}

export function parseNotistPackageViewKey(editorId: string): string | null {
  if (!isNotistPackageViewEditorId(editorId)) return null;
  const key = editorId.slice(NOTIST_PKG_VIEW_EDITOR_PREFIX.length);
  return key || null;
}

export function isCelestiteViewDefinition(
  value: unknown,
): value is CelestiteViewDefinition {
  if (!value || typeof value !== "object") return false;
  const rec = value as Record<string, unknown>;
  if (typeof rec.id !== "string" || rec.id.trim().length === 0) return false;
  if (typeof rec.title !== "string" || rec.title.trim().length === 0) {
    return false;
  }
  if (rec.description !== undefined && typeof rec.description !== "string") {
    return false;
  }
  return typeof rec.mount === "function";
}

/**
 * Extracts validated `celestiteView` / `celestiteViews` exports from a
 * dynamically imported Notist component ESM module.
 */
export function extractCelestiteViewsFromModule(
  mod: NotistComponentModule | null | undefined,
): CelestiteViewDefinition[] {
  if (!mod || typeof mod !== "object") return [];

  const rawCandidates: unknown[] = [];
  if (mod.celestiteView !== undefined) {
    rawCandidates.push(mod.celestiteView);
  }
  if (Array.isArray(mod.celestiteViews)) {
    rawCandidates.push(...mod.celestiteViews);
  }

  const views: CelestiteViewDefinition[] = [];
  const seenIds = new Set<string>();
  for (const candidate of rawCandidates) {
    if (!isCelestiteViewDefinition(candidate)) continue;
    const normId = candidate.id.trim();
    if (seenIds.has(normId)) continue;
    seenIds.add(normId);
    views.push({
      id: normId,
      title: candidate.title.trim(),
      ...(candidate.description !== undefined
        ? { description: candidate.description }
        : {}),
      mount: candidate.mount.bind(candidate),
    });
  }
  return views;
}

function normalizeWorkspaceRelPath(raw: string): string | null {
  const parts: string[] = [];
  for (const seg of raw.replace(/\\/g, "/").split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (parts.length === 0) return null;
      parts.pop();
    } else {
      parts.push(seg);
    }
  }
  return parts.join("/");
}

/**
 * Resolves a workspace-root-relative (default, e.g. from Notist IR `ResourcePath`)
 * or document-relative (`relativeToDoc: true`) asset path into a renderer-loadable
 * URL (`celestite-file://workspace/...` in Electron or `/api/files/...` in HTTP mode).
 */
export function resolvePackageViewAssetUrl(
  docPath: string,
  rawPath: string,
  options?: { relativeToDoc?: boolean },
  assetResolver: Pick<
    AssetUrlResolver,
    "workspaceFileUrl" | "isWorkspaceAssetUrl"
  > = getTransport().assets,
): string {
  const trimmed = rawPath.trim();
  if (!trimmed) return "";

  const lower = trimmed.toLowerCase();
  if (
    lower.startsWith("https://") ||
    lower.startsWith("http://") ||
    lower.startsWith("data:") ||
    lower.startsWith("blob:") ||
    assetResolver.isWorkspaceAssetUrl(trimmed)
  ) {
    return trimmed;
  }

  // Reject unsafe or unsupported URL schemes (`javascript:`, `file:`, etc.)
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed)) {
    return "";
  }

  const suffixIdx = trimmed.search(/[?#]/);
  const pathPart = suffixIdx >= 0 ? trimmed.slice(0, suffixIdx) : trimmed;
  const suffix = suffixIdx >= 0 ? trimmed.slice(suffixIdx) : "";
  if (!pathPart) return "";

  let decodedPath = pathPart;
  try {
    decodedPath = decodeURIComponent(pathPart);
  } catch {
    // Keep raw path segment if percent-encoding is malformed
  }

  const normalizedInput = decodedPath.replace(/\\/g, "/");
  let resolvedRel: string | null;

  if (options?.relativeToDoc && !normalizedInput.startsWith("/")) {
    const normDoc = normalizeWorkspaceRelPath(docPath) ?? "";
    const slashIdx = normDoc.lastIndexOf("/");
    const baseDir = slashIdx >= 0 ? normDoc.slice(0, slashIdx) : "";
    resolvedRel = normalizeWorkspaceRelPath(
      baseDir ? `${baseDir}/${normalizedInput}` : normalizedInput,
    );
  } else {
    resolvedRel = normalizeWorkspaceRelPath(
      normalizedInput.replace(/^\/+/, ""),
    );
  }

  if (!resolvedRel) return "";
  return `${assetResolver.workspaceFileUrl(resolvedRel)}${suffix}`;
}

/**
 * Converts a `SourceSpan` (either UTF-8 byte offsets or 0-based line/UTF-16
 * character coordinates) into exact 0-based line/character + CM6 UTF-16 offsets.
 */
export function resolveSourceSpan(
  text: string,
  span: SourceSpan,
  cachedIndex?: SourceOffsetIndex,
): ResolvedSourceSpan | null {
  const hasByteStart =
    typeof span.byteStart === "number" && Number.isFinite(span.byteStart);
  const hasByteEnd =
    typeof span.byteEnd === "number" && Number.isFinite(span.byteEnd);

  if (hasByteStart || hasByteEnd) {
    const index = cachedIndex ?? createSourceOffsetIndex(text);
    const startByte = hasByteStart ? span.byteStart! : span.byteEnd!;
    const endByte = hasByteEnd ? span.byteEnd! : startByte;
    const range = index.utf8SpanToSourceRange(startByte, endByte);
    return {
      startLine: range.startLine - 1,
      startCharacter: range.startColumn - 1,
      endLine: range.highlightEndLine - 1,
      endCharacter: range.highlightEndColumn - 1,
      utf16From: range.utf16From,
      utf16To: range.highlightUtf16To,
    };
  }

  const hasStartLine =
    typeof span.startLine === "number" && Number.isFinite(span.startLine);
  if (!hasStartLine) return null;

  const index = cachedIndex ?? createSourceOffsetIndex(text);
  const startLine1 = Math.max(1, Math.floor(span.startLine!) + 1);
  const startCol1 = Math.max(
    1,
    Math.floor(
      typeof span.startCharacter === "number" &&
        Number.isFinite(span.startCharacter)
        ? span.startCharacter
        : 0,
    ) + 1,
  );
  const from16 = index.lineColToUtf16(startLine1, startCol1);

  const hasEndLine =
    typeof span.endLine === "number" && Number.isFinite(span.endLine);
  const hasEndChar =
    typeof span.endCharacter === "number" && Number.isFinite(span.endCharacter);

  let to16 = from16;
  if (hasEndLine || hasEndChar) {
    const endLine1 = Math.max(
      1,
      Math.floor(hasEndLine ? span.endLine! : span.startLine!) + 1,
    );
    const endCol1 = Math.max(
      1,
      Math.floor(
        hasEndChar
          ? span.endCharacter!
          : typeof span.startCharacter === "number" &&
              Number.isFinite(span.startCharacter)
            ? span.startCharacter
            : 0,
      ) + 1,
    );
    to16 = Math.max(from16, index.lineColToUtf16(endLine1, endCol1));
  }

  const range = index.utf16SpanToSourceRange(from16, to16);
  return {
    startLine: range.startLine - 1,
    startCharacter: range.startColumn - 1,
    endLine: range.highlightEndLine - 1,
    endCharacter: range.highlightEndColumn - 1,
    utf16From: range.utf16From,
    utf16To: range.highlightUtf16To,
  };
}

const themeListeners = new Set<(theme: CelestiteThemeMode) => void>();
let themeObserver: MutationObserver | null = null;
let lastObservedTheme: CelestiteThemeMode | null = null;

export function getCurrentCelestiteTheme(): CelestiteThemeMode {
  if (typeof document === "undefined") return "light";
  return document.documentElement.dataset.theme === "dark" ? "dark" : "light";
}

export function subscribeCelestiteTheme(
  listener: (theme: CelestiteThemeMode) => void,
): () => void {
  themeListeners.add(listener);

  if (
    !themeObserver &&
    typeof document !== "undefined" &&
    typeof MutationObserver !== "undefined"
  ) {
    lastObservedTheme = getCurrentCelestiteTheme();
    themeObserver = new MutationObserver(() => {
      const next = getCurrentCelestiteTheme();
      if (next === lastObservedTheme) return;
      lastObservedTheme = next;
      for (const cb of themeListeners) {
        cb(next);
      }
    });
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme"],
    });
  }

  return () => {
    themeListeners.delete(listener);
    if (themeListeners.size === 0 && themeObserver) {
      themeObserver.disconnect();
      themeObserver = null;
      lastObservedTheme = null;
    }
  };
}

export interface CreateCelestiteViewHostOptions {
  docId: string;
  getDocPath: () => string;
  getDocumentText: () => string;
  componentModulePath: string;
  inspectDocument: (options: InspectDocumentOptions) => Promise<unknown>;
  renderDocument: (options: RenderDocumentOptions) => Promise<unknown>;
  openLocation: (
    relPath: string,
    line: number,
    character: number,
    options: {
      endLine: number;
      endCharacter: number;
      highlightFlash: boolean;
      preferTextEditorPane: boolean;
    },
  ) => void;
  setHoverHighlight: (
    target: { docId: string; from: number; to: number } | null,
  ) => void;
  subscribeDocumentChange: (listener: (text: string) => void) => () => void;
  getTheme?: () => CelestiteThemeMode;
  subscribeTheme?: (
    listener: (theme: CelestiteThemeMode) => void,
  ) => () => void;
  assetResolver?: Pick<
    AssetUrlResolver,
    "workspaceFileUrl" | "isWorkspaceAssetUrl"
  >;
}

export interface CelestiteViewHostController {
  readonly host: CelestiteViewHost;
  emitCursor(line: number, column: number): void;
  dispose(): void;
}

export const DEFAULT_PACKAGE_VIEW_INSPECT_STAGES: (
  "ast" | "lowered" | "evaluated"
)[] = ["evaluated"];
export const DEFAULT_PACKAGE_VIEW_INSPECT_MAX_NODES = 100_000;

/**
 * Constructs a `CelestiteViewHost` v1 instance with cached offset indexing and
 * automatic subscription cleanup when the host is disposed.
 */
export function createCelestiteViewHost(
  options: CreateCelestiteViewHostOptions,
): CelestiteViewHostController {
  const getTheme = options.getTheme ?? getCurrentCelestiteTheme;
  const subscribeTheme = options.subscribeTheme ?? subscribeCelestiteTheme;

  const cleanups = new Set<() => void>();
  const cursorListeners = new Set<(cursor: CelestiteCursorInfo) => void>();
  let disposed = false;
  let cachedText: string | null = null;
  let cachedIndex: SourceOffsetIndex | null = null;
  let lastCursorKey = "";

  const getOffsetIndex = (): SourceOffsetIndex => {
    const text = options.getDocumentText();
    if (cachedText !== text || !cachedIndex) {
      cachedText = text;
      cachedIndex = createSourceOffsetIndex(text);
    }
    return cachedIndex;
  };

  const trackCleanup = (unsub: () => void): (() => void) => {
    if (disposed) {
      unsub();
      return () => undefined;
    }
    let called = false;
    const wrapped = () => {
      if (called) return;
      called = true;
      cleanups.delete(wrapped);
      unsub();
    };
    cleanups.add(wrapped);
    return wrapped;
  };

  const host: CelestiteViewHost = {
    protocolVersion: CELESTITE_VIEW_PROTOCOL_VERSION,
    get docPath() {
      return options.getDocPath();
    },
    docId: options.docId,
    componentModulePath: options.componentModulePath,
    get theme() {
      return getTheme();
    },
    getDocumentText() {
      return options.getDocumentText();
    },
    inspectDocument(inspectOpts) {
      return options.inspectDocument({
        text: options.getDocumentText(),
        stages:
          inspectOpts?.stages && inspectOpts.stages.length > 0
            ? inspectOpts.stages
            : [...DEFAULT_PACKAGE_VIEW_INSPECT_STAGES],
        maxNodes:
          inspectOpts?.maxNodes ?? DEFAULT_PACKAGE_VIEW_INSPECT_MAX_NODES,
        ...(inspectOpts?.selector !== undefined
          ? { selector: inspectOpts.selector }
          : {}),
      });
    },
    renderDocument(renderOpts) {
      return options.renderDocument({
        text: options.getDocumentText(),
        ...(renderOpts?.sourceMap !== undefined
          ? { sourceMap: renderOpts.sourceMap }
          : {}),
      });
    },
    resolveAssetUrl(path, assetOpts) {
      return resolvePackageViewAssetUrl(
        options.getDocPath(),
        path,
        assetOpts,
        options.assetResolver,
      );
    },
    revealSource(span) {
      if (disposed || !span) return;
      const docPath = options.getDocPath();
      if (!docPath) return;
      const resolved = resolveSourceSpan(
        options.getDocumentText(),
        span,
        getOffsetIndex(),
      );
      if (!resolved) return;
      options.openLocation(
        docPath,
        resolved.startLine,
        resolved.startCharacter,
        {
          endLine: resolved.endLine,
          endCharacter: resolved.endCharacter,
          highlightFlash: true,
          preferTextEditorPane: true,
        },
      );
    },
    hoverSource(span) {
      if (disposed || !span) {
        options.setHoverHighlight(null);
        return;
      }
      const resolved = resolveSourceSpan(
        options.getDocumentText(),
        span,
        getOffsetIndex(),
      );
      if (!resolved) {
        options.setHoverHighlight(null);
        return;
      }
      options.setHoverHighlight({
        docId: options.docId,
        from: resolved.utf16From,
        to: resolved.utf16To,
      });
    },
    onDocumentChange(listener) {
      if (disposed) return () => undefined;
      return trackCleanup(
        options.subscribeDocumentChange((text) => {
          if (!disposed) listener(text);
        }),
      );
    },
    onCursorChange(listener) {
      if (disposed) return () => undefined;
      cursorListeners.add(listener);
      return trackCleanup(() => {
        cursorListeners.delete(listener);
      });
    },
    onThemeChange(listener) {
      if (disposed) return () => undefined;
      return trackCleanup(
        subscribeTheme((theme) => {
          if (!disposed) listener(theme);
        }),
      );
    },
  };

  const emitCursor = (line: number, column: number): void => {
    if (disposed || cursorListeners.size === 0) return;
    const utf8Offset = getOffsetIndex().lineColToUtf8(line, column);
    const key = `${line}:${column}:${utf8Offset}`;
    if (key === lastCursorKey) return;
    lastCursorKey = key;
    const payload: CelestiteCursorInfo = { line, column, utf8Offset };
    for (const listener of Array.from(cursorListeners)) {
      if (!disposed) listener(payload);
    }
  };

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    for (const cleanup of Array.from(cleanups)) {
      try {
        cleanup();
      } catch {
        // Ignore listener cleanup errors during disposal
      }
    }
    cleanups.clear();
    cursorListeners.clear();
    options.setHoverHighlight(null);
  };

  return { host, emitCursor, dispose };
}

export interface PackageViewLookupClient {
  getDocumentPackageViews(relPath: string): DiscoveredPackageView[];
  getPackageViewByEditorId(
    editorId: string,
    relPath?: string,
  ): DiscoveredPackageView | undefined;
}

function getNoteDocPath(doc: NoteDocument): string {
  return doc.folder ? `${doc.folder}/${doc.name}` : doc.name;
}

/**
 * Creates a generic `DynamicEditorProviderSource` backed by Notist
 * package-declared `celestiteView` / `celestiteViews` exports.
 */
export function createNotistPackageViewProviderSource(
  getClient: () => PackageViewLookupClient,
  renderView: (ctx: EditorContext, editorId: string) => JSX.Element,
): DynamicEditorProviderSource {
  const buildProvider = (
    editorId: string,
    title: string,
    description?: string,
  ): EditorProviderDefinition => ({
    id: editorId,
    label: title,
    ...(description ? { description } : {}),
    role: "option",
    isTextEditor: false,
    supportsSplitView: true,
    canOpen: (doc) => !doc.virtualUri && isNotistInspectablePath(doc.name),
    render: (ctx) => renderView(ctx, editorId),
  });

  return {
    getProvidersForDoc(doc) {
      if (doc.virtualUri || !isNotistInspectablePath(doc.name)) return [];
      const relPath = getNoteDocPath(doc);
      if (!relPath) return [];
      return getClient()
        .getDocumentPackageViews(relPath)
        .map((view) =>
          buildProvider(
            view.editorId,
            view.definition.title,
            view.definition.description,
          ),
        );
    },
    getProviderById(editorId) {
      if (!isNotistPackageViewEditorId(editorId)) return undefined;
      const discovered = getClient().getPackageViewByEditorId(editorId);
      if (discovered) {
        return buildProvider(
          discovered.editorId,
          discovered.definition.title,
          discovered.definition.description,
        );
      }
      const viewKey = parseNotistPackageViewKey(editorId) ?? editorId;
      const colonIdx = viewKey.lastIndexOf(":");
      const fallbackLabel =
        colonIdx >= 0 && colonIdx < viewKey.length - 1
          ? viewKey.slice(colonIdx + 1)
          : viewKey;
      return buildProvider(editorId, fallbackLabel);
    },
  };
}
