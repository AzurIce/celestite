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
  version?: number | null;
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
  entryPath?: string | null;
  scriptCandidates: string[];
}

export interface PreviewWidgetsOutput {
  version?: number | null;
  widgets: PreviewWidgetItem[];
  components: RequiredComponent[];
}

export interface NotistLspLivePreviewCaps {
  protocolVersion: number;
  editorDecor: boolean;
  evalWidgets: boolean;
}
