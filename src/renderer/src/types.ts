export interface NoteDocument {
  id: string;
  /** File name including extension, e.g. "architecture.md" */
  name: string;
  /** Parent folder path relative to workspace root, e.g. "notes" or "" */
  folder: string;
  /** Display title at top of editor */
  title: string;
  /** Saved content snapshot */
  savedContent: string;
  /** Live working content */
  content: string;
  /** Document format label for status bar */
  format: "Markdown" | "Plain text";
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

export interface CursorPosition {
  line: number;
  column: number;
}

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
  | { kind: "file"; docId: string; folder: string };

export interface ContextMenuState {
  x: number;
  y: number;
  target: ContextMenuTarget;
}
