import type { LspDiagnostic } from "../../../shared/lsp";

export interface Utf16Range {
  from: number;
  to: number;
}

export interface TaskCheckbox {
  span: Utf16Range;
  checked: boolean;
}

export type WidgetSlotKind =
  | "math-inline"
  | "math-block"
  | "table"
  | "image"
  | "notist-block-expr"
  | "notist-inline-expr";

export type EditorDecorKind =
  | { type: "heading"; level: number }
  | { type: "strong" }
  | { type: "emph" }
  | { type: "strike" }
  | { type: "underline" }
  | { type: "inline-code" }
  | { type: "link"; target: string; wiki: boolean }
  | { type: "quote"; line_markers: Utf16Range[] }
  | {
      type: "list-item";
      ordered: boolean;
      marker: Utf16Range;
      checkbox: TaskCheckbox | null;
    }
  | {
      type: "code-block";
      lang: string;
      open_fence: Utf16Range;
      close_fence: Utf16Range | null;
      info_span: Utf16Range | null;
    }
  | { type: "divider" }
  | { type: "notist-import" }
  | { type: "notist-attr"; is_doc: boolean }
  | { type: "comment"; is_block?: boolean }
  | {
      type: "widget-slot";
      slot_id: number;
      slot_kind: WidgetSlotKind;
      is_block: boolean;
    };

export interface EditorDecor {
  kind: EditorDecorKind;
  span: Utf16Range;
  markers: Utf16Range[];
  content: Utf16Range | null;
}

export interface WidgetSlot {
  id: number;
  kind: WidgetSlotKind;
  span: Utf16Range;
  is_block: boolean;
}

export interface EditorDocument {
  version?: number | null;
  decors: EditorDecor[];
  widget_slots: WidgetSlot[];
}

export type MathRenderMode = "raw" | "html";

export interface WidgetRenderOptions {
  assetBaseUrl?: string;
  mathMode?: MathRenderMode;
}

export interface PreviewWidgetItem {
  slotId: number;
  kind: WidgetSlotKind;
  isBlock: boolean;
  from: number;
  to: number;
  html: string | null;
  error: string | null;
}

export interface RequiredComponent {
  tag: string;
  modulePath: string;
  name: string;
  entryPath?: string | null;
  scriptCandidates: string[];
  /** Optional content fingerprint for the component's asset bundle provided by `notist lsp`. */
  assetHash?: string | null;
}

export interface PreviewWidgetsOutput {
  version?: number | null;
  widgets: PreviewWidgetItem[];
  components: RequiredComponent[];
}

export interface RenderedHeading {
  level: number;
  id: string;
  text: string;
  line?: number;
}

export interface RenderDocumentOptions {
  text?: string;
  mathMode?: MathRenderMode;
  sourceMap?: boolean;
}

export interface RenderDocumentDiagnostic {
  severity?: number;
  message?: string;
}

export interface RenderDocumentResponse {
  version?: number | null;
  html: string | null;
  title: string | null;
  headings: RenderedHeading[];
  components: RequiredComponent[];
  error: string | null;
  diagnostics?: RenderDocumentDiagnostic[];
  missingImports: string[];
  missingData: string[];
  missingAssets?: string[];
  packageAssets?: string[];
}

export interface ReadPackageAssetResponse {
  assetPath: string;
  mimeType: string;
  encoding: "base64" | string;
  content: string;
}

export interface ReadVirtualDocumentResponse {
  uri: string;
  text: string;
  readOnly: boolean;
}

export type InspectStage = "ast" | "lowered" | "evaluated";

export interface InspectLineRange {
  /** 1-based inclusive start line */
  startLine?: number;
  /** 1-based inclusive end line */
  endLine?: number;
}

export interface InspectDocumentOptions {
  /** Transient source text (Layer 3); when omitted, uses Layer 2 open LSP buffer or disk */
  text?: string;
  stages?: InspectStage[];
  lineRange?: InspectLineRange;
  /** `notist::query` selector (`<id|tag|ctor|function|level>:<value>`) for evaluated stage */
  selector?: string;
  maxNodes?: number;
}

export interface InspectStages {
  ast?: unknown;
  lowered?: unknown;
  evaluated?: unknown;
}

export interface InspectPackageAsset {
  packageId: string;
  relPath: string;
  assetPath: string;
  assetHash?: string | null;
}

export interface InspectDependencyEntry {
  alias?: string;
  name?: string;
  packageId?: string;
  id?: string;
  modulePath?: string;
  entryModule?: string;
  entry?: string;
}

export type InspectDependencies =
  | Record<string, string | InspectDependencyEntry>
  | InspectDependencyEntry[];

export interface InspectDocumentResponse {
  version: number | null;
  projectRoot: string;
  stages: InspectStages;
  diagnostics: LspDiagnostic[];
  truncated: boolean;
  missingImports?: string[];
  missingData?: string[];
  dependencies?: InspectDependencies;
  packageAssets?: InspectPackageAsset[];
}

export interface NotistLspLivePreviewCaps {
  protocolVersion: number;
  editorDecor: boolean;
  evalWidgets: boolean;
  renderDocument: boolean;
  inspectDocument: boolean;
  readPackageAsset: boolean;
  readVirtualDocument: boolean;
}

export type {
  CelestiteCursorInfo,
  CelestiteThemeMode,
  CelestiteViewDefinition,
  CelestiteViewHost,
  CelestiteViewInstance,
  CelestiteViewMountable,
  DeclaredViewAnnotation,
  DiscoveredPackageView,
  NotistComponentModule,
  ResolvedSourceSpan,
  SourceSpan,
} from "./packageViews";
