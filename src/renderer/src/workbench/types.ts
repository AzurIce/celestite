import type { JSX } from "@solidjs/web";
import type { ActiveEditorSnapshot } from "@shared/orca";
import type { WorkspaceState } from "../store/workspace";
import type { NoteDocument } from "../types";
import type { TabManager } from "./tabs";

export type DockSide = "left" | "right";

export interface WorkbenchViewContext {
  workspace: WorkspaceState;
  tabs: TabManager;
  side: DockSide;
}

export interface WorkbenchViewBadge {
  count: number;
  tone?: "error" | "warn" | "neutral";
  /** Render a subtle breathing status dot instead of a numeric counter */
  pulse?: boolean;
}

/**
 * Self-contained workbench dock view contribution (sidebar/ribbon widgets).
 */
export interface WorkbenchViewDefinition {
  id: string;
  title: string;
  defaultSide: DockSide;
  icon: () => JSX.Element;
  badge?: (workspace: WorkspaceState) => WorkbenchViewBadge | null;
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
  /** Preview tabs render italic and are replaced when opening another file with single click. */
  preview: boolean;
}

export interface OpenLocationOptions {
  paneId?: string;
  /** Optional 0-based end line for range highlight */
  endLine?: number;
  /** Optional 0-based UTF-16 end character offset for range highlight */
  endCharacter?: number;
  /** Flash a subtle fading highlight over the target range */
  highlightFlash?: boolean;
  /** Prefer jumping in an existing non-inspector text editor pane for this document */
  preferTextEditorPane?: boolean;
}

export interface EditorLocationTarget {
  docId: string;
  /** Optional pane scope so split panes viewing the same document don't both jump. */
  paneId?: string;
  /** 0-based line number */
  line: number;
  /** 0-based UTF-16 character offset */
  character: number;
  /** Optional 0-based end line for range highlight */
  endLine?: number;
  /** Optional 0-based UTF-16 end character offset for range highlight */
  endCharacter?: number;
  /** When true, flash a subtle range highlight that fades out automatically */
  highlightFlash?: boolean;
  seq: number;
}

export interface EditorContext {
  tabId: string;
  paneId: string;
  /** True when this editor belongs to the currently focused pane (for scoping global hotkeys). */
  isActivePane: () => boolean;
  doc: () => NoteDocument | undefined;
  workspace: WorkspaceState;
  /** Report status-bar items for this editor while active. */
  setStatusItems: (items: StatusItem[]) => void;
  /** Optional custom save hook; defaults to workspace.saveDocument. */
  registerSaveHandler: (handler: (() => void) | null) => void;
  /** Open a file within the current Vault and navigate to a 0-based line/character. */
  openLocation: (
    relPath: string,
    line: number,
    character: number,
    options?: OpenLocationOptions,
  ) => void;
  /** Open a read-only LSP virtual document (`notist-builtin:///` or `notist-git:///`) at a 0-based line/character. */
  openVirtualLocation?: (uri: string, line: number, character: number) => void;
  /** Reveal the References / Backlinks dock view. */
  openReferencesView?: () => void;
  /** Open the Orca Bot sidebar attached to the given editor snapshot. */
  askBot?: (snapshot: ActiveEditorSnapshot) => void;
  /** Pending cursor navigation target if any. */
  pendingLocation: () => EditorLocationTarget | null;
  /** Clear a consumed pending navigation target by sequence number. */
  clearPendingLocation: (seq: number) => void;
  /** Retrieve cached ephemeral view state preserved across pane moves/splits. */
  getViewState: <T>() => T | undefined;
  /** Persist ephemeral view state for this tab across pane moves/splits. */
  setViewState: <T>(state: T) => void;
  /** Switch the current tab to another available editor provider. */
  switchEditor?: (editorId: string) => void;
}

/**
 * Non-numeric semantic role for an editor provider:
 * - "default": primary specialized editor for its matched extensions
 * - "option": auxiliary view for its matched extensions (never preempts default)
 * - "fallback": universal catch-all when no specialized default matches
 */
export type EditorRole = "default" | "option" | "fallback";

export interface EditorProviderDefinition {
  id: string;
  label: string;
  role: EditorRole;
  /** Whether the tab host should load UTF-8 file text into memory (default: true). */
  loadsText?: boolean;
  /** Whether this editor is a text/code editor suitable as a source navigation target (default: true when loadsText !== false). */
  isTextEditor?: boolean;
  /** Optional tooltip description shown in the editor view switcher. */
  description?: string;
  /** Whether the view switcher offers a one-click right-split action for this view. */
  supportsSplitView?: boolean;
  /** File extensions without leading dot (e.g. ["md", "markdown"]). */
  extensions?: readonly string[];
  /** Optional custom predicate when extension matching is not sufficient. */
  canOpen?: (doc: NoteDocument) => boolean;
  render: (ctx: EditorContext) => JSX.Element;
}

/**
 * Source of dynamic editor providers discovered at runtime (e.g. Notist
 * package-declared `celestiteView` providers).
 */
export interface DynamicEditorProviderSource {
  getProvidersForDoc: (
    doc: NoteDocument,
  ) => readonly EditorProviderDefinition[];
  getProviderById: (editorId: string) => EditorProviderDefinition | undefined;
}

/**
 * Swappable resolution policy decoupled from concrete editors and tab UI.
 */
export interface EditorResolver {
  getProvider: (editorId: string) => EditorProviderDefinition | undefined;
  /** All editors usable for `doc` (shown directly as switchable views). */
  getAvailableEditors: (doc: NoteDocument) => EditorProviderDefinition[];
  /** Default editor chosen when opening `doc` without explicit override. */
  resolveDefault: (doc: NoteDocument) => EditorProviderDefinition | undefined;
  /** Whether an editor can currently open `doc`. */
  canOpenWith: (editorId: string, doc: NoteDocument) => boolean;
}
