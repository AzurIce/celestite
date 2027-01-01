import {
  createEffect,
  createMemo,
  createSignal,
  flush,
  onSettled,
  Show,
} from "solid-js";
import { ContextMenu, type ContextMenuItem } from "../components/ContextMenu";
import { FileTree } from "../components/FileTree";
import {
  captureCollapseAllAnchor,
  captureTreeRowAnchor,
  findTreeRowByPath,
  restoreTreeRowAnchor,
} from "../components/treeScrollAnchor";
import {
  CollapseAllIcon,
  FilePlusIcon,
  FolderPlusIcon,
} from "../components/Icons";
import { ScopeBar } from "../components/ScopeBar";
import { getLspClient } from "../lsp/client";
import {
  getDocPath,
  getParentFolder,
  type WorkspaceState,
} from "../store/workspace";
import { getTransport, transportCapabilities } from "../transport";
import type {
  ContextMenuState,
  ContextMenuTarget,
  DragPayload,
  InlineCreateState,
  InlineRenameState,
  TreeFile,
  TreeNode,
} from "../types";
import { DockViewHeader } from "../workbench/DockViewHeader";
import {
  classifyTreeDrag,
  formatExternalImportNotice,
  importSnapshottedExternalFiles,
  resolveTreeDropTargetFolder,
  snapshotDroppedFiles,
} from "../workbench/externalDrop";
import {
  copyTextToClipboard,
  createFilePathMenuItems,
  joinAbsolutePath,
  REVEAL_IN_FILE_MANAGER_LABEL,
  revealEntryInFileManager,
} from "../workbench/fileActions";
import { IS_MAC } from "../workbench/shortcuts";
import type { TabManager } from "../workbench/tabs";

interface FileExplorerViewProps {
  workspace: WorkspaceState;
  tabs: TabManager;
}

function flattenVisibleTree(
  nodes: readonly TreeNode[],
  expandedFolders: Readonly<Record<string, boolean>>,
): TreeNode[] {
  const result: TreeNode[] = [];
  const visit = (list: readonly TreeNode[]) => {
    for (const node of list) {
      result.push(node);
      if (node.kind === "folder" && expandedFolders[node.path]) {
        visit(node.children);
      }
    }
  };
  visit(nodes);
  return result;
}

function nodeToDragPayload(node: TreeNode): DragPayload {
  return node.kind === "folder"
    ? { kind: "folder", path: node.path }
    : { kind: "file", docId: node.docId };
}

