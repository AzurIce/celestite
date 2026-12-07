import { createMemo, createSignal, Show } from "solid-js";
import { ContextMenu, type ContextMenuItem } from "../components/ContextMenu";
import { FileTree } from "../components/FileTree";
import {
  CollapseAllIcon,
  FilePlusIcon,
  FolderPlusIcon,
} from "../components/Icons";
import type { WorkspaceState } from "../store/workspace";
import type {
  ContextMenuState,
  ContextMenuTarget,
  DragPayload,
  InlineCreateState,
  InlineRenameState,
} from "../types";
import { DockViewHeader } from "../workbench/DockViewHeader";
import type { TabManager } from "../workbench/tabs";

interface FileExplorerViewProps {
  workspace: WorkspaceState;
  tabs: TabManager;
}

export function FileExplorerView(props: FileExplorerViewProps) {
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

  const hasWorkspace = () => props.workspace.rootPath() !== null;

  const startCreate = (kind: "file" | "folder", parentFolder?: string) => {
    if (!hasWorkspace()) return;
    const targetFolder = parentFolder ?? selectedFolder();
    setInlineRename(null);
    if (targetFolder) {
      props.workspace.expandAncestors(targetFolder);
    }
    setInlineCreate({ kind, parentFolder: targetFolder });
  };

  const commitCreate = async (name: string): Promise<boolean> => {
    const state = inlineCreate();
    if (!state) return false;
    if (state.kind === "file") {
      const createdId = await props.workspace.createFile(
        state.parentFolder,
        name,
      );
      if (!createdId) return false;
      setInlineCreate(null);
      props.tabs.openFile(createdId, { preview: false });
      return true;
    }
    const ok = await props.workspace.createFolder(state.parentFolder, name);
    if (ok) {
      setInlineCreate(null);
    }
    return ok;
  };

  const startRename = (target: InlineRenameState) => {
    setInlineCreate(null);
    setInlineRename(target);
  };

  const commitRename = async (
    target: InlineRenameState,
    name: string,
  ): Promise<boolean> => {
    if (target.kind === "file") {
      const ok = await props.workspace.renameFile(target.docId, name);
      if (ok) {
        setInlineRename(null);
        props.tabs.handleFileRenamed(target.docId);
      }
      return ok;
    }
    const ok = await props.workspace.renameFolder(target.path, name);
    if (ok) {
      setInlineRename(null);
    }
    return ok;
  };

  const openContextMenu = (e: MouseEvent, target: ContextMenuTarget) => {
    if (!hasWorkspace()) return;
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
      setDropTarget(null);
    }
  };

  const handleDropOnFolder = (e: DragEvent, folderPath: string) => {
    const drag = dragItem();
    if (!drag) return;
    e.preventDefault();
    e.stopPropagation();
    void props.workspace.moveItem(drag, folderPath);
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
      const doc = props.workspace.getDocument(target.docId);
      const availableEditors = doc ? props.tabs.getAvailableEditors(doc) : [];
      const alternateItems: ContextMenuItem[] =
        availableEditors.length > 1
          ? availableEditors.slice(1).map((provider) => ({
              id: `open-with-${provider.id}`,
              label: `Open as ${provider.label}`,
              onSelect: () =>
                props.tabs.openFile(target.docId, {
                  editorId: provider.id,
                  preview: false,
                }),
            }))
          : [];

      return [
        {
          id: "open",
          label: "Open",
          onSelect: () => props.tabs.openFile(target.docId, { preview: false }),
        },
        ...alternateItems,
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
          onSelect: () => {
            void props.workspace.deleteFile(target.docId).then((removed) => {
              props.tabs.closeTabsForDocs(removed);
            });
          },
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
            void props.workspace.deleteFolder(target.path).then((removed) => {
              props.tabs.closeTabsForDocs(removed);
            });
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
    <div class="view-container">
      <DockViewHeader title="Files">
        <Show when={hasWorkspace()}>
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
        </Show>
      </DockViewHeader>

      <Show
        when={hasWorkspace()}
        fallback={
          <div class="view-empty">
            <p class="view-empty-text">No folder open</p>
            <button
              type="button"
              class="subtle-btn"
              onClick={() => void props.workspace.pickWorkspaceFolder()}
            >
              Open folder
            </button>
          </div>
        }
      >
        <div
          class={{
            "view-scroll": true,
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
            const related = e.relatedTarget as Node | null;
            if (related && (e.currentTarget as HTMLElement).contains(related)) {
              return;
            }
            setDropTarget(null);
          }}
          onDrop={(e) => handleDropOnFolder(e, "")}
        >
          <FileTree
            nodes={props.workspace.fileTree()}
            documents={props.workspace.documents}
            activeDocId={props.tabs.activeDocId()}
            selectedFolder={selectedFolder()}
            expandedFolders={props.workspace.expandedFolders()}
            inlineCreate={inlineCreate()}
            inlineRename={inlineRename()}
            dragItem={dragItem()}
            dropTarget={dropTarget()}
            getGitStatus={(path) => props.workspace.getGitStatus(path)}
            onToggleFolder={(path) => props.workspace.toggleFolder(path)}
            onSelectFolder={(path) => setSelectedFolder(path)}
            onSelectFile={(docId, folder) => {
              setSelectedFolder(folder);
              props.tabs.openFile(docId, { preview: true });
            }}
            onPinFile={(docId, folder) => {
              setSelectedFolder(folder);
              props.tabs.openFile(docId, { preview: false });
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
      </Show>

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
    </div>
  );
}
