import { createSignal, For, onSettled, Show } from "solid-js";
import type { GitFileStatus } from "@shared/ipc";
import type { PathDiagnosticSummary } from "../lsp/client";
import { isDocDirty } from "../store/workspace";
import type {
  InlineCreateState,
  InlineRenameState,
  NoteDocument,
  TreeFile,
  TreeFolder,
  TreeNode,
} from "../types";
import { renderFileTypeIcon, renderFolderTypeIcon } from "./FileIcons";
import {
  ChevronDownIcon,
  ChevronRightIcon,
  FileIcon,
  FolderIcon,
} from "./Icons";

interface InlineInputProps {
  initialValue: string;
  placeholder: string;
  selectStem?: boolean;
  onCommit: (value: string) => boolean | Promise<boolean>;
  onCancel: () => void;
}

function InlineNameInput(props: InlineInputProps) {
  const [value, setValue] = createSignal(props.initialValue);
  const [invalid, setInvalid] = createSignal(false);
  let inputEl: HTMLInputElement | undefined;
  let settled = false;

  onSettled(() => {
    if (!inputEl) return;
    inputEl.focus();
    const initial = inputEl.value;
    if (props.selectStem && initial.includes(".")) {
      const dot = initial.lastIndexOf(".");
      inputEl.setSelectionRange(0, dot > 0 ? dot : initial.length);
    } else {
      inputEl.select();
    }
  });

  const commit = async () => {
    if (settled) return;
    const trimmed = (inputEl?.value ?? value()).trim();
    if (!trimmed) {
      settled = true;
      props.onCancel();
      return;
    }
    settled = true;
    const ok = await props.onCommit(trimmed);
    if (!ok) {
      settled = false;
      setInvalid(true);
      inputEl?.focus();
    }
  };

  const cancel = () => {
    if (settled) return;
    settled = true;
    props.onCancel();
  };

  return (
    <input
      ref={(el) => {
        inputEl = el;
      }}
      type="text"
      class={{ "tree-inline-input": true, "is-invalid": invalid() }}
      placeholder={props.placeholder}
      value={value()}
      onInput={(e) => {
        setValue(e.currentTarget.value);
        if (invalid()) setInvalid(false);
      }}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Enter") {
          e.preventDefault();
          void commit();
        } else if (e.key === "Escape") {
          e.preventDefault();
          cancel();
        }
      }}
      onClick={(e) => e.stopPropagation()}
      onBlur={() => {
        if (settled) return;
        const trimmed = (inputEl?.value ?? value()).trim();
        if (!trimmed) {
          cancel();
          return;
        }
        settled = true;
        void Promise.resolve(props.onCommit(trimmed)).then((ok) => {
          if (!ok) {
            props.onCancel();
          }
        });
      }}
    />
  );
}

interface InlineCreateRowProps {
  kind: "file" | "folder";
  depth: number;
  onCommit: (name: string) => boolean | Promise<boolean>;
  onCancel: () => void;
}

function InlineCreateRow(props: InlineCreateRowProps) {
  return (
    <div
      class="tree-row tree-row-editing"
      style={{ "padding-left": `${6 + props.depth * 14}px` }}
    >
      <span class="tree-chevron-slot" />
      <span class="tree-icon">
        <Show when={props.kind === "folder"} fallback={<FileIcon />}>
          <FolderIcon />
        </Show>
      </span>
      <InlineNameInput
        initialValue=""
        placeholder={props.kind === "folder" ? "Folder name" : "file-name.md"}
        onCommit={props.onCommit}
        onCancel={props.onCancel}
      />
    </div>
  );
}

interface FileTreeProps {
  nodes: TreeNode[];
  documents: readonly NoteDocument[];
  activeDocId: string | null;
  selectedFolder: string;
  selectedPaths: ReadonlySet<string>;
  expandedFolders: Record<string, boolean>;
  inlineCreate: InlineCreateState | null;
  inlineRename: InlineRenameState | null;
  draggedPaths: ReadonlySet<string>;
  dropTarget: string | null;
  getGitStatus: (path: string) => GitFileStatus | undefined;
  getDiagnosticSummary?: (path: string) => PathDiagnosticSummary | undefined;
  parentPath?: string;
  depth?: number;
  onClickNode: (node: TreeNode, e: MouseEvent) => void;
  onPinFile: (docId: string, folder: string) => void;
  onKeyDownNode: (node: TreeNode, e: KeyboardEvent) => void;
  onCommitCreate: (name: string) => boolean | Promise<boolean>;
  onCancelCreate: () => void;
  onCommitRename: (
    target: InlineRenameState,
    name: string,
  ) => boolean | Promise<boolean>;
  onCancelRename: () => void;
  onContextMenuNode: (node: TreeNode, e: MouseEvent) => void;
  onDragStartNode: (node: TreeNode) => void;
  onDragOverFolder: (e: DragEvent, folderPath: string) => void;
  onDropOnFolder: (e: DragEvent, folderPath: string) => void;
  onDragEndItem: () => void;
}

