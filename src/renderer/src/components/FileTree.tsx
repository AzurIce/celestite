import { createSignal, For, onSettled, Show } from "solid-js";
import type { GitFileStatus } from "@shared/ipc";
import { isDocDirty } from "../store/workspace";
import type {
  ContextMenuTarget,
  DragPayload,
  InlineCreateState,
  InlineRenameState,
  NoteDocument,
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
  expandedFolders: Record<string, boolean>;
  inlineCreate: InlineCreateState | null;
  inlineRename: InlineRenameState | null;
  dragItem: DragPayload | null;
  dropTarget: string | null;
  getGitStatus: (path: string) => GitFileStatus | undefined;
  parentPath?: string;
  depth?: number;
  onToggleFolder: (path: string) => void;
  onSelectFolder: (path: string) => void;
  onSelectFile: (docId: string, folder: string) => void;
  onPinFile: (docId: string, folder: string) => void;
  onCommitCreate: (name: string) => boolean | Promise<boolean>;
  onCancelCreate: () => void;
  onStartRename: (target: InlineRenameState) => void;
  onCommitRename: (
    target: InlineRenameState,
    name: string,
  ) => boolean | Promise<boolean>;
  onCancelRename: () => void;
  onOpenContextMenu: (e: MouseEvent, target: ContextMenuTarget) => void;
  onDragStartItem: (payload: DragPayload) => void;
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
    <div class="tree-list" role={depth() === 0 ? "tree" : "group"}>
      <Show when={isCreatingHere() && props.inlineCreate?.kind === "folder"}>
        <InlineCreateRow
          kind="folder"
          depth={depth()}
          onCommit={props.onCommitCreate}
          onCancel={props.onCancelCreate}
        />
      </Show>

      <For each={props.nodes}>
        {(node) => {
          if (node.kind === "folder") {
            const isExpanded = () => Boolean(props.expandedFolders[node.path]);
            const isRenaming = () =>
              props.inlineRename?.kind === "folder" &&
              props.inlineRename.path === node.path;
            const isDropTarget = () => props.dropTarget === node.path;
            const isDragging = () =>
              props.dragItem?.kind === "folder" &&
              props.dragItem.path === node.path;
            const git = () => props.getGitStatus(node.path);

            return (
              <div
                class={{
                  "tree-folder-group": true,
                  "is-drop-target": isDropTarget(),
                }}
              >
                <div
                  class={{
                    "tree-row": true,
                    "is-dragging": isDragging(),
                    "is-selected-folder":
                      props.selectedFolder === node.path &&
                      props.activeDocId === null,
                    "git-added": git() === "added",
                    "git-modified": git() === "modified",
                    "git-conflict": git() === "conflict",
                    "git-ignored": git() === "ignored",
                  }}
                  style={{ "padding-left": `${6 + depth() * 14}px` }}
                  role="treeitem"
                  tabindex={0}
                  aria-expanded={isExpanded() ? "true" : "false"}
                  draggable={isRenaming() ? "false" : "true"}
                  onClick={() => {
                    props.onSelectFolder(node.path);
                    props.onToggleFolder(node.path);
                  }}
                  onKeyDown={(e) => {
                    if (isRenaming()) return;
                    if (e.key === "F2") {
                      e.preventDefault();
                      props.onStartRename({ kind: "folder", path: node.path });
                    } else if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      props.onSelectFolder(node.path);
                      props.onToggleFolder(node.path);
                    }
                  }}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    props.onSelectFolder(node.path);
                    props.onOpenContextMenu(e, {
                      kind: "folder",
                      path: node.path,
                    });
                  }}
                  onDragStart={(e) => {
                    e.stopPropagation();
                    e.dataTransfer?.setData("text/plain", node.path);
                    if (e.dataTransfer) e.dataTransfer.effectAllowed = "move";
                    props.onDragStartItem({ kind: "folder", path: node.path });
                  }}
                  onDragOver={(e) => props.onDragOverFolder(e, node.path)}
                  onDrop={(e) => props.onDropOnFolder(e, node.path)}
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
                    fallback={<span class="tree-label">{node.name}</span>}
                  >
                    <InlineNameInput
                      initialValue={node.name}
                      placeholder="Folder name"
                      onCommit={(name) =>
                        props.onCommitRename(
                          { kind: "folder", path: node.path },
                          name,
                        )
                      }
                      onCancel={props.onCancelRename}
                    />
                  </Show>
                </div>

                <Show when={isExpanded()}>
                  <div class="tree-children">
                    <span
                      class="tree-guide"
                      style={{ left: `${12 + depth() * 14}px` }}
                    />
                    <FileTree
                      nodes={node.children}
                      documents={props.documents}
                      activeDocId={props.activeDocId}
                      selectedFolder={props.selectedFolder}
                      expandedFolders={props.expandedFolders}
                      inlineCreate={props.inlineCreate}
                      inlineRename={props.inlineRename}
                      dragItem={props.dragItem}
                      dropTarget={props.dropTarget}
                      getGitStatus={props.getGitStatus}
                      parentPath={node.path}
                      depth={depth() + 1}
                      onToggleFolder={props.onToggleFolder}
                      onSelectFolder={props.onSelectFolder}
                      onSelectFile={props.onSelectFile}
                      onPinFile={props.onPinFile}
                      onCommitCreate={props.onCommitCreate}
                      onCancelCreate={props.onCancelCreate}
                      onStartRename={props.onStartRename}
                      onCommitRename={props.onCommitRename}
                      onCancelRename={props.onCancelRename}
                      onOpenContextMenu={props.onOpenContextMenu}
                      onDragStartItem={props.onDragStartItem}
                      onDragOverFolder={props.onDragOverFolder}
                      onDropOnFolder={props.onDropOnFolder}
                      onDragEndItem={props.onDragEndItem}
                    />
                  </div>
                </Show>
              </div>
            );
          }

          const doc = () => props.documents.find((d) => d.id === node.docId);
          const isActive = () => props.activeDocId === node.docId;
          const isRenaming = () =>
            props.inlineRename?.kind === "file" &&
            props.inlineRename.docId === node.docId;
          const isDragging = () =>
            props.dragItem?.kind === "file" &&
            props.dragItem.docId === node.docId;
          const dirty = () => {
            const d = doc();
            return d ? isDocDirty(d) : false;
          };
          const git = () => props.getGitStatus(node.path);

          return (
            <div
              class={{
                "tree-row": true,
                "is-active": isActive(),
                "is-dragging": isDragging(),
                "git-added": git() === "added",
                "git-modified": git() === "modified",
                "git-conflict": git() === "conflict",
                "git-ignored": git() === "ignored",
              }}
              style={{ "padding-left": `${6 + depth() * 14}px` }}
              role="treeitem"
              tabindex={0}
              aria-selected={isActive() ? "true" : "false"}
              draggable={isRenaming() ? "false" : "true"}
              onClick={() => props.onSelectFile(node.docId, node.folder)}
              onDblClick={() => props.onPinFile(node.docId, node.folder)}
              onKeyDown={(e) => {
                if (isRenaming()) return;
                if (e.key === "F2") {
                  e.preventDefault();
                  props.onStartRename({ kind: "file", docId: node.docId });
                } else if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  props.onSelectFile(node.docId, node.folder);
                }
              }}
              onContextMenu={(e) => {
                e.preventDefault();
                e.stopPropagation();
                props.onOpenContextMenu(e, {
                  kind: "file",
                  docId: node.docId,
                  folder: node.folder,
                });
              }}
              onDragStart={(e) => {
                e.stopPropagation();
                e.dataTransfer?.setData("text/plain", node.path);
                if (e.dataTransfer) e.dataTransfer.effectAllowed = "move";
                props.onDragStartItem({ kind: "file", docId: node.docId });
              }}
              onDragOver={(e) => props.onDragOverFolder(e, node.folder)}
              onDrop={(e) => props.onDropOnFolder(e, node.folder)}
              onDragEnd={() => props.onDragEndItem()}
            >
              <span class="tree-chevron-slot" />
              <span class="tree-icon">{renderFileTypeIcon(node.name)}</span>
              <Show
                when={isRenaming()}
                fallback={<span class="tree-label">{node.name}</span>}
              >
                <InlineNameInput
                  initialValue={node.name}
                  placeholder="file-name.md"
                  selectStem
                  onCommit={(name) =>
                    props.onCommitRename(
                      { kind: "file", docId: node.docId },
                      name,
                    )
                  }
                  onCancel={props.onCancelRename}
                />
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
