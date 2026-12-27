import type { JSX } from "@solidjs/web";
import { highlightCodeBlocks } from "../highlighting/client";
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
import {
  getWorkspaceAssetBaseUrl,
  isPackageMountPath,
  isSafeNotistAssetRelPath,
  normalizeNotistRelPath,
} from "./protocol";
import type {
  AttrsWire,
  BlockWire,
  CodeBlockRef,
  DataStructWire,
  DataWire,
  DocumentHeading,
  EvaluateDocumentResponse,
  InlineWire,
  InspectDependencies,
  InspectDependencyEntry,
  InspectDocumentOptions,
  InspectDocumentResponse,
  InspectPackageAsset,
  PackageMountEntry,
  ReadPackageAssetResponse,
  RenderDocumentOptions,
  RenderManifest,
  RequiredComponent,
  ResourcePathWire,
  VisibleAnchors,
  WasmRenderDocumentOptions,
  WasmRenderDocumentResult,
  WasmRenderOptions,
} from "./types";
import {
  getNotistHtmlWasmSync,
  mergeRenderHooksWithDefaults,
  type NotistHtmlWasmModule,
} from "./wasmRenderer";

export const CELESTITE_VIEW_PROTOCOL_VERSION = 2 as const;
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

export interface CelestiteHtmlRenderer {
  sectionize(doc: BlockWire): BlockWire;
  renderDocument(
    doc: BlockWire,
    options?: Partial<WasmRenderDocumentOptions>,
  ): WasmRenderDocumentResult;
  renderBlock(block: BlockWire, options?: Partial<WasmRenderOptions>): string;
  renderInline(
    inline: InlineWire,
    options?: Partial<WasmRenderOptions>,
  ): string;
  collectHeadings(doc: BlockWire, source?: string): DocumentHeading[];
  collectVisibleAnchors(doc: BlockWire, source?: string): VisibleAnchors;
  collectCodeBlocks(doc: BlockWire): CodeBlockRef[];
  getStatusCss(): string;
  readAttrDict(node: { attrs?: AttrsWire }): Record<string, DataWire>;
  readAnnotations(
    node: { attrs?: AttrsWire },
    typeId?: string,
  ): DataStructWire[];
  highlightCodeBlocks(
    blocks: ReadonlyArray<{ lang: string; text: string }>,
  ): Promise<Record<string, string>>;
}