export function FileTree(props: FileTreeProps) {
  const depth = () => props.depth ?? 0;
  const parentPath = () => props.parentPath ?? "";

  const isCreatingHere = () => {
    const c = props.inlineCreate;
    return c !== null && c.parentFolder === parentPath();
  };

  return (
    <div
      class="tree-list"
      role={depth() === 0 ? "tree" : "group"}
      aria-multiselectable={depth() === 0 ? "true" : undefined}
    >
      <Show when={isCreatingHere() && props.inlineCreate?.kind === "folder"}>
        <InlineCreateRow
          kind="folder"
          depth={depth()}
          onCommit={props.onCommitCreate}
          onCancel={props.onCancelCreate}
        />
      </Show>

      <For each={props.nodes} keyed={(node) => `${node.kind}:${node.path}`}>
        {(nodeAccessor) => {
          const initialNode = nodeAccessor();
          if (initialNode.kind === "folder") {
            const folderNode = () => nodeAccessor() as TreeFolder;
            const folderPath = initialNode.path;
            const isExpanded = () => Boolean(props.expandedFolders[folderPath]);
            const isRenaming = () =>
              props.inlineRename?.kind === "folder" &&
              props.inlineRename.path === folderPath;
            const isDropTarget = () => props.dropTarget === folderPath;
            const isSelected = () => props.selectedPaths.has(folderPath);
            const isDragging = () => props.draggedPaths.has(folderPath);
            const git = () => props.getGitStatus(folderPath);
            const diag = () => props.getDiagnosticSummary?.(folderPath);

            return (
              <div
                class={{
                  "tree-folder-group": true,
                  "is-drop-target": isDropTarget(),
                }}
                onDragOver={(e) => props.onDragOverFolder(e, folderPath)}
                onDrop={(e) => props.onDropOnFolder(e, folderPath)}
              >
                <div
                  class={{
                    "tree-row": true,
                    "is-selected": isSelected(),
                    "is-dragging": isDragging(),
                    "is-selected-folder":
                      !isSelected() &&
                      props.selectedPaths.size === 0 &&
                      props.selectedFolder === folderPath &&
                      props.activeDocId === null,
                    "git-added": git() === "added",
                    "git-modified": git() === "modified",
                    "git-conflict": git() === "conflict",
                    "git-ignored": git() === "ignored",
                  }}
                  style={{ "padding-left": `${6 + depth() * 14}px` }}
                  data-tree-path={folderPath}
                  role="treeitem"
                  tabindex={0}
                  aria-expanded={isExpanded() ? "true" : "false"}
                  aria-selected={isSelected() ? "true" : "false"}
                  draggable={isRenaming() ? "false" : "true"}
                  onMouseDown={(e) => {
                    if (e.shiftKey) e.preventDefault();
                  }}
                  onClick={(e) => props.onClickNode(folderNode(), e)}
                  onKeyDown={(e) => {
                    if (isRenaming()) return;
                    props.onKeyDownNode(folderNode(), e);
                  }}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    props.onContextMenuNode(folderNode(), e);
                  }}
                  onDragStart={(e) => {
                    e.stopPropagation();
                    e.dataTransfer?.setData("text/plain", folderPath);
                    if (e.dataTransfer) e.dataTransfer.effectAllowed = "move";
                    props.onDragStartNode(folderNode());
                  }}
                  onDragEnd={() => props.onDragEndItem()}
                >
                  <span class="tree-chevron-slot">
                    <Show
                      when={isExpanded()}
                      fallback={<ChevronRightIcon size={12} />}
                    >
                      <ChevronDownIcon size={12} />
                    </Show>
                  </span>
                  <span class="tree-icon">
                    {renderFolderTypeIcon(isExpanded())}
                  </span>
                  <Show
                    when={isRenaming()}
                    fallback={
                      <span class="tree-label">{folderNode().name}</span>
                    }
                  >
                    <InlineNameInput
                      initialValue={folderNode().name}
                      placeholder="Folder name"
                      onCommit={(name) =>
                        props.onCommitRename(
                          { kind: "folder", path: folderPath },
                          name,
                        )
                      }
                      onCancel={props.onCancelRename}
                    />
                  </Show>
                  <Show when={!isRenaming() && diag()}>
                    {(d) => (
                      <span
                        class={{
                          "tree-diag-badge": true,
                          "is-error": d().errors > 0,
                          "is-warn": d().errors === 0 && d().warnings > 0,
                        }}
                        title={`${d().errors} error(s), ${d().warnings} warning(s)`}
                      >
                        {d().errors > 0 ? d().errors : d().warnings}
                      </span>
                    )}
                  </Show>
                </div>

                <Show when={isExpanded()}>
                  <div class="tree-children">
                    <span
                      class="tree-guide"
                      style={{ left: `${12 + depth() * 14}px` }}
                    />
                    <FileTree
                      nodes={folderNode().children}
                      documents={props.documents}
                      activeDocId={props.activeDocId}
                      selectedFolder={props.selectedFolder}
                      selectedPaths={props.selectedPaths}
                      expandedFolders={props.expandedFolders}
                      inlineCreate={props.inlineCreate}
                      inlineRename={props.inlineRename}
                      draggedPaths={props.draggedPaths}
                      dropTarget={props.dropTarget}
                      getGitStatus={props.getGitStatus}
                      getDiagnosticSummary={props.getDiagnosticSummary}
                      parentPath={folderPath}
                      depth={depth() + 1}
                      onClickNode={props.onClickNode}
                      onPinFile={props.onPinFile}
                      onKeyDownNode={props.onKeyDownNode}
                      onCommitCreate={props.onCommitCreate}
                      onCancelCreate={props.onCancelCreate}
                      onCommitRename={props.onCommitRename}
                      onCancelRename={props.onCancelRename}
                      onContextMenuNode={props.onContextMenuNode}
                      onDragStartNode={props.onDragStartNode}
                      onDragOverFolder={props.onDragOverFolder}
                      onDropOnFolder={props.onDropOnFolder}
                      onDragEndItem={props.onDragEndItem}
                    />
                  </div>
                </Show>
              </div>
            );
          }

          const fileNode = () => nodeAccessor() as TreeFile;
          const filePath = initialNode.path;
          const doc = () =>
            props.documents.find((d) => d.id === fileNode().docId);
          const isActive = () => props.activeDocId === fileNode().docId;
          const isSelected = () => props.selectedPaths.has(filePath);
          const isRenaming = () =>
            props.inlineRename?.kind === "file" &&
            props.inlineRename.docId === fileNode().docId;
          const isDragging = () => props.draggedPaths.has(filePath);
          const dirty = () => {
            const d = doc();
            return d ? isDocDirty(d) : false;
          };
          const git = () => props.getGitStatus(filePath);
          const diag = () => props.getDiagnosticSummary?.(filePath);

          return (
            <div
              class={{
                "tree-row": true,
                "is-active": isActive(),
                "is-selected": isSelected(),
                "is-dragging": isDragging(),
                "git-added": git() === "added",
                "git-modified": git() === "modified",
                "git-conflict": git() === "conflict",
                "git-ignored": git() === "ignored",
              }}
              style={{ "padding-left": `${6 + depth() * 14}px` }}
              data-tree-path={filePath}
              role="treeitem"
              tabindex={0}
              aria-selected={isSelected() || isActive() ? "true" : "false"}
              draggable={isRenaming() ? "false" : "true"}
              onMouseDown={(e) => {
                if (e.shiftKey) e.preventDefault();
              }}
              onClick={(e) => props.onClickNode(fileNode(), e)}
              onDblClick={(e) => {
                if (e.ctrlKey || e.metaKey || e.shiftKey) return;
                const current = fileNode();
                props.onPinFile(current.docId, current.folder);
              }}
              onKeyDown={(e) => {
                if (isRenaming()) return;
                props.onKeyDownNode(fileNode(), e);
              }}
              onContextMenu={(e) => {
                e.preventDefault();
                e.stopPropagation();
                props.onContextMenuNode(fileNode(), e);
              }}
              onDragStart={(e) => {
                e.stopPropagation();
                e.dataTransfer?.setData("text/plain", filePath);
                if (e.dataTransfer) e.dataTransfer.effectAllowed = "move";
                props.onDragStartNode(fileNode());
              }}
              onDragOver={(e) => props.onDragOverFolder(e, fileNode().folder)}
              onDrop={(e) => props.onDropOnFolder(e, fileNode().folder)}
              onDragEnd={() => props.onDragEndItem()}
            >
              <span class="tree-chevron-slot" />
              <span class="tree-icon">
                {renderFileTypeIcon(fileNode().name)}
              </span>
              <Show
                when={isRenaming()}
                fallback={<span class="tree-label">{fileNode().name}</span>}
              >
                <InlineNameInput
                  initialValue={fileNode().name}
                  placeholder="file-name.md"
                  selectStem
                  onCommit={(name) =>
                    props.onCommitRename(
                      { kind: "file", docId: fileNode().docId },
                      name,
                    )
                  }
                  onCancel={props.onCancelRename}
                />
              </Show>
              <Show when={!isRenaming() && diag()}>
                {(d) => (
                  <span
                    class={{
                      "tree-diag-badge": true,
                      "is-error": d().errors > 0,
                      "is-warn": d().errors === 0 && d().warnings > 0,
                    }}
                    title={`${d().errors} error(s), ${d().warnings} warning(s)`}
                  >
                    {d().errors > 0 ? d().errors : d().warnings}
                  </span>
                )}
              </Show>
              <Show when={dirty() && !isRenaming()}>
                <span class="tree-dirty" title="Unsaved changes" />
              </Show>
            </div>
          );
        }}
      </For>

      <Show when={isCreatingHere() && props.inlineCreate?.kind === "file"}>
        <InlineCreateRow
          kind="file"
          depth={depth()}
          onCommit={props.onCommitCreate}
          onCancel={props.onCancelCreate}
        />
      </Show>
    </div>
  );
}