export function FileExplorerView(props: FileExplorerViewProps) {
  const lspClient = getLspClient();
  const [selectedFolder, setSelectedFolder] = createSignal(
    props.workspace.activeScopePath(),
  );

  const diagnosticSummaryMap = createMemo(() =>
    lspClient.getDiagnosticSummaryMap(props.workspace.rootPath()),
  );
  const [selectedPaths, setSelectedPaths] = createSignal<Set<string>>(
    new Set(),
  );
  const [anchorPath, setAnchorPath] = createSignal<string | null>(null);
  const [inlineCreate, setInlineCreate] =
    createSignal<InlineCreateState | null>(null);
  const [inlineRename, setInlineRename] =
    createSignal<InlineRenameState | null>(null);
  const [contextMenu, setContextMenu] = createSignal<ContextMenuState | null>(
    null,
  );
  const [dragItems, setDragItems] = createSignal<DragPayload[]>([]);
  const [dropTarget, setDropTarget] = createSignal<string | null>(null);

  let scrollEl: HTMLDivElement | undefined;

  const hasWorkspace = () => props.workspace.rootPath() !== null;
  const baseFolder = () => props.workspace.activeScopePath();

  const visibleNodes = createMemo(() =>
    flattenVisibleTree(
      props.workspace.scopedFileTree(),
      props.workspace.expandedFolders(),
    ),
  );

  const selectedNodes = createMemo<TreeNode[]>(() => {
    const selected = selectedPaths();
    if (selected.size === 0) return [];
    return visibleNodes().filter((node) => selected.has(node.path));
  });

  const effectiveSelectedPaths = createMemo<Set<string>>(() => {
    const nodes = selectedNodes();
    return new Set(nodes.map((n) => n.path));
  });

  const draggedPaths = createMemo<Set<string>>(() => {
    const items = dragItems();
    const paths = new Set<string>();
    for (const item of items) {
      if (item.kind === "folder") {
        paths.add(item.path);
      } else {
        const doc = props.workspace.getDocument(item.docId);
        if (doc) paths.add(getDocPath(doc));
      }
    }
    return paths;
  });

  const activeDocPath = (): string | null => {
    const docId = props.tabs.activeDocId();
    if (!docId) return null;
    const doc = props.workspace.getDocument(docId);
    return doc ? getDocPath(doc) : null;
  };

  const clearSelection = () => {
    setSelectedPaths(new Set<string>());
    setAnchorPath(null);
  };

  const selectSingleNode = (node: TreeNode) => {
    setSelectedPaths(new Set([node.path]));
    setAnchorPath(node.path);
    setSelectedFolder(node.kind === "folder" ? node.path : node.folder);
  };

  const selectRangeTo = (targetPath: string, additive: boolean) => {
    const nodes = visibleNodes();
    const targetIdx = nodes.findIndex((n) => n.path === targetPath);
    if (targetIdx === -1) return;

    const currentAnchor = anchorPath() ?? activeDocPath() ?? targetPath;
    let anchorIdx = nodes.findIndex((n) => n.path === currentAnchor);
    if (anchorIdx === -1) {
      anchorIdx = targetIdx;
      setAnchorPath(targetPath);
    } else if (anchorPath() === null) {
      setAnchorPath(nodes[anchorIdx].path);
    }

    const start = Math.min(anchorIdx, targetIdx);
    const end = Math.max(anchorIdx, targetIdx);
    const next = additive
      ? new Set(effectiveSelectedPaths())
      : new Set<string>();
    for (let i = start; i <= end; i++) {
      next.add(nodes[i].path);
    }
    setSelectedPaths(next);
    const targetNode = nodes[targetIdx];
    setSelectedFolder(
      targetNode.kind === "folder" ? targetNode.path : targetNode.folder,
    );
  };

  const toggleNodeSelection = (node: TreeNode) => {
    const next = new Set(effectiveSelectedPaths());
    if (next.has(node.path)) {
      next.delete(node.path);
    } else {
      next.add(node.path);
    }
    setSelectedPaths(next);
    setAnchorPath(node.path);
    setSelectedFolder(node.kind === "folder" ? node.path : node.folder);
  };

  const focusTreePath = (path: string, scrollIntoView = false) => {
    const row = findTreeRowByPath(scrollEl, path);
    if (!row) return;
    if (scrollIntoView) {
      row.scrollIntoView({ block: "nearest" });
    }
    row.focus({ preventScroll: true });
  };

  const getFocusedTreePath = (): string | null => {
    const active = document.activeElement;
    if (
      !scrollEl ||
      !(active instanceof HTMLElement) ||
      !scrollEl.contains(active)
    ) {
      return null;
    }
    return active.dataset.treePath ?? null;
  };

  onSettled(() => {
    const clearExternalDropTarget = () => {
      if (dragItems().length === 0 && dropTarget() !== null) {
        setDropTarget(null);
      }
    };
    window.addEventListener("drop", clearExternalDropTarget);
    window.addEventListener("blur", clearExternalDropTarget);
    return () => {
      window.removeEventListener("drop", clearExternalDropTarget);
      window.removeEventListener("blur", clearExternalDropTarget);
    };
  });

  // Reset transient explorer state when switching vaults or scopes
  createEffect(
    () =>
      [props.workspace.rootPath(), props.workspace.activeScopePath()] as const,
    ([, scopePath]) => {
      clearSelection();
      setSelectedFolder(scopePath);
      setInlineCreate(null);
      setInlineRename(null);
      setContextMenu(null);
      setDragItems([]);
      setDropTarget(null);
    },
    { defer: true },
  );

  const handleToggleFolder = (folderPath: string) => {
    const anchor = captureTreeRowAnchor(scrollEl, folderPath);
    const focusedPath = getFocusedTreePath();
    const wasExpanded = Boolean(props.workspace.expandedFolders()[folderPath]);
    const prefix = `${folderPath}/`;
    const hadFocusedDescendant = Boolean(
      wasExpanded && focusedPath?.startsWith(prefix),
    );

    props.workspace.toggleFolder(folderPath);
    if (wasExpanded) {
      setSelectedPaths((prev) => {
        let changed = false;
        const next = new Set<string>();
        for (const p of prev) {
          if (p.startsWith(prefix)) {
            changed = true;
          } else {
            next.add(p);
          }
        }
        return changed ? next : prev;
      });
      if (anchorPath()?.startsWith(prefix)) {
        setAnchorPath(folderPath);
      }
    }

    flush();
    restoreTreeRowAnchor(scrollEl, anchor);
    if (hadFocusedDescendant) {
      focusTreePath(folderPath, false);
    }
  };

  const handleCollapseAll = () => {
    const base = baseFolder();
    const focusedPath = getFocusedTreePath();
    const anchor = captureCollapseAllAnchor(scrollEl, base, [
      focusedPath,
      anchorPath(),
      activeDocPath(),
    ]);
    const isNestedInBase = (p: string) => {
      const rel =
        base && p.startsWith(`${base}/`) ? p.slice(base.length + 1) : p;
      return rel.includes("/");
    };
    const hadFocusedNested = Boolean(
      focusedPath && isNestedInBase(focusedPath),
    );

    props.workspace.collapseAllFolders(base);
    setSelectedPaths((prev) => {
      let changed = false;
      const next = new Set<string>();
      for (const p of prev) {
        if (isNestedInBase(p)) {
          changed = true;
        } else {
          next.add(p);
        }
      }
      return changed ? next : prev;
    });
    const currentAnchor = anchorPath();
    if (currentAnchor && isNestedInBase(currentAnchor)) {
      setAnchorPath(null);
    }

    flush();
    restoreTreeRowAnchor(scrollEl, anchor);
    if (hadFocusedNested && anchor) {
      focusTreePath(anchor.path, false);
    }
  };

  const handleClickNode = (node: TreeNode, e: MouseEvent) => {
    const toggleMod = e.ctrlKey || e.metaKey;
    const shiftMod = e.shiftKey;

    if (shiftMod) {
      selectRangeTo(node.path, toggleMod);
      return;
    }

    if (toggleMod) {
      toggleNodeSelection(node);
      return;
    }

    selectSingleNode(node);
    if (node.kind === "folder") {
      handleToggleFolder(node.path);
    } else {
      props.tabs.openFile(node.docId, { preview: true });
    }
  };

  const deleteNodes = async (nodes: readonly TreeNode[]) => {
    if (nodes.length === 0) return;
    const deletedFolderPaths = nodes
      .filter((n) => n.kind === "folder")
      .map((n) => n.path);
    const currentFolder = selectedFolder();
    if (
      deletedFolderPaths.some(
        (fp) => currentFolder === fp || currentFolder.startsWith(`${fp}/`),
      )
    ) {
      setSelectedFolder(baseFolder());
    }
    const removed = await props.workspace.deleteItems(
      nodes.map(nodeToDragPayload),
    );
    props.tabs.closeTabsForDocs(removed);
    clearSelection();
  };

  const handleKeyDownNode = (node: TreeNode, e: KeyboardEvent) => {
    const mod = e.ctrlKey || e.metaKey;
    const key = e.key.toLowerCase();

    if (mod && key === "a") {
      e.preventDefault();
      e.stopPropagation();
      const all = visibleNodes();
      setSelectedPaths(new Set(all.map((n) => n.path)));
      if (all.length > 0 && !anchorPath()) {
        setAnchorPath(all[0].path);
      }
      return;
    }

    if (e.key === "Escape") {
      if (effectiveSelectedPaths().size > 0) {
        e.preventDefault();
        clearSelection();
      }
      return;
    }

    if (e.key === "F2") {
      e.preventDefault();
      selectSingleNode(node);
      if (node.kind === "folder") {
        startRename({ kind: "folder", path: node.path });
      } else {
        startRename({ kind: "file", docId: node.docId });
      }
      return;
    }

    if (e.key === "Delete" || (IS_MAC && e.metaKey && e.key === "Backspace")) {
      e.preventDefault();
      const current = selectedNodes();
      const targets =
        effectiveSelectedPaths().has(node.path) && current.length > 0
          ? current
          : [node];
      void deleteNodes(targets);
      return;
    }

    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const nodes = visibleNodes();
      const idx = nodes.findIndex((n) => n.path === node.path);
      if (idx === -1) return;
      const nextIdx =
        e.key === "ArrowDown"
          ? Math.min(nodes.length - 1, idx + 1)
          : Math.max(0, idx - 1);
      const nextNode = nodes[nextIdx];
      if (!nextNode) return;

      if (e.shiftKey) {
        if (anchorPath() === null) setAnchorPath(node.path);
        selectRangeTo(nextNode.path, false);
      } else {
        selectSingleNode(nextNode);
      }
      focusTreePath(nextNode.path, true);
      return;
    }

    if (e.key === "ArrowRight") {
      if (node.kind === "folder") {
        e.preventDefault();
        if (!props.workspace.expandedFolders()[node.path]) {
          handleToggleFolder(node.path);
        } else if (node.children.length > 0) {
          const firstChild = node.children[0];
          selectSingleNode(firstChild);
          focusTreePath(firstChild.path, true);
        }
      }
      return;
    }

    if (e.key === "ArrowLeft") {
      if (
        node.kind === "folder" &&
        props.workspace.expandedFolders()[node.path]
      ) {
        e.preventDefault();
        handleToggleFolder(node.path);
        return;
      }
      const parent = getParentFolder(node.path);
      if (parent) {
        e.preventDefault();
        const parentNode = visibleNodes().find((n) => n.path === parent);
        if (parentNode) {
          selectSingleNode(parentNode);
          focusTreePath(parentNode.path, true);
        }
      }
      return;
    }

    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      const current = selectedNodes();
      if (
        e.key === "Enter" &&
        effectiveSelectedPaths().has(node.path) &&
        current.length > 1
      ) {
        const files = current.filter((n): n is TreeFile => n.kind === "file");
        for (const f of files) {
          props.tabs.openFile(f.docId, { preview: false });
        }
        return;
      }
      selectSingleNode(node);
      if (node.kind === "folder") {
        handleToggleFolder(node.path);
      } else {
        props.tabs.openFile(node.docId, { preview: e.key === " " });
      }
    }
  };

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
      const doc = props.workspace.getDocument(createdId);
      if (doc) {
        const createdPath = getDocPath(doc);
        setSelectedPaths(new Set([createdPath]));
        setAnchorPath(createdPath);
        setSelectedFolder(doc.folder);
      }
      props.tabs.openFile(createdId, { preview: false });
      return true;
    }
    const ok = await props.workspace.createFolder(state.parentFolder, name);
    if (ok) {
      setInlineCreate(null);
      const createdPath = state.parentFolder
        ? `${state.parentFolder}/${name.trim()}`
        : name.trim();
      setSelectedPaths(new Set([createdPath]));
      setAnchorPath(createdPath);
      setSelectedFolder(createdPath);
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
        const doc = props.workspace.getDocument(target.docId);
        if (doc) {
          const newPath = getDocPath(doc);
          setSelectedPaths(new Set([newPath]));
          setAnchorPath(newPath);
        }
      }
      return ok;
    }
    const parent = getParentFolder(target.path);
    const newPath = parent ? `${parent}/${name.trim()}` : name.trim();
    const ok = await props.workspace.renameFolder(target.path, name);
    if (ok) {
      setInlineRename(null);
      setSelectedPaths(new Set([newPath]));
      setAnchorPath(newPath);
      setSelectedFolder(newPath);
    }
    return ok;
  };

  const openContextMenu = (e: MouseEvent, target: ContextMenuTarget) => {
    if (!hasWorkspace()) return;
    setContextMenu({ x: e.clientX, y: e.clientY, target });
  };

  const handleContextMenuNode = (node: TreeNode, e: MouseEvent) => {
    const current = selectedNodes();
    if (effectiveSelectedPaths().has(node.path) && current.length > 1) {
      openContextMenu(e, { kind: "selection", items: current });
      return;
    }
    selectSingleNode(node);
    if (node.kind === "folder") {
      openContextMenu(e, { kind: "folder", path: node.path });
    } else {
      openContextMenu(e, {
        kind: "file",
        docId: node.docId,
        folder: node.folder,
      });
    }
  };

  const handleDragStartNode = (node: TreeNode) => {
    const current = selectedNodes();
    const items =
      effectiveSelectedPaths().has(node.path) && current.length > 1
        ? current.map(nodeToDragPayload)
        : [nodeToDragPayload(node)];
    setDragItems(items);
    if (items.length === 1 && items[0].kind === "file") {
      props.tabs.startDragFile(items[0].docId);
    }
  };

  const handleDragOverFolder = (e: DragEvent, folderPath: string) => {
    const mode = classifyTreeDrag(dragItems().length, e.dataTransfer);
    if (mode === "none") return;
    if (mode === "external") {
      if (!hasWorkspace()) return;
      e.preventDefault();
      e.stopPropagation();
      if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
      setDropTarget(folderPath);
      return;
    }

    const items = dragItems();
    e.preventDefault();
    e.stopPropagation();
    if (props.workspace.canMoveItems(items, folderPath)) {
      if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
      setDropTarget(folderPath);
    } else {
      if (e.dataTransfer) e.dataTransfer.dropEffect = "none";
      setDropTarget(null);
    }
  };

  const handleDropOnFolder = (e: DragEvent, folderPath: string) => {
    const mode = classifyTreeDrag(dragItems().length, e.dataTransfer);
    if (mode === "none") return;

    if (mode === "external") {
      const root = props.workspace.rootPath();
      if (!root) return;
      e.preventDefault();
      e.stopPropagation();
      setDropTarget(null);
      const transport = getTransport();
      if (transport.capabilities.readOnly) return;
      const snapshotted = snapshotDroppedFiles(e.dataTransfer, (file) =>
        transport.capabilities.nativeFilePaths
          ? transport.getPathForFile(file)
          : "",
      );
      if (snapshotted.length === 0) return;
      void importSnapshottedExternalFiles(
        root,
        folderPath,
        snapshotted,
        transport,
      )
        .then(async (result) => {
          if (props.workspace.rootPath() !== root) return;
          if (result.imported.length > 0) {
            if (folderPath) {
              props.workspace.expandAncestors(folderPath);
            }
            await props.workspace.loadFolder(folderPath, true);
            void props.workspace.refreshGitStatus();

            const importedPaths = result.imported.map((entry) => entry.path);
            const first = result.imported[0];
            setSelectedPaths(new Set(importedPaths));
            setAnchorPath(first.path);
            setSelectedFolder(
              first.kind === "folder" ? first.path : folderPath,
            );

            if (result.imported.length === 1 && first.kind === "file") {
              await props.workspace.ensureDocumentByPath(first.path);
            }
            requestAnimationFrame(() => {
              focusTreePath(first.path, true);
            });
          }

          const notice = formatExternalImportNotice(result);
          if (notice) {
            lspClient.flashStatusNotice(notice);
          }
        })
        .catch((err) => {
          console.error("Failed to import dropped files:", err);
          lspClient.flashStatusNotice("Failed to import dropped files");
        });
      return;
    }

    const items = dragItems();
    e.preventDefault();
    e.stopPropagation();
    void props.workspace.moveItems(items, folderPath).then((moved) => {
      if (moved) clearSelection();
    });
    setDragItems([]);
    setDropTarget(null);
    props.tabs.endDragFile();
  };

  const handleDragEnd = () => {
    setDragItems([]);
    setDropTarget(null);
    props.tabs.endDragFile();
  };

  const menuItems = createMemo<ContextMenuItem[]>(() => {
    const menu = contextMenu();
    if (!menu) return [];
    const { target } = menu;

    const rootPath = props.workspace.rootPath();

    if (target.kind === "selection") {
      const fileNodes = target.items.filter(
        (item): item is TreeFile => item.kind === "file",
      );
      const items: ContextMenuItem[] = [];
      if (fileNodes.length > 0) {
        items.push({
          id: "open-selected",
          label:
            fileNodes.length === 1
              ? "Open file"
              : `Open ${fileNodes.length} files`,
          onSelect: () => {
            for (const f of fileNodes) {
              props.tabs.openFile(f.docId, { preview: false });
            }
          },
        });
      }
      if (rootPath) {
        items.push({
          id: "copy-selected-paths",
          label: "Copy Path",
          separatorBefore: fileNodes.length > 0,
          onSelect: () =>
            void copyTextToClipboard(
              target.items
                .map((item) => joinAbsolutePath(rootPath, item.path))
                .join("\n"),
            ),
        });
      }
      items.push({
        id: "copy-selected-rel-paths",
        label: "Copy Relative Path",
        separatorBefore: !rootPath && fileNodes.length > 0,
        onSelect: () =>
          void copyTextToClipboard(
            target.items.map((item) => item.path).join("\n"),
          ),
      });
      items.push({
        id: "delete-selected",
        label: `Delete ${target.items.length} items`,
        shortcut: IS_MAC ? "⌘⌫" : "Del",
        separatorBefore: true,
        onSelect: () => void deleteNodes(target.items),
      });
      return items;
    }

    if (target.kind === "file") {
      const doc = props.workspace.getDocument(target.docId);
      const relPath = doc ? getDocPath(doc) : "";
      const availableEditors = doc ? props.tabs.getAvailableEditors(doc) : [];
      const primaryEditorId = doc
        ? (props.tabs.resolvePreferredProvider(doc)?.id ??
          availableEditors[0]?.id)
        : undefined;
      const alternateItems: ContextMenuItem[] =
        availableEditors.length > 1
          ? availableEditors
              .filter((provider) => provider.id !== primaryEditorId)
              .map((provider) => ({
                id: `open-with-${provider.id}`,
                label: `Open as ${provider.label}`,
                onSelect: () =>
                  props.tabs.openFile(target.docId, {
                    editorId: provider.id,
                    preview: false,
                    rememberEditor: true,
                  }),
              }))
          : [];

      const pathItems = relPath
        ? createFilePathMenuItems({
            rootPath,
            relPath,
            kind: "file",
            separatorBefore: true,
          })
        : [];

      const readOnly = transportCapabilities().readOnly;
      return [
        {
          id: "open",
          label: "Open",
          onSelect: () => props.tabs.openFile(target.docId, { preview: false }),
        },
        ...alternateItems,
        ...(!readOnly
          ? [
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
            ]
          : []),
        ...pathItems,
        ...(!readOnly
          ? [
              {
                id: "rename",
                label: "Rename",
                shortcut: "F2",
                separatorBefore: true,
                onSelect: () =>
                  startRename({ kind: "file", docId: target.docId }),
              },
              {
                id: "delete",
                label: "Delete",
                shortcut: IS_MAC ? "⌘⌫" : "Del",
                onSelect: () => {
                  void props.workspace
                    .deleteFile(target.docId)
                    .then((removed) => {
                      props.tabs.closeTabsForDocs(removed);
                      clearSelection();
                    });
                },
              },
            ]
          : []),
      ];
    }

    if (target.kind === "folder") {
      const existingScope = props.workspace.findScopeByPath(target.path);
      const scopeItems: ContextMenuItem[] = existingScope
        ? [
            ...(props.workspace.activeScopePath() !== target.path
              ? [
                  {
                    id: "focus-scope",
                    label: "Focus scope",
                    separatorBefore: true,
                    onSelect: () => props.workspace.setActiveScope(target.path),
                  },
                ]
              : []),
            {
              id: "unpin-scope",
              label: "Remove scope",
              separatorBefore:
                props.workspace.activeScopePath() === target.path,
              onSelect: () =>
                void props.workspace.removeScope(existingScope.id),
            },
          ]
        : [
            {
              id: "pin-scope",
              label: "Pin as scope",
              separatorBefore: true,
              onSelect: () =>
                void props.workspace.addScope(target.path, undefined, true),
            },
          ];

      const folderPathItems = createFilePathMenuItems({
        rootPath,
        relPath: target.path,
        kind: "folder",
        separatorBefore: true,
      });

      const readOnly = transportCapabilities().readOnly;
      return [
        ...(!readOnly
          ? [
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
            ]
          : []),
        ...scopeItems,
        ...folderPathItems,
        ...(!readOnly
          ? [
              {
                id: "rename",
                label: "Rename",
                shortcut: "F2",
                separatorBefore: true,
                onSelect: () =>
                  startRename({ kind: "folder", path: target.path }),
              },
              {
                id: "delete",
                label: "Delete",
                shortcut: IS_MAC ? "⌘⌫" : "Del",
                onSelect: () => {
                  if (
                    selectedFolder() === target.path ||
                    selectedFolder().startsWith(`${target.path}/`)
                  ) {
                    setSelectedFolder(baseFolder());
                  }
                  void props.workspace
                    .deleteFolder(target.path)
                    .then((removed) => {
                      props.tabs.closeTabsForDocs(removed);
                      clearSelection();
                    });
                },
              },
            ]
          : []),
      ];
    }

    const base = baseFolder();
    const readOnly = transportCapabilities().readOnly;
    const shellIntegration = transportCapabilities().shellIntegration;
    return [
      ...(!readOnly
        ? [
            {
              id: "new-file",
              label: "New file",
              onSelect: () => startCreate("file", base),
            },
            {
              id: "new-folder",
              label: "New folder",
              onSelect: () => startCreate("folder", base),
            },
          ]
        : []),
      ...(shellIntegration
        ? [
            {
              id: "reveal-root",
              label: REVEAL_IN_FILE_MANAGER_LABEL,
              separatorBefore: !readOnly,
              onSelect: () => revealEntryInFileManager(base),
            },
          ]
        : []),
      ...(rootPath
        ? [
            {
              id: "copy-root-path",
              label: "Copy Path",
              onSelect: () =>
                void copyTextToClipboard(joinAbsolutePath(rootPath, base)),
            },
          ]
        : []),
      {
        id: "collapse-all",
        label: "Collapse all",
        separatorBefore: true,
        onSelect: () => handleCollapseAll(),
      },
      ...(base
        ? [
            {
              id: "return-vault-root",
              label: "Return to vault root",
              separatorBefore: true,
              onSelect: () => props.workspace.setActiveScope(""),
            },
          ]
        : []),
    ];
  });

  const selectionBadge = () => {
    const count = selectedNodes().length;
    return count > 1 ? `${count} selected` : undefined;
  };

  return (
    <div class="view-container">
      <DockViewHeader title="Files" badge={selectionBadge()}>
        <Show when={hasWorkspace()}>
          <Show when={!transportCapabilities().readOnly}>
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
          </Show>
          <button
            type="button"
            class="icon-btn"
            title="Collapse all folders"
            aria-label="Collapse all folders"
            onClick={() => handleCollapseAll()}
          >
            <CollapseAllIcon size={14} />
          </button>
        </Show>
      </DockViewHeader>

      <Show
        when={hasWorkspace()}
        fallback={
          <div class="view-empty">
            <p class="view-empty-text">No vault open</p>
            <button
              type="button"
              class="subtle-btn"
              onClick={() => void props.workspace.pickWorkspaceFolder()}
            >
              Add vault
            </button>
          </div>
        }
      >
        <ScopeBar workspace={props.workspace} />

        <div
          ref={(el) => {
            scrollEl = el;
          }}
          class={{
            "view-scroll": true,
            "is-drop-root": dropTarget() === baseFolder(),
          }}
          onClick={(e) => {
            if (e.target === e.currentTarget) {
              clearSelection();
              setSelectedFolder(baseFolder());
            }
          }}
          onContextMenu={(e) => {
            e.preventDefault();
            clearSelection();
            setSelectedFolder(baseFolder());
            openContextMenu(e, { kind: "root" });
          }}
          onDragOver={(e) =>
            handleDragOverFolder(
              e,
              resolveTreeDropTargetFolder({ kind: "root" }, baseFolder()),
            )
          }
          onDragLeave={(e) => {
            const container = e.currentTarget as HTMLElement;
            const related = e.relatedTarget as Node | null;
            if (related && container.contains(related)) {
              return;
            }
            // In Chromium/Wayland Electron, dragleave can fire with
            // relatedTarget === null when crossing child nodes inside the tree.
            const rect = container.getBoundingClientRect();
            const insideBounds =
              (e.clientX !== 0 || e.clientY !== 0) &&
              e.clientX > rect.left &&
              e.clientX < rect.right &&
              e.clientY > rect.top &&
              e.clientY < rect.bottom;
            if (insideBounds) {
              return;
            }
            setDropTarget(null);
          }}
          onDrop={(e) =>
            handleDropOnFolder(
              e,
              resolveTreeDropTargetFolder({ kind: "root" }, baseFolder()),
            )
          }
        >
          <FileTree
            nodes={props.workspace.scopedFileTree()}
            documents={props.workspace.documents}
            activeDocId={props.tabs.activeDocId()}
            selectedFolder={selectedFolder()}
            selectedPaths={effectiveSelectedPaths()}
            expandedFolders={props.workspace.expandedFolders()}
            inlineCreate={inlineCreate()}
            inlineRename={inlineRename()}
            draggedPaths={draggedPaths()}
            dropTarget={dropTarget()}
            parentPath={baseFolder()}
            getGitStatus={(path) => props.workspace.getGitStatus(path)}
            getDiagnosticSummary={(path) => diagnosticSummaryMap().get(path)}
            onClickNode={handleClickNode}
            onPinFile={(docId, folder) => {
              const doc = props.workspace.getDocument(docId);
              if (doc) {
                const p = getDocPath(doc);
                setSelectedPaths(new Set([p]));
                setAnchorPath(p);
              }
              setSelectedFolder(folder);
              props.tabs.openFile(docId, { preview: false });
            }}
            onKeyDownNode={handleKeyDownNode}
            onCommitCreate={commitCreate}
            onCancelCreate={() => setInlineCreate(null)}
            onCommitRename={commitRename}
            onCancelRename={() => setInlineRename(null)}
            onContextMenuNode={handleContextMenuNode}
            onDragStartNode={handleDragStartNode}
            onDragOverFolder={handleDragOverFolder}
            onDropOnFolder={handleDropOnFolder}
            onDragEndItem={handleDragEnd}
          />
          <Show
            when={
              baseFolder() !== "" &&
              props.workspace.scopedFileTree().length === 0 &&
              !props.workspace.isFolderLoading(baseFolder()) &&
              inlineCreate() === null
            }
          >
            <div class="scope-empty-hint">
              <span>Empty scope</span>
              <button
                type="button"
                class="scope-empty-link"
                onClick={(e) => {
                  e.stopPropagation();
                  props.workspace.setActiveScope("");
                }}
              >
                Back to vault root
              </button>
            </div>
          </Show>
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