export interface CelestiteViewHost {
  readonly protocolVersion: 2;
  readonly docPath: string;
  readonly docId: string;
  readonly componentModulePath: string;
  readonly theme: CelestiteThemeMode;
  getDocumentText(): string;
  evaluateDocument(): Promise<EvaluateDocumentResponse | null>;
  readonly htmlRenderer: CelestiteHtmlRenderer;
  ensureComponents(
    components?: readonly RequiredComponent[],
  ): Promise<Map<string, string>>;
  resolveResourcePath(path: ResourcePathWire): string;
  readPackageAsset(assetPath: string): Promise<ReadPackageAssetResponse | null>;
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

export interface CelestiteViewMountable {
  id?: string;
  title?: string;
  description?: string;
  mount(
    container: HTMLElement,
    host: CelestiteViewHost,
  ): CelestiteViewInstance | Promise<CelestiteViewInstance>;
}

export interface NotistComponentModule {
  default?: CustomElementConstructor | CelestiteViewMountable;
  celestiteView?: unknown;
  celestiteViews?: unknown;
}

export interface DeclaredViewAnnotation {
  id: string;
  title: string;
  viewKey: string;
  assetPath: string;
  assetHash?: string;
  componentModulePath: string;
  packageId?: string;
  packageRelPath?: string;
}

export interface DiscoveredPackageView {
  viewKey: string;
  editorId: string;
  componentTag: string;
  componentModulePath: string;
  componentName: string;
  entryPath?: string;
  source?: "view-annotation" | "component";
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

export function slugifyViewId(title: string): string {
  const slug = title
    .normalize("NFKC")
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/g, "");
  return slug || "view";
}

export function buildDeclaredViewKey(viewId: string): string {
  return `view:${viewId.trim()}`;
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

export function isCelestiteViewMountable(
  value: unknown,
): value is CelestiteViewMountable {
  if (!value || typeof value !== "object") return false;
  const rec = value as Record<string, unknown>;
  if (rec.id !== undefined && typeof rec.id !== "string") return false;
  if (rec.title !== undefined && typeof rec.title !== "string") return false;
  if (rec.description !== undefined && typeof rec.description !== "string") {
    return false;
  }
  return typeof rec.mount === "function";
}

export function isCelestiteViewDefinition(
  value: unknown,
): value is CelestiteViewDefinition {
  if (!isCelestiteViewMountable(value)) return false;
  const rec = value as unknown as Record<string, unknown>;
  if (typeof rec.id !== "string" || rec.id.trim().length === 0) return false;
  if (typeof rec.title !== "string" || rec.title.trim().length === 0) {
    return false;
  }
  return true;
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

/**
 * Extracts the mountable view definition for a `@!View { id, title, entry }`
 * annotation from its dynamically imported ESM module.
 *
 * Resolution priority:
 * 1. `celestiteView` / `celestiteViews` matching `meta.id`, else the first
 *    valid mountable entry among them.
 * 2. `export default` when it is itself a `{ mount(container, host) }` object
 *    (ignoring class constructors such as Custom Elements).
 */
export function extractCelestiteViewForAnnotation(
  mod: NotistComponentModule | null | undefined,
  meta: { id: string; title: string },
): CelestiteViewDefinition | null {
  if (!mod || typeof mod !== "object") return null;

  const targetId = meta.id.trim();
  const targetTitle = meta.title.trim();
  if (!targetId || !targetTitle) return null;

  const namedCandidates: CelestiteViewMountable[] = [];
  if (isCelestiteViewMountable(mod.celestiteView)) {
    namedCandidates.push(mod.celestiteView);
  }
  if (Array.isArray(mod.celestiteViews)) {
    for (const item of mod.celestiteViews) {
      if (isCelestiteViewMountable(item)) {
        namedCandidates.push(item);
      }
    }
  }

  let picked: CelestiteViewMountable | undefined = namedCandidates.find(
    (c) => typeof c.id === "string" && c.id.trim() === targetId,
  );
  if (!picked && namedCandidates.length > 0) {
    picked = namedCandidates[0];
  }
  if (!picked && isCelestiteViewMountable(mod.default)) {
    picked = mod.default;
  }
  if (!picked) return null;

  return {
    id: targetId,
    title: targetTitle,
    ...(picked.description !== undefined
      ? { description: picked.description }
      : {}),
    mount: picked.mount.bind(picked),
  };
}

interface NormalizedInspectDependency {
  alias?: string;
  name?: string;
  packageId?: string;
  modulePath?: string;
  entry?: string;
}

function normalizeModulePathKey(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const clean = raw.trim().replace(/\\/g, "/");
  return clean || undefined;
}

function inferPackageIdFromModulePath(modPath: string): string | undefined {
  if (modPath.startsWith("path+")) {
    const hashIdx = modPath.indexOf("#");
    if (hashIdx > "path+".length) {
      return modPath.slice(0, hashIdx);
    }
    return modPath;
  }
  if (modPath.endsWith(".not")) {
    const slashIdx = modPath.lastIndexOf("/");
    if (slashIdx > 0) {
      return modPath.slice(0, slashIdx);
    }
  }
  return undefined;
}

function normalizeInspectDependencies(
  deps: InspectDependencies | undefined,
): NormalizedInspectDependency[] {
  if (!deps || typeof deps !== "object") return [];
  const out: NormalizedInspectDependency[] = [];

  const pushEntry = (
    raw: InspectDependencyEntry,
    fallbackKey?: string,
  ): void => {
    const modulePath = normalizeModulePathKey(
      raw.modulePath ?? raw.entryModule,
    );
    const packageId =
      normalizeModulePathKey(raw.packageId ?? raw.id) ??
      (modulePath ? inferPackageIdFromModulePath(modulePath) : undefined);
    const alias =
      typeof raw.alias === "string" && raw.alias.trim()
        ? raw.alias.trim()
        : fallbackKey;
    const name =
      typeof raw.name === "string" && raw.name.trim()
        ? raw.name.trim()
        : undefined;
    const entry =
      typeof raw.entry === "string" && raw.entry.trim()
        ? normalizeNotistRelPath(raw.entry)
        : undefined;
    if (!alias && !name && !packageId && !modulePath) return;
    out.push({ alias, name, packageId, modulePath, entry });
  };

  if (Array.isArray(deps)) {
    for (const item of deps) {
      if (item && typeof item === "object") {
        pushEntry(item);
      }
    }
    return out;
  }

  for (const [rawKey, value] of Object.entries(deps)) {
    const key = rawKey.trim();
    if (!key) continue;
    if (typeof value === "string") {
      const normVal = normalizeModulePathKey(value);
      if (!normVal) continue;
      if (normVal.endsWith(".not")) {
        out.push({
          alias: key,
          name: key,
          packageId: inferPackageIdFromModulePath(normVal),
          modulePath: normVal,
        });
      } else {
        out.push({
          alias: key,
          name: key,
          packageId: normVal,
        });
      }
    } else if (value && typeof value === "object") {
      pushEntry(value, key);
    }
  }

  return out;
}

function defaultPackageEntryModulePath(
  packageId: string,
  entry = "lib.not",
): string {
  const cleanPkg = packageId.trim().replace(/\\/g, "/");
  if (!cleanPkg) return "";
  if (cleanPkg.endsWith(".not")) return cleanPkg;
  const cleanEntry = normalizeNotistRelPath(entry) || "lib.not";
  if (cleanPkg.startsWith("path+")) {
    return `${cleanPkg}#${cleanEntry}`;
  }
  return `${cleanPkg}/${cleanEntry}`;
}

function collectExactCelestiteViewTypeIds(
  deps: readonly NormalizedInspectDependency[],
): Set<string> {
  const exact = new Set<string>();
  for (const dep of deps) {
    const isCelestite = dep.alias === "celestite" || dep.name === "celestite";
    if (!isCelestite) continue;

    if (dep.modulePath) {
      exact.add(`${dep.modulePath}::View`);
      if (!dep.modulePath.endsWith(".not")) {
        exact.add(
          `${defaultPackageEntryModulePath(dep.modulePath, dep.entry)}::View`,
        );
      }
    }
    if (dep.packageId) {
      exact.add(`${dep.packageId}::View`);
      exact.add(
        `${defaultPackageEntryModulePath(dep.packageId, dep.entry)}::View`,
      );
    }
  }
  return exact;
}

const CELESTITE_VIEW_FALLBACK_RE =
  /(?:^|[+/])celestite(?:\.git)?(?:#[^/]*)?\/lib\.not::View$/;

function isBuiltinNotistViewModule(rawModule: string): boolean {
  const norm = rawModule.trim().replace(/\\/g, "/");
  return (
    norm === "notist/view" ||
    norm === "notist/view/lib.not" ||
    norm === "notist/view#lib.not" ||
    norm === "notist-builtin:///view" ||
    norm === "notist-builtin:///view/lib.not" ||
    norm.endsWith("/notist/view/lib.not") ||
    norm.endsWith("/notist/view")
  );
}

function isCelestiteViewAnnotationType(
  rawType: string,
  exactTypes: ReadonlySet<string>,
): boolean {
  const norm = rawType.trim().replace(/\\/g, "/");
  if (!norm) return false;
  if (
    norm === "notist/view::View" ||
    norm === "notist/view/lib.not::View" ||
    norm === "notist/view#lib.not::View" ||
    norm === "notist-builtin:///view::View" ||
    norm === "notist-builtin:///view/lib.not::View"
  ) {
    return true;
  }
  if (exactTypes.size > 0 && exactTypes.has(norm)) {
    return true;
  }
  if (exactTypes.size > 0) {
    return false;
  }
  return (
    norm === "celestite::View" ||
    norm.endsWith("/celestite::View") ||
    norm === "celestite/lib.not::View" ||
    norm.endsWith("/celestite/lib.not::View") ||
    norm === "celestite#lib.not::View" ||
    norm.endsWith("/celestite#lib.not::View") ||
    norm.endsWith("+celestite#lib.not::View") ||
    CELESTITE_VIEW_FALLBACK_RE.test(norm)
  );
}

function isDeclaredViewStruct(
  item: DataStructWire,
  exactCelestiteTypes: ReadonlySet<string>,
): boolean {
  if (item.name !== "View") return false;
  if (isBuiltinNotistViewModule(item.module)) return true;
  return isCelestiteViewAnnotationType(
    `${item.module}::${item.name}`,
    exactCelestiteTypes,
  );
}

function readNamedStructField(
  fields: readonly [string, DataWire][],
  key: string,
): DataWire | undefined {
  for (const [k, v] of fields) {
    if (k === key) return v;
  }
  return undefined;
}

/**
 * Extracts `@!View { id, title, entry }` document-level annotations directly
 * from a lossless `EvaluateDocumentResponse` (`notist/evaluateDocument`).
 * Recognizes both built-in `notist/view::View` and legacy `celestite::View`,
 * resolving `ResourcePathWire` entries accurately via `manifest.verifiedPackageMounts`.
 */
export function extractDeclaredViewsFromEvaluate(
  res: EvaluateDocumentResponse | null | undefined,
): DeclaredViewAnnotation[] {
  if (!res || !res.ir || typeof res.ir !== "object") return [];
  const attrs = res.ir.attrs;
  if (!Array.isArray(attrs) || attrs.length === 0) return [];

  const manifest = res.manifest ?? {};
  const normalizedDeps = normalizeInspectDependencies(manifest.dependencies);
  const exactCelestiteTypes = collectExactCelestiteViewTypeIds(normalizedDeps);

  const mountsByKey = new Map<string, PackageMountEntry>();
  if (Array.isArray(manifest.verifiedPackageMounts)) {
    for (const mount of manifest.verifiedPackageMounts) {
      if (!mount || typeof mount !== "object") continue;
      const pkgId =
        typeof mount.packageId === "string" ? mount.packageId.trim() : "";
      const rel =
        typeof mount.rel === "string" ? normalizeNotistRelPath(mount.rel) : "";
      const mountRel =
        typeof mount.mountRel === "string"
          ? normalizeNotistRelPath(mount.mountRel)
          : "";
      if (!pkgId || !rel || !mountRel) continue;
      mountsByKey.set(`${pkgId}\0${rel}`, {
        packageId: pkgId,
        rel,
        mountRel,
      });
    }
  }

  const assetHashByEntry = new Map<string, string>();
  if (Array.isArray(manifest.components)) {
    for (const comp of manifest.components) {
      if (!comp?.entryPath || !comp.assetHash) continue;
      assetHashByEntry.set(
        normalizeNotistRelPath(comp.entryPath),
        comp.assetHash,
      );
    }
  }

  const vrootPrefix =
    typeof manifest.vrootPrefix === "string"
      ? normalizeNotistRelPath(manifest.vrootPrefix)
      : "";

  const declared: DeclaredViewAnnotation[] = [];
  const seenKeys = new Set<string>();

  for (const attr of attrs) {
    if (!attr || attr.type !== "struct" || attr.structKind !== "named") {
      continue;
    }
    if (!isDeclaredViewStruct(attr, exactCelestiteTypes)) {
      continue;
    }

    const titleData = readNamedStructField(attr.fields, "title");
    const title = titleData?.type === "string" ? titleData.value.trim() : "";
    if (!title) continue;

    const idData = readNamedStructField(attr.fields, "id");
    const rawId = idData?.type === "string" ? idData.value.trim() : "";
    const id = rawId || slugifyViewId(title);
    const viewKey = buildDeclaredViewKey(id);
    if (seenKeys.has(viewKey)) continue;

    const entryData = readNamedStructField(attr.fields, "entry");
    if (!entryData) continue;

    if (entryData.type === "string") {
      const cleanRel = normalizeWorkspaceRelPath(entryData.value.trim());
      if (!cleanRel || !isSafeNotistAssetRelPath(cleanRel)) continue;
      const resolvedRel = vrootPrefix ? `${vrootPrefix}/${cleanRel}` : cleanRel;
      seenKeys.add(viewKey);
      declared.push({
        id,
        title,
        viewKey,
        assetPath: resolvedRel,
        componentModulePath: "",
      });
    } else if (entryData.type === "path") {
      const rp = entryData.value;
      if (rp.root === "workspace") {
        const cleanRel = normalizeWorkspaceRelPath(rp.rel.trim());
        if (!cleanRel || !isSafeNotistAssetRelPath(cleanRel)) continue;
        const resolvedRel = vrootPrefix
          ? `${vrootPrefix}/${cleanRel}`
          : cleanRel;
        seenKeys.add(viewKey);
        declared.push({
          id,
          title,
          viewKey,
          assetPath: resolvedRel,
          componentModulePath: "",
        });
      } else if (rp.root === "package") {
        const pkgId = rp.package.trim();
        const pkgRel = normalizeNotistRelPath(rp.rel);
        if (!pkgId || !pkgRel || !isSafeNotistAssetRelPath(pkgRel)) continue;
        const mount = mountsByKey.get(`${pkgId}\0${pkgRel}`);
        if (!mount) continue;
        if (
          !isPackageMountPath(mount.mountRel) ||
          !isSafeNotistAssetRelPath(mount.mountRel)
        ) {
          continue;
        }
        const assetHash = assetHashByEntry.get(mount.mountRel);
        const componentModulePath = resolvePackageModulePathFromDeps(
          pkgId,
          normalizedDeps,
        );
        seenKeys.add(viewKey);
        declared.push({
          id,
          title,
          viewKey,
          assetPath: mount.mountRel,
          ...(assetHash ? { assetHash } : {}),
          componentModulePath,
          packageId: pkgId,
          packageRelPath: pkgRel,
        });
      }
    }
  }

  return declared;
}

function resolvePackageModulePathFromDeps(
  packageId: string,
  deps: readonly NormalizedInspectDependency[],
): string {
  const cleanPkg = packageId.trim().replace(/\\/g, "/");
  if (!cleanPkg) return "";
  for (const dep of deps) {
    const matchesPkg =
      dep.packageId === cleanPkg ||
      dep.modulePath === cleanPkg ||
      dep.modulePath?.startsWith(`${cleanPkg}#`) ||
      dep.modulePath?.startsWith(`${cleanPkg}/`);
    if (!matchesPkg) continue;
    if (dep.modulePath) return dep.modulePath;
    if (dep.entry) return defaultPackageEntryModulePath(cleanPkg, dep.entry);
  }
  return defaultPackageEntryModulePath(cleanPkg);
}

/**
 * Returns true if a `notist/inspectDocument({ stages: ["evaluated"], maxNodes: 0 })`
 * response should fall back to `maxNodes: 100000` for compatibility with older
 * `notist` builds where `maxNodes: 0` fails or truncates evaluated output.
 */
export function shouldFallbackInspectMaxNodes(
  res: InspectDocumentResponse | null | undefined,
): boolean {
  if (!res) return true;
  const evalStage = res.stages?.evaluated;
  if (!evalStage || typeof evalStage !== "object") return true;

  const evalRec = evalStage as Record<string, unknown>;
  if (Array.isArray(evalRec.annotations) && evalRec.annotations.length > 0) {
    return false;
  }
  // Newer `notist` responses include `dependencies` and/or `packageAssets` and
  // always preserve top-level `annotations` even when `maxNodes: 0` truncates blocks.
  if (res.dependencies !== undefined || res.packageAssets !== undefined) {
    return false;
  }
  if (
    res.truncated &&
    (!Array.isArray(evalRec.blocks) || evalRec.blocks.length === 0)
  ) {
    return true;
  }
  return false;
}

/**
 * Extracts Celestite `@!View { id, title, entry }` document-level annotations
 * from a `notist/inspectDocument` response and resolves each `entry`
 * (`ResourcePath`) into a loadable workspace-relative path or
 * `_notist/pkgs/<slug>/<rel>` package asset mount.
 */
export function extractDeclaredViewsFromInspect(
  res: InspectDocumentResponse | null | undefined,
): DeclaredViewAnnotation[] {
  if (!res || typeof res !== "object") return [];
  const evalStage = res.stages?.evaluated;
  if (!evalStage || typeof evalStage !== "object") return [];

  const annotations = (evalStage as Record<string, unknown>).annotations;
  if (!Array.isArray(annotations) || annotations.length === 0) return [];

  const normalizedDeps = normalizeInspectDependencies(res.dependencies);
  const exactCelestiteTypes = collectExactCelestiteViewTypeIds(normalizedDeps);

  const packageAssetsByKey = new Map<string, InspectPackageAsset>();
  if (Array.isArray(res.packageAssets)) {
    for (const item of res.packageAssets) {
      if (!item || typeof item !== "object") continue;
      const pkgId =
        typeof item.packageId === "string" ? item.packageId.trim() : "";
      const rel =
        typeof item.relPath === "string"
          ? normalizeNotistRelPath(item.relPath)
          : "";
      const assetPath =
        typeof item.assetPath === "string"
          ? normalizeNotistRelPath(item.assetPath)
          : "";
      if (!pkgId || !rel || !assetPath) continue;
      packageAssetsByKey.set(`${pkgId}\0${rel}`, {
        packageId: pkgId,
        relPath: rel,
        assetPath,
        assetHash: item.assetHash,
      });
    }
  }

  const declared: DeclaredViewAnnotation[] = [];
  const seenKeys = new Set<string>();

  for (const rawAnn of annotations) {
    if (!rawAnn || typeof rawAnn !== "object") continue;
    const ann = rawAnn as Record<string, unknown>;
    if (typeof ann.$type !== "string") continue;
    if (!isCelestiteViewAnnotationType(ann.$type, exactCelestiteTypes)) {
      continue;
    }

    const fields = ann.fields;
    if (!fields || typeof fields !== "object" || Array.isArray(fields)) {
      continue;
    }
    const fieldRec = fields as Record<string, unknown>;
    const title =
      typeof fieldRec.title === "string" ? fieldRec.title.trim() : "";
    if (!title) continue;

    const rawId = typeof fieldRec.id === "string" ? fieldRec.id.trim() : "";
    const id = rawId || slugifyViewId(title);
    const viewKey = buildDeclaredViewKey(id);
    if (seenKeys.has(viewKey)) continue;

    const rawEntry = fieldRec.entry;
    if (typeof rawEntry === "string") {
      const cleanRel = normalizeWorkspaceRelPath(rawEntry.trim());
      if (!cleanRel || !isSafeNotistAssetRelPath(cleanRel)) continue;
      seenKeys.add(viewKey);
      declared.push({
        id,
        title,
        viewKey,
        assetPath: cleanRel,
        componentModulePath: "",
      });
    } else if (
      rawEntry &&
      typeof rawEntry === "object" &&
      !Array.isArray(rawEntry)
    ) {
      const entryRec = rawEntry as Record<string, unknown>;
      const packageId =
        typeof entryRec.package === "string" ? entryRec.package.trim() : "";
      const packageRelPath =
        typeof entryRec.path === "string"
          ? normalizeNotistRelPath(entryRec.path)
          : "";
      if (
        !packageId ||
        !packageRelPath ||
        !isSafeNotistAssetRelPath(packageRelPath)
      ) {
        continue;
      }

      const matchedAsset = packageAssetsByKey.get(
        `${packageId}\0${packageRelPath}`,
      );
      if (!matchedAsset) continue;
      if (
        !isPackageMountPath(matchedAsset.assetPath) ||
        !isSafeNotistAssetRelPath(matchedAsset.assetPath)
      ) {
        continue;
      }

      const assetHash =
        typeof matchedAsset.assetHash === "string" &&
        matchedAsset.assetHash.trim().length > 0
          ? matchedAsset.assetHash.trim()
          : undefined;
      const componentModulePath = resolvePackageModulePathFromDeps(
        packageId,
        normalizedDeps,
      );

      seenKeys.add(viewKey);
      declared.push({
        id,
        title,
        viewKey,
        assetPath: matchedAsset.assetPath,
        ...(assetHash !== undefined ? { assetHash } : {}),
        componentModulePath,
        packageId,
        packageRelPath,
      });
    }
  }

  return declared;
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
 * Resolves a lossless `ResourcePathWire` (`workspace` or `package`) into a
 * renderer-loadable asset URL using `RenderManifest.vrootPrefix` and
 * `RenderManifest.verifiedPackageMounts`.
 */
export function resolvePackageViewResourcePath(
  path: ResourcePathWire,
  manifest?: RenderManifest,
  assetResolver: Pick<
    AssetUrlResolver,
    "workspaceFileUrl" | "isWorkspaceAssetUrl"
  > = getTransport().assets,
): string {
  if (!path || typeof path !== "object") return "";
  if (path.root === "workspace") {
    const cleanRel = normalizeWorkspaceRelPath(path.rel.trim());
    if (!cleanRel || !isSafeNotistAssetRelPath(cleanRel)) return "";
    const vroot =
      typeof manifest?.vrootPrefix === "string"
        ? normalizeNotistRelPath(manifest.vrootPrefix)
        : "";
    const fullRel = vroot ? `${vroot}/${cleanRel}` : cleanRel;
    return assetResolver.workspaceFileUrl(fullRel);
  }
  if (path.root === "package") {
    const pkgId = path.package.trim();
    const rel = normalizeNotistRelPath(path.rel);
    if (!pkgId || !rel || !isSafeNotistAssetRelPath(rel)) return "";
    const mount = manifest?.verifiedPackageMounts?.find(
      (m) => m.packageId === pkgId && normalizeNotistRelPath(m.rel) === rel,
    );
    if (!mount) return "";
    const mountRel = normalizeNotistRelPath(mount.mountRel);
    if (!isPackageMountPath(mountRel) || !isSafeNotistAssetRelPath(mountRel)) {
      return "";
    }
    return assetResolver.workspaceFileUrl(mountRel);
  }
  return "";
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
  evaluateDocument?: () => Promise<EvaluateDocumentResponse | null>;
  ensureComponents?: (
    components: readonly RequiredComponent[],
  ) => Promise<Map<string, string>>;
  readPackageAsset?: (
    assetPath: string,
  ) => Promise<ReadPackageAssetResponse | null>;
  wasmModule?: NotistHtmlWasmModule | null;
  highlightBlocks?: (
    blocks: ReadonlyArray<{ lang: string; text: string }>,
  ) => Promise<Record<string, string>>;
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
  assetBaseUrl?: () => string;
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

function requireWasmModule(
  explicit?: NotistHtmlWasmModule | null,
): NotistHtmlWasmModule {
  const mod = explicit ?? getNotistHtmlWasmSync();
  if (!mod) {
    throw new Error(
      "Notist HTML WASM renderer is not initialized yet. Ensure host awaits getNotistHtmlWasm() before mounting.",
    );
  }
  return mod;
}

/**
 * Constructs a `CelestiteViewHost` v2 instance with pre-bound `htmlRenderer`,
 * cached offset indexing, manifest/tagMap propagation, and automatic cleanup.
 */
export function createCelestiteViewHost(
  options: CreateCelestiteViewHostOptions,
): CelestiteViewHostController {
  const getTheme = options.getTheme ?? getCurrentCelestiteTheme;
  const subscribeTheme = options.subscribeTheme ?? subscribeCelestiteTheme;
  const getAssetBase = options.assetBaseUrl ?? getWorkspaceAssetBaseUrl;
  const runHighlightBlocks = options.highlightBlocks ?? highlightCodeBlocks;

  const cleanups = new Set<() => void>();
  const cursorListeners = new Set<(cursor: CelestiteCursorInfo) => void>();
  let disposed = false;
  let cachedText: string | null = null;
  let cachedIndex: SourceOffsetIndex | null = null;
  let lastCursorKey = "";
  let latestManifest: RenderManifest | undefined = undefined;
  let latestTagMap = new Map<string, string>();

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

  const buildBoundRenderOptions = <
    T extends Partial<WasmRenderOptions> | Partial<WasmRenderDocumentOptions>,
  >(
    override?: T,
  ): T => {
    const effectiveManifest = override?.manifest ?? latestManifest;
    const hooks = mergeRenderHooksWithDefaults({
      manifest: effectiveManifest,
      tagMap: latestTagMap,
      hooks: override?.hooks,
      useHighlightCache: !override?.prehighlighted,
    });
    return {
      manifest: effectiveManifest,
      preset: override?.preset ?? "preview",
      docPath: override?.docPath ?? options.getDocPath(),
      assetBaseUrl:
        override?.assetBaseUrl !== undefined
          ? override.assetBaseUrl
          : getAssetBase(),
      mathMode: override?.mathMode ?? "raw",
      ...override,
      ...(hooks ? { hooks } : {}),
    } as T;
  };

  const htmlRenderer: CelestiteHtmlRenderer = {
    sectionize(doc) {
      return requireWasmModule(options.wasmModule).sectionize(doc);
    },
    renderDocument(doc, renderOpts) {
      const wasm = requireWasmModule(options.wasmModule);
      return wasm.renderDocument(doc, buildBoundRenderOptions(renderOpts));
    },
    renderBlock(block, renderOpts) {
      const wasm = requireWasmModule(options.wasmModule);
      return wasm.renderBlock(block, buildBoundRenderOptions(renderOpts));
    },
    renderInline(inline, renderOpts) {
      const wasm = requireWasmModule(options.wasmModule);
      return wasm.renderInline(inline, buildBoundRenderOptions(renderOpts));
    },
    collectHeadings(doc, source) {
      return requireWasmModule(options.wasmModule).collectHeadings(
        doc,
        source ?? options.getDocumentText(),
      );
    },
    collectVisibleAnchors(doc, source) {
      return requireWasmModule(options.wasmModule).collectVisibleAnchors(
        doc,
        source ?? options.getDocumentText(),
      );
    },
    collectCodeBlocks(doc) {
      return requireWasmModule(options.wasmModule).collectCodeBlocks(doc);
    },
    getStatusCss() {
      return requireWasmModule(options.wasmModule).getStatusCss();
    },
    readAttrDict(node) {
      return requireWasmModule(options.wasmModule).readAttrDict(node);
    },
    readAnnotations(node, typeId) {
      return requireWasmModule(options.wasmModule).readAnnotations(
        node,
        typeId,
      );
    },
    highlightCodeBlocks(blocks) {
      return runHighlightBlocks(blocks);
    },
  };

  const ensureComponentsImpl = async (
    components?: readonly RequiredComponent[],
  ): Promise<Map<string, string>> => {
    const list = components ?? latestManifest?.components ?? [];
    if (!options.ensureComponents || list.length === 0) {
      return new Map(latestTagMap);
    }
    const tagMap = await options.ensureComponents(list);
    latestTagMap = new Map(tagMap);
    return new Map(tagMap);
  };

  const evaluateDocumentImpl =
    async (): Promise<EvaluateDocumentResponse | null> => {
      if (!options.evaluateDocument) return null;
      const res = await options.evaluateDocument();
      if (res && !disposed) {
        latestManifest = res.manifest;
        if (res.manifest?.components && res.manifest.components.length > 0) {
          await ensureComponentsImpl(res.manifest.components);
        }
      }
      return res;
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
    evaluateDocument: evaluateDocumentImpl,
    htmlRenderer,
    ensureComponents: ensureComponentsImpl,
    resolveResourcePath(path) {
      return resolvePackageViewResourcePath(
        path,
        latestManifest,
        options.assetResolver,
      );
    },
    readPackageAsset(assetPath) {
      if (!options.readPackageAsset) return Promise.resolve(null);
      return options.readPackageAsset(assetPath);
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
    async renderDocument(renderOpts) {
      const wasm = options.wasmModule ?? getNotistHtmlWasmSync();
      if (options.evaluateDocument && wasm) {
        const evalRes = await evaluateDocumentImpl();
        if (evalRes) {
          if (evalRes.error || !evalRes.ir) {
            return {
              version: evalRes.version,
              html: null,
              title: evalRes.title,
              headings: [],
              components: evalRes.manifest?.components ?? [],
              error: evalRes.error,
              missingImports: evalRes.missingImports ?? [],
              missingData: evalRes.missingData ?? [],
              missingAssets: evalRes.manifest?.missingAssets ?? [],
              packageAssets: evalRes.manifest?.packageAssets ?? [],
            };
          }
          const rendered = htmlRenderer.renderDocument(evalRes.ir, {
            manifest: evalRes.manifest,
            source: options.getDocumentText(),
            sourceMap: Boolean(renderOpts?.sourceMap),
          });
          return {
            version: evalRes.version,
            html: rendered.html,
            title: evalRes.title,
            headings: rendered.headings,
            components: evalRes.manifest?.components ?? [],
            error: null,
            missingImports: evalRes.missingImports ?? [],
            missingData: evalRes.missingData ?? [],
            missingAssets: evalRes.manifest?.missingAssets ?? [],
            packageAssets: evalRes.manifest?.packageAssets ?? [],
          };
        }
      }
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
