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
  decors: EditorDecor[];
  widget_slots: WidgetSlot[];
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
  scriptCandidates: string[];
}

export interface PreviewWidgetsOutput {
  widgets: PreviewWidgetItem[];
  components: RequiredComponent[];
  missingImports: string[];
  missingData: string[];
}

export interface DiagnosticItem {
  from: number;
  to: number;
  phase: "parse" | "type";
  message: string;
}

export interface SymbolItem {
  name: string;
  detail: string | null;
  kind: string;
  from: number;
  to: number;
  children: SymbolItem[];
}

export interface DocAnalysisOutput {
  diagnostics: DiagnosticItem[];
  symbols: SymbolItem[];
}

export interface HoverOutput {
  from: number;
  to: number;
  contents: string;
}

export interface CompletionOutput {
  label: string;
  kind: string;
  detail: string | null;
  from: number;
  to: number;
}
