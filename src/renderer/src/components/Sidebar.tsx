import { createMemo, createSignal, Show } from "solid-js";
import type { WorkspaceState } from "../store/workspace";
import type {
  ContextMenuState,
  ContextMenuTarget,
  DragPayload,
  InlineCreateState,
  InlineRenameState,
} from "../types";
import { ContextMenu, type ContextMenuItem } from "./ContextMenu";
import { FileTree } from "./FileTree";
import { CollapseAllIcon, FilePlusIcon, FolderPlusIcon } from "./Icons";

interface SidebarProps {
  workspace: WorkspaceState;
}

export function Sidebar(props: SidebarProps) {
  const [selectedFolder, setSelectedFolder] = createSignal("");
  const [inlineCreate, setInlineCreate] =
    createSignal<InlineCreateState | null>(null);
  const [inlineRename, setInlineRename] =
    createSignal<InlineRenameState | null>(null);
  const [contextMenu, setContextMenu] = createSignal<ContextMenuState | null>(
    null,
  );
  const [dragItem, setDragItem] = createSignal<DragPayload | null>(null);
  const [dropTarget, setDropTarget] = createSignal<string | null>(null);

  const startCreate = (kind: "file" | "folder", parentFolder?: string) => {
    const targetFolder = parentFolder ?? selectedFolder();
    setInlineRename(null);
    if (targetFolder) {
      props.workspace.expandAncestors(targetFolder);
    }
    setInlineCreate({ kind, parentFolder: targetFolder });
  };

  const commitCreate = (name: string): boolean => {
    const state = inlineCreate();
    if (!state) return false;
    const ok =
      state.kind === "file"
        ? props.workspace.createFile(state.parentFolder, name)
        : props.workspace.createFolder(state.parentFolder, name);
    if (ok) {
      setInlineCreate(null);
    }
    return ok;
  };

  const startRename = (target: InlineRenameState) => {
    setInlineCreate(null);
    setInlineRename(target);
  };

  const commitRename = (target: InlineRenameState, name: string): boolean => {
    const ok =
      target.kind === "file"
        ? props.workspace.renameFile(target.docId, name)
        : props.workspace.renameFolder(target.path, name);
    if (ok) {
      setInlineRename(null);
    }
    return ok;
  };

  const openContextMenu = (e: MouseEvent, target: ContextMenuTarget) => {
    setContextMenu({ x: e.clientX, y: e.clientY, target });
  };

  const handleDragOverFolder = (e: DragEvent, folderPath: string) => {
    const drag = dragItem();
    if (!drag) return;
    e.preventDefault();
    e.stopPropagation();
    if (props.workspace.canMoveItem(drag, folderPath)) {
      if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
      setDropTarget(folderPath);
    } else {
      if (e.dataTransfer) e.dataTransfer.dropEffect = "none";
      if (dropTarget() === folderPath) setDropTarget(null);
    }
  };

  const handleDropOnFolder = (e: DragEvent, folderPath: string) => {
    const drag = dragItem();
    if (!drag) return;
    e.preventDefault();
    e.stopPropagation();
    props.workspace.moveItem(drag, folderPath);
    setDragItem(null);
    setDropTarget(null);
  };

  const handleDragEnd = () => {
    setDragItem(null);
    setDropTarget(null);
  };

  const menuItems = createMemo<ContextMenuItem[]>(() => {
    const menu = contextMenu();
    if (!menu) return [];
    const { target } = menu;

    if (target.kind === "file") {
      return [
        {
          id: "open",
          label: "Open",
          onSelect: () => props.workspace.openDocument(target.docId),
        },
        {
          id: "new-file",
          label: "New file",
          separatorBefore: true,
          onSelect: () => startCreate("file", target.folder),
        },
        {
          id: "new-folder",
          label: "New folder",
          onSelect: () => startCreate("folder", target.folder),
        },
        {
          id: "rename",
          label: "Rename",
          shortcut: "F2",
          separatorBefore: true,
          onSelect: () => startRename({ kind: "file", docId: target.docId }),
        },
        {
          id: "delete",
          label: "Delete",
          onSelect: () => props.workspace.deleteFile(target.docId),
        },
      ];
    }

    if (target.kind === "folder") {
      return [
        {
          id: "new-file",
          label: "New file",
          onSelect: () => startCreate("file", target.path),
        },
        {
          id: "new-folder",
          label: "New folder",
          onSelect: () => startCreate("folder", target.path),
        },
        {
          id: "rename",
          label: "Rename",
          shortcut: "F2",
          separatorBefore: true,
          onSelect: () => startRename({ kind: "folder", path: target.path }),
        },
        {
          id: "delete",
          label: "Delete",
          onSelect: () => {
            if (
              selectedFolder() === target.path ||
              selectedFolder().startsWith(`${target.path}/`)
            ) {
              setSelectedFolder("");
            }
            props.workspace.deleteFolder(target.path);
          },
        },
      ];
    }

    return [
      {
        id: "new-file",
        label: "New file",
        onSelect: () => startCreate("file", ""),
      },
      {
        id: "new-folder",
        label: "New folder",
        onSelect: () => startCreate("folder", ""),
      },
      {
        id: "collapse-all",
        label: "Collapse all",
        separatorBefore: true,
        onSelect: () => props.workspace.collapseAllFolders(),
      },
    ];
  });

  return (
    <aside
      class="sidebar"
      style={{ width: `${props.workspace.sidebarWidth()}px` }}
      aria-label="File explorer"
    >
      <div class="sidebar-header">
        <div class="workspace-title">
          <span class="workspace-mark" />
          <span class="workspace-name">{props.workspace.workspaceName}</span>
        </div>
      </div>

      <div class="file-tree-toolbar">
        <span class="file-tree-title">Files</span>
        <div class="file-tree-actions">
          <button
            type="button"
            class="icon-btn"
            title="New file"
            aria-label="New file"
            onClick={() => startCreate("file")}
          >
            <FilePlusIcon size={14} />
          </button>
          <button
            type="button"
            class="icon-btn"
            title="New folder"
            aria-label="New folder"
            onClick={() => startCreate("folder")}
          >
            <FolderPlusIcon size={14} />
          </button>
          <button
            type="button"
            class="icon-btn"
            title="Collapse all folders"
            aria-label="Collapse all folders"
            onClick={() => props.workspace.collapseAllFolders()}
          >
            <CollapseAllIcon size={14} />
          </button>
        </div>
      </div>

      <div
        class={{
          "sidebar-content": true,
          "is-drop-root": dropTarget() === "",
        }}
        onClick={(e) => {
          if (e.target === e.currentTarget) {
            setSelectedFolder("");
          }
        }}
        onContextMenu={(e) => {
          e.preventDefault();
          setSelectedFolder("");
          openContextMenu(e, { kind: "root" });
        }}
        onDragOver={(e) => handleDragOverFolder(e, "")}
        onDragLeave={(e) => {
          if (e.target === e.currentTarget && dropTarget() === "") {
            setDropTarget(null);
          }
        }}
        onDrop={(e) => handleDropOnFolder(e, "")}
      >
        <FileTree
          nodes={props.workspace.fileTree()}
          documents={props.workspace.documents}
          activeDocId={props.workspace.activeTabId()}
          selectedFolder={selectedFolder()}
          expandedFolders={props.workspace.expandedFolders()}
          inlineCreate={inlineCreate()}
          inlineRename={inlineRename()}
          dragItem={dragItem()}
          dropTarget={dropTarget()}
          onToggleFolder={(path) => props.workspace.toggleFolder(path)}
          onSelectFolder={(path) => setSelectedFolder(path)}
          onSelectFile={(docId, folder) => {
            setSelectedFolder(folder);
            props.workspace.openDocument(docId);
          }}
          onCommitCreate={commitCreate}
          onCancelCreate={() => setInlineCreate(null)}
          onStartRename={startRename}
          onCommitRename={commitRename}
          onCancelRename={() => setInlineRename(null)}
          onOpenContextMenu={openContextMenu}
          onDragStartItem={(payload) => setDragItem(payload)}
          onDragOverFolder={handleDragOverFolder}
          onDropOnFolder={handleDropOnFolder}
          onDragEndItem={handleDragEnd}
        />
      </div>

      <Show when={contextMenu()}>
        {(menu) => (
          <ContextMenu
            x={menu().x}
            y={menu().y}
            items={menuItems()}
            onClose={() => setContextMenu(null)}
          />
        )}
      </Show>
    </aside>
  );
}
