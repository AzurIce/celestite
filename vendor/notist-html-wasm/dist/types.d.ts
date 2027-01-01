export const WIRE_IR_VERSION = 1 as const;

export interface SpanWire {
  start: number;
  end: number;
}

export type TableAlignWire = "none" | "left" | "center" | "right";

export type ResourcePathWire =
  | { root: "workspace"; rel: string }
  | { root: "package"; package: string; rel: string };

export type DataStructWire =
  | { type: "struct"; module: string; name: string; structKind: "unit" }
  | {
      type: "struct";
      module: string;
      name: string;
      structKind: "tuple";
      fields: DataWire[];
    }
  | {
      type: "struct";
      module: string;
      name: string;
      structKind: "named";
      fields: [string, DataWire][];
    };

export type DataWire =
  | { type: "unit" }
  | { type: "bool"; value: boolean }
  | { type: "int"; value: number | string }
  | { type: "float"; value: number | "NaN" | "Infinity" | "-Infinity" }
  | { type: "string"; value: string }
  | { type: "path"; value: ResourcePathWire }
  | { type: "list"; items: DataWire[] }
  | { type: "dict"; entries: [string, DataWire][] }
  | DataStructWire;

export type AttrsWire = DataWire[];

export type CustomValueWire =
  | { kind: "unit" }
  | { kind: "bool"; value: boolean }
  | { kind: "int"; value: number | string }
  | { kind: "float"; value: number | "NaN" | "Infinity" | "-Infinity" }
  | { kind: "string"; value: string }
  | { kind: "path"; value: ResourcePathWire }
  | { kind: "data"; value: DataWire }
  | { kind: "inline"; value: InlineWire }
  | { kind: "block"; value: BlockWire }
  | { kind: "dataList"; items: CustomValueWire[] }
  | { kind: "contentList"; items: CustomValueWire[] };

export interface CustomNodeFieldsWire {
  module: string;
  name: string;
  props: [string, CustomValueWire][];
  defaultSlot?: CustomValueWire;
}

interface NodeCommonWire {
  span: SpanWire;
  attrs?: AttrsWire;
}

export type InlineWire = NodeCommonWire &
  (
    | { kind: "fragment"; children: InlineWire[] }
    | { kind: "text"; value: string }
    | { kind: "strong"; child: InlineWire }
    | { kind: "emph"; child: InlineWire }
    | { kind: "strike"; child: InlineWire }
    | { kind: "underline"; child: InlineWire }
    | { kind: "raw"; value: string }
    | { kind: "math"; value: string }
    | { kind: "link"; target: string; label: InlineWire }
    | { kind: "wikiLink"; target: string; label: InlineWire }
    | { kind: "linkPath"; target: ResourcePathWire; label: InlineWire }
    | { kind: "image"; target: string; alt: string }
    | { kind: "imagePath"; target: ResourcePathWire; alt: string }
    | ({ kind: "custom" } & CustomNodeFieldsWire)
  );

export type BlockWire = NodeCommonWire &
  (
    | { kind: "document"; body: BlockWire }
    | { kind: "fragment"; children: BlockWire[] }
    | { kind: "paragraph"; content: InlineWire }
    | { kind: "heading"; level: number; title: InlineWire }
    | { kind: "callout"; calloutKind: string; body: BlockWire }
    | { kind: "codeBlock"; lang: string; text: string }
    | { kind: "list"; ordered: boolean; start: number; items: BlockWire[] }
    | { kind: "listItem"; body: BlockWire }
    | { kind: "quote"; body: BlockWire }
    | { kind: "divider" }
    | {
        kind: "table";
        headers: InlineWire[];
        alignments: TableAlignWire[];
        rows: InlineWire[][];
      }
    | { kind: "math"; expr: string }
    | ({ kind: "custom" } & CustomNodeFieldsWire)
    | { kind: "div"; body: BlockWire }
    | { kind: "sectionBox"; body: BlockWire }
    | { kind: "section"; heading: BlockWire; body: BlockWire }
  );

