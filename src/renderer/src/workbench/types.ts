import type { JSX } from "@solidjs/web";
import type { WorkspaceState } from "../store/workspace";
import type { NoteDocument } from "../types";
import type { TabManager } from "./tabs";

export type DockSide = "left" | "right";

export interface WorkbenchViewContext {
  workspace: WorkspaceState;
  tabs: TabManager;
  side: DockSide;
}

/**
 * Self-contained workbench dock view contribution (sidebar/ribbon widgets).
 */
export interface WorkbenchViewDefinition {
  id: string;
  title: string;
  defaultSide: DockSide;
  icon: () => JSX.Element;
  render: (ctx: WorkbenchViewContext) => JSX.Element;
}

export interface DockSlotState {
  viewIds: string[];
  activeViewId: string | null;
  open: boolean;
  width: number;
}

export interface StatusItem {
  id: string;
  label: string;
  title?: string;
  onClick?: () => void;
}

export type TabTarget = { kind: "file"; docId: string };

export interface TabInstance {
  id: string;
  editorId: string;
  target: TabTarget;
}

export interface EditorContext {
  tabId: string;
  doc: () => NoteDocument | undefined;
  workspace: WorkspaceState;
  /** Report status-bar items for this editor while active. */
  setStatusItems: (items: StatusItem[]) => void;
  /** Optional custom save hook; defaults to workspace.saveDocument. */
  registerSaveHandler: (handler: (() => void) | null) => void;
}

/**
 * Self-contained tab content plugin.
 * Multiple providers can match the same file; highest priority wins by default,
 * while lower-priority providers (e.g. fallback plain text, priority 0) serve as
 * automatic fallbacks or alternate "Open with" views.
 */
export interface EditorProviderDefinition {
  id: string;
  label: string;
  priority: number;
  isFallback?: boolean;
  canOpen: (doc: NoteDocument) => boolean;
  render: (ctx: EditorContext) => JSX.Element;
}
