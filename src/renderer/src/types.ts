export interface NoteDocument {
  id: string;
  /** File name including extension, e.g. "architecture.md" */
  name: string;
  /** Parent folder path relative to workspace root, e.g. "notes" or "" */
  folder: string;
  /** Whether file content has been loaded from disk */
  loaded: boolean;
  /** Saved content snapshot */
  savedContent: string;
  /** Live working content */
  content: string;
  /** Optional LSP virtual URI (e.g. `notist-builtin:///...`, `notist-git:///...`) */
  virtualUri?: string;
  /** True for read-only documents that must never be modified or saved to disk */
  readOnly?: boolean;
  /**
   * Latest disk content when the file changed externally while this document
   * had unsaved edits. Null/undefined when no conflict is active.
   */
  externalConflictContent?: string | null;
  /** True when the backing file was deleted externally while still open in a tab. */
  deletedOnDisk?: boolean;
  /** Monotonic revision bumped on external disk updates (used by media/PDF/EML viewers). */
  diskRevision?: number;
}

export interface TreeFolder {
  kind: "folder";
  path: string;
  name: string;
  children: TreeNode[];
}

export interface TreeFile {
  kind: "file";
  docId: string;
  name: string;
  folder: string;
  path: string;
}

export type TreeNode = TreeFolder | TreeFile;

export type ThemeMode = "system" | "light" | "dark";

export type DragPayload =
  { kind: "file"; docId: string } | { kind: "folder"; path: string };

export type InlineCreateState = {
  kind: "file" | "folder";
  parentFolder: string;
};

export type InlineRenameState =
  { kind: "file"; docId: string } | { kind: "folder"; path: string };

export type ContextMenuTarget =
  | { kind: "root" }
  | { kind: "folder"; path: string }
  | { kind: "file"; docId: string; folder: string }
  | { kind: "selection"; items: TreeNode[] };

export interface ContextMenuState {
  x: number;
  y: number;
  target: ContextMenuTarget;
}