export interface PackageMountEntry {
  packageId: string;
  rel: string;
  mountRel: string;
}

export interface RequiredComponent {
  tag: string;
  modulePath: string;
  name: string;
  entryPath: string | null;
  scriptCandidates: string[];
  assetHash?: string;
}

export interface RenderManifest {
  components?: RequiredComponent[];
  componentTags?: Record<string, string>;
  packageAssets?: string[];
  verifiedPackageMounts?: PackageMountEntry[];
  wikilinkHrefs?: Record<string, string>;
  vrootPrefix?: string | null;
  dependencies?: Record<string, string>;
  layoutModuleKey?: string | null;
  missingAssets?: string[];
}

export interface EvalDiskFiles {
  workspaceRoot: string;
  projectRoot: string;
  docPath: string;
  docRelPath: string;
  packageMounts: Record<string, string>;
  componentEntries: Record<string, string>;
}

export interface CliEvaluateDocumentResponse {
  irVersion: number;
  ir: BlockWire | null;
  title: string | null;
  manifest: RenderManifest;
  files: EvalDiskFiles;
  error: string | null;
  missingImports: string[];
  missingData: string[];
}

export interface HtmlAttrPatch {
  id?: string;
  classes?: string[];
  data?: Record<string, string>;
  aria?: Record<string, string>;
  cssVars?: Record<string, string>;
  style?: Record<string, string>;
  attrs?: Record<string, string>;
}

export interface AnnotationContext {
  nodeLevel: "block" | "inline";
  nodeKind: string;
  data: DataStructWire;
}

export type JsAnnotationHandler = (
  ctx: AnnotationContext,
) => HtmlAttrPatch | null | undefined | void;

export interface JsRenderHooks {
  /** Keyed by canonical TypeId: `<module>::<Name>` */
  annotations?: Record<string, JsAnnotationHandler>;
  /** Synchronous code highlighter returning inner HTML or null/undefined to fall back. */
  highlightCode?: (lang: string, text: string) => string | null | undefined;
  /** Synchronous math renderer returning full HTML or null/undefined to fall back. */
  renderMath?: (expr: string, isBlock: boolean) => string | null | undefined;
  /** Override ResourcePath -> URL mapping. */
  resolvePath?: (path: ResourcePathWire) => string | null | undefined;
  /** Override safety check for resolved URLs. */
  isSafeResolvedUrl?: (url: string) => boolean;
  /** Override custom element tag (useful for hot reload / dynamic tags). */
  webComponentTag?: (module: string, name: string) => string | null | undefined;
  /** Override WikiLink href resolution. */
  resolveWikiLink?: (rawTarget: string) => string | null | undefined;
}

export type RenderPreset = "standard" | "preview";
export type MathMode = "raw" | "html";

export interface RenderOptions {
  manifest?: RenderManifest;
  preset?: RenderPreset;
  docPath?: string;
  assetBaseUrl?: string | null;
  enableLayoutAnnotations?: boolean;
  source?: string;
  sourceMap?: boolean;
  mathMode?: MathMode;
  /** Pre-highlighted code HTML map keyed by `makePrehighlightKey(lang, text)` (`${lang}\0${text}`). */
  prehighlighted?: Record<string, string>;
  hooks?: JsRenderHooks;
}

export interface RenderDocumentOptions extends RenderOptions {
  sectionize?: boolean;
  collectCodeBlocks?: boolean;
}

export interface DocumentHeading {
  level: number;
  id: string;
  text: string;
  span: SpanWire;
  line?: number;
}

export interface ExplicitIdAnchor {
  id: string;
  span: SpanWire;
}

export interface VisibleAnchors {
  explicitIds: ExplicitIdAnchor[];
  headings: DocumentHeading[];
  allIds: string[];
}

export interface CodeBlockRef {
  index: number;
  lang: string;
  rawLang: string;
  text: string;
  span: SpanWire;
}

export interface RenderDocumentResult {
  html: string;
  headings: DocumentHeading[];
  codeBlocks?: CodeBlockRef[];
}
