import { createMemo, createSignal, For, Show } from "solid-js";
import { Portal } from "@solidjs/web";
import type {
  RecentWorkspace,
  VaultColorId,
  VaultRailFolderItem,
  VaultRailItem,
} from "@shared/ipc";
import {
  createFolderForVault,
  createFolderFromVaultDrop,
  findVaultLocation,
  getVaultDisplayName,
  getVaultMiniGlyph,
  isVaultActiveInFolder,
  listRailFolders,
  moveVaultToFolder,
  removeVaultFromFolder,
  reorderTopLevelItem,
  toggleFolderCollapsed,
  ungroupFolder,
  updateFolderMeta,
  type VaultRailDragSource,
} from "@shared/vaultRail";
import { ContextMenu, type ContextMenuItem } from "../components/ContextMenu";
import {
  FolderOpenIcon,
  PlusIcon,
  SettingsIcon,
  VaultPresetIconGlyph,
} from "../components/Icons";
import type { WorkspaceState } from "../store/workspace";
import type { WorkbenchLayout } from "./layout";
import { withShortcutHint } from "./shortcuts";
import {
  FolderEditPopover,
  resolveVaultImageUrl,
  VaultCustomizePopover,
  VaultTileVisual,
} from "./VaultCustomizePopover";

const VAULT_RAIL_DRAG_MIME = "application/x-celestite-vault-rail";

interface VaultRailSectionProps {
  workspace: WorkspaceState;
  layout: WorkbenchLayout;
  onOpenSettings: () => void;
  onRequestAddVault: () => void;
  onRequestSwitchVault: (dirPath: string) => void;
  onRequestRemoveVault: (dirPath: string) => void;
}

type RailContextMenuState =
  | {
      kind: "vault";
      x: number;
      y: number;
      anchorX: number;
      anchorY: number;
      vaultPath: string;
    }
  | {
      kind: "folder";
      x: number;
      y: number;
      anchorX: number;
      anchorY: number;
      folderId: string;
    };

type RailDropTarget =
  | { kind: "top-edge"; index: number; placement: "before" | "after" }
  | { kind: "vault-stack"; targetVaultPath: string }
  | { kind: "folder-into"; folderId: string }
  | {
      kind: "folder-slot";
      folderId: string;
      vaultIndex: number;
      placement: "before" | "after";
    };

interface RailTooltipState {
  left: number;
  top: number;
  title: string;
  subtitle: string;
  monoSubtitle?: boolean;
}

interface CustomizeTargetState {
  vaultPath: string;
  anchorX: number;
  anchorY: number;
}

type FolderEditorState =
  | {
      mode: "edit";
      folderId: string;
      initialName: string;
      initialColor?: VaultColorId;
      anchorX: number;
      anchorY: number;
    }
  | {
      mode: "create";
      vaultPath: string;
      initialName: string;
      anchorX: number;
      anchorY: number;
    };

function generateFolderId(): string {
  if (
    typeof crypto !== "undefined" &&
    typeof crypto.randomUUID === "function"
  ) {
    return `folder-${crypto.randomUUID().slice(0, 8)}`;
  }
  return `folder-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

function formatFolderSummary(
  folder: VaultRailFolderItem,
  vaultMap: Map<string, RecentWorkspace>,
): string {
  const names = folder.vaultPaths
    .map((p) => vaultMap.get(p))
    .filter((v): v is RecentWorkspace => Boolean(v))
    .map((v) => getVaultDisplayName(v));
  const count = names.length;
  const countLabel = `${count} ${count === 1 ? "vault" : "vaults"}`;
  if (count === 0) return countLabel;
  const preview = names.slice(0, 3).join(", ");
  return count > 3
    ? `${countLabel} · ${preview}, …`
    : `${countLabel} · ${preview}`;
}

export function VaultRailSection(props: VaultRailSectionProps) {
  const [contextMenu, setContextMenu] =
    createSignal<RailContextMenuState | null>(null);
  const [tooltip, setTooltip] = createSignal<RailTooltipState | null>(null);
  const [customizeTarget, setCustomizeTarget] =
    createSignal<CustomizeTargetState | null>(null);
  const [folderEditor, setFolderEditor] =
    createSignal<FolderEditorState | null>(null);
  const [dragSource, setDragSource] = createSignal<VaultRailDragSource | null>(
    null,
  );
  const [dropTarget, setDropTarget] = createSignal<RailDropTarget | null>(null);

  const vaultByPath = createMemo(() => {
    const map = new Map<string, RecentWorkspace>();
    for (const vault of props.workspace.recentWorkspaces()) {
      map.set(vault.path, vault);
    }
    return map;
  });

  const railItems = () => props.workspace.vaultRailItems();

  const clearTooltip = () => setTooltip(null);

  const showTooltipForElement = (
    el: HTMLElement,
    title: string,
    subtitle: string,
    monoSubtitle = false,
  ) => {
    if (dragSource() || contextMenu() || customizeTarget() || folderEditor()) {
      return;
    }
    const rect = el.getBoundingClientRect();
    const left = rect.right + 10;
    const top = Math.max(
      24,
      Math.min(rect.top + rect.height / 2, window.innerHeight - 24),
    );
    setTooltip({ left, top, title, subtitle, monoSubtitle });
  };

  const isPrimaryOpen = () => {
    if (props.layout.docks.left.viewIds.length > 0) {
      return props.layout.docks.left.open;
    }
    return props.layout.docks.right.open;
  };

  const handleVaultClick = (vault: RecentWorkspace) => {
    if (vault.path === props.workspace.rootPath()) {
      if (!isPrimaryOpen()) {
        props.layout.togglePrimaryDock();
      }
      return;
    }
    props.onRequestSwitchVault(vault.path);
  };

  const commitRailItems = (next: VaultRailItem[]) => {
    void props.workspace.saveVaultRailItems(next);
  };

  const handleToggleFolder = (folderId: string) => {
    commitRailItems(toggleFolderCollapsed(railItems(), folderId));
  };

  const startDrag = (e: DragEvent, source: VaultRailDragSource) => {
    e.stopPropagation();
    clearTooltip();
    setContextMenu(null);
    setDragSource(source);
    setDropTarget(null);
    if (e.dataTransfer) {
      e.dataTransfer.setData(VAULT_RAIL_DRAG_MIME, JSON.stringify(source));
      e.dataTransfer.setData(
        "text/plain",
        source.kind === "vault" ? source.path : source.id,
      );
      e.dataTransfer.effectAllowed = "move";
    }
  };

  const endDrag = (e?: DragEvent) => {
    e?.stopPropagation();
    setDragSource(null);
    setDropTarget(null);
  };

  const resolveDragSource = (e: DragEvent): VaultRailDragSource | null => {
    const active = dragSource();
    if (active) return active;
    const raw = e.dataTransfer?.getData(VAULT_RAIL_DRAG_MIME);
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw) as VaultRailDragSource;
      if (parsed?.kind === "vault" && typeof parsed.path === "string") {
        return parsed;
      }
      if (parsed?.kind === "folder" && typeof parsed.id === "string") {
        return parsed;
      }
    } catch {
      // Ignore malformed payload
    }
    return null;
  };

  const applyDrop = (source: VaultRailDragSource, target: RailDropTarget) => {
    const current = railItems();
    switch (target.kind) {
      case "top-edge": {
        commitRailItems(
          reorderTopLevelItem(current, source, target.index, target.placement),
        );
        return;
      }
      case "vault-stack": {
        if (source.kind !== "vault" || source.path === target.targetVaultPath) {
          return;
        }
        commitRailItems(
          createFolderFromVaultDrop(
            current,
            source.path,
            target.targetVaultPath,
            generateFolderId(),
          ),
        );
        return;
      }
      case "folder-into": {
        if (source.kind !== "vault") return;
        commitRailItems(
          moveVaultToFolder(current, source.path, target.folderId),
        );
        return;
      }
      case "folder-slot": {
        if (source.kind !== "vault") return;
        const insertIndex =
          target.placement === "before"
            ? target.vaultIndex
            : target.vaultIndex + 1;
        commitRailItems(
          moveVaultToFolder(current, source.path, target.folderId, insertIndex),
        );
        return;
      }
    }
  };

  const computeRelativeRatio = (e: DragEvent): number => {
    const el = e.currentTarget as HTMLElement;
    const rect = el.getBoundingClientRect();
    if (rect.height <= 0) return 0.5;
    return Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
  };

  const handleTopVaultDragOver = (
    e: DragEvent,
    vaultPath: string,
    index: number,
  ) => {
    const source = dragSource();
    if (!source) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.dataTransfer) e.dataTransfer.dropEffect = "move";

    if (source.kind === "vault" && source.path === vaultPath) {
      setDropTarget(null);
      return;
    }

    const ratio = computeRelativeRatio(e);
    if (source.kind === "folder") {
      setDropTarget({
        kind: "top-edge",
        index,
        placement: ratio < 0.5 ? "before" : "after",
      });
      return;
    }

    if (ratio < 0.25) {
      setDropTarget({ kind: "top-edge", index, placement: "before" });
    } else if (ratio > 0.75) {
      setDropTarget({ kind: "top-edge", index, placement: "after" });
    } else {
      setDropTarget({ kind: "vault-stack", targetVaultPath: vaultPath });
    }
  };

  const handleCollapsedFolderDragOver = (
    e: DragEvent,
    folderId: string,
    index: number,
  ) => {
    const source = dragSource();
    if (!source) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.dataTransfer) e.dataTransfer.dropEffect = "move";

    if (source.kind === "folder" && source.id === folderId) {
      setDropTarget(null);
      return;
    }

    const ratio = computeRelativeRatio(e);
    if (source.kind === "folder") {
      setDropTarget({
        kind: "top-edge",
        index,
        placement: ratio < 0.5 ? "before" : "after",
      });
      return;
    }

    if (ratio < 0.25) {
      setDropTarget({ kind: "top-edge", index, placement: "before" });
    } else if (ratio > 0.75) {
      setDropTarget({ kind: "top-edge", index, placement: "after" });
    } else {
      setDropTarget({ kind: "folder-into", folderId });
    }
  };

  const handleExpandedFolderHeaderDragOver = (
    e: DragEvent,
    folderId: string,
    index: number,
  ) => {
    const source = dragSource();
    if (!source) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.dataTransfer) e.dataTransfer.dropEffect = "move";

    if (source.kind === "folder" && source.id === folderId) {
      setDropTarget(null);
      return;
    }

    const ratio = computeRelativeRatio(e);
    if (source.kind === "folder") {
      setDropTarget({
        kind: "top-edge",
        index,
        placement: ratio < 0.5 ? "before" : "after",
      });
      return;
    }

    if (ratio < 0.35) {
      setDropTarget({ kind: "top-edge", index, placement: "before" });
    } else {
      setDropTarget({ kind: "folder-into", folderId });
    }
  };

  const handleFolderMemberDragOver = (
    e: DragEvent,
    folderId: string,
    folderIndex: number,
    vaultPath: string,
    vaultIndex: number,
  ) => {
    const source = dragSource();
    if (!source) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.dataTransfer) e.dataTransfer.dropEffect = "move";

    if (source.kind === "folder") {
      if (source.id === folderId) {
        setDropTarget(null);
        return;
      }
      const ratio = computeRelativeRatio(e);
      setDropTarget({
        kind: "top-edge",
        index: folderIndex,
        placement: ratio < 0.5 ? "before" : "after",
      });
      return;
    }

    if (source.path === vaultPath) {
      setDropTarget(null);
      return;
    }

    const ratio = computeRelativeRatio(e);
    setDropTarget({
      kind: "folder-slot",
      folderId,
      vaultIndex,
      placement: ratio < 0.5 ? "before" : "after",
    });
  };

  const handleTrailingDropDragOver = (e: DragEvent) => {
    const source = dragSource();
    if (!source) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
    setDropTarget({
      kind: "top-edge",
      index: railItems().length,
      placement: "after",
    });
  };

  const handleDropEvent = (e: DragEvent) => {
    const source = resolveDragSource(e);
    const target = dropTarget();
    if (!source) return;
    e.preventDefault();
    e.stopPropagation();
    if (target) {
      applyDrop(source, target);
    }
    endDrag();
  };

  const openVaultContextMenu = (e: MouseEvent, vaultPath: string) => {
    e.preventDefault();
    e.stopPropagation();
    clearTooltip();
    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
    setContextMenu({
      kind: "vault",
      x: e.clientX,
      y: e.clientY,
      anchorX: rect.right + 10,
      anchorY: rect.top,
      vaultPath,
    });
  };

  const openFolderContextMenu = (e: MouseEvent, folderId: string) => {
    e.preventDefault();
    e.stopPropagation();
    clearTooltip();
    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
    setContextMenu({
      kind: "folder",
      x: e.clientX,
      y: e.clientY,
      anchorX: rect.right + 10,
      anchorY: rect.top,
      folderId,
    });
  };

  const menuItems = (): ContextMenuItem[] => {
    const menu = contextMenu();
    if (!menu) return [];

    if (menu.kind === "folder") {
      const folder = railItems().find(
        (i): i is VaultRailFolderItem =>
          i.kind === "folder" && i.id === menu.folderId,
      );
      if (!folder) return [];
      return [
        {
          id: "toggle-folder",
          label: folder.collapsed ? "Expand" : "Collapse",
          onSelect: () => handleToggleFolder(folder.id),
        },
        {
          id: "edit-folder",
          label: "Edit folder…",
          onSelect: () => {
            clearTooltip();
            setFolderEditor({
              mode: "edit",
              folderId: folder.id,
              initialName: folder.name,
              initialColor: folder.color,
              anchorX: menu.anchorX,
              anchorY: menu.anchorY,
            });
          },
        },
        {
          id: "ungroup-folder",
          label: "Ungroup",
          separatorBefore: true,
          onSelect: () =>
            commitRailItems(ungroupFolder(railItems(), folder.id)),
        },
      ];
    }

    const vault = vaultByPath().get(menu.vaultPath);
    if (!vault) return [];
    const isCurrent = vault.path === props.workspace.rootPath();
    const location = findVaultLocation(railItems(), vault.path);
    const currentFolderId =
      location?.kind === "folder" ? location.folderId : null;
    const existingFolders = listRailFolders(railItems());

    const moveToFolderSubmenu: ContextMenuItem[] = [
      ...existingFolders.map((f) => ({
        id: `move-into-${f.id}`,
        label: f.id === currentFolderId ? `${f.name} (current)` : f.name,
        disabled: f.id === currentFolderId,
        onSelect: () =>
          commitRailItems(moveVaultToFolder(railItems(), vault.path, f.id)),
      })),
      {
        id: "move-into-new-folder",
        label: "New folder…",
        separatorBefore: existingFolders.length > 0,
        onSelect: () => {
          clearTooltip();
          setFolderEditor({
            mode: "create",
            vaultPath: vault.path,
            initialName: "Group",
            anchorX: menu.anchorX,
            anchorY: menu.anchorY,
          });
        },
      },
    ];

    const items: ContextMenuItem[] = [];
    if (!isCurrent) {
      items.push({
        id: "open-vault",
        label: "Switch to vault",
        onSelect: () => props.onRequestSwitchVault(vault.path),
      });
    }
    items.push({
      id: "customize-vault",
      label: "Customize…",
      onSelect: () => {
        clearTooltip();
        setCustomizeTarget({
          vaultPath: vault.path,
          anchorX: menu.anchorX,
          anchorY: menu.anchorY,
        });
      },
    });
    items.push({
      id: "move-to-folder",
      label: "Move to folder",
      separatorBefore: true,
      submenu: moveToFolderSubmenu,
    });
    if (currentFolderId) {
      items.push({
        id: "remove-from-folder",
        label: "Remove from folder",
        onSelect: () =>
          commitRailItems(removeVaultFromFolder(railItems(), vault.path)),
      });
    }
    items.push({
      id: "remove-vault",
      label: "Remove from list",
      separatorBefore: true,
      onSelect: () => props.onRequestRemoveVault(vault.path),
    });
    return items;
  };

  const activeCustomizeVault = createMemo(() => {
    const target = customizeTarget();
    if (!target) return null;
    const vault = vaultByPath().get(target.vaultPath);
    if (!vault) return null;
    return { vault, anchorX: target.anchorX, anchorY: target.anchorY };
  });

  const isTopEdgeBefore = (index: number) => {
    const t = dropTarget();
    return (
      t?.kind === "top-edge" && t.index === index && t.placement === "before"
    );
  };

  const isTopEdgeAfter = (index: number) => {
    const t = dropTarget();
    return (
      t?.kind === "top-edge" && t.index === index && t.placement === "after"
    );
  };

  const isTrailingDropActive = () => {
    const t = dropTarget();
    return (
      t?.kind === "top-edge" &&
      t.index === railItems().length &&
      t.placement === "after"
    );
  };

  const renderVaultTile = (
    vault: RecentWorkspace,
    options: {
      inFolder?: {
        folderId: string;
        folderIndex: () => number;
        vaultIndex: () => number;
      };
      topIndex?: () => number;
    },
  ) => {
    const isActive = () => vault.path === props.workspace.rootPath();
    const isDragging = () => {
      const src = dragSource();
      return src?.kind === "vault" && src.path === vault.path;
    };
    const isStackTarget = () => {
      const t = dropTarget();
      return t?.kind === "vault-stack" && t.targetVaultPath === vault.path;
    };
    const isDropBefore = () => {
      const t = dropTarget();
      if (options.inFolder) {
        return (
          t?.kind === "folder-slot" &&
          t.folderId === options.inFolder.folderId &&
          t.vaultIndex === options.inFolder.vaultIndex() &&
          t.placement === "before"
        );
      }
      return (
        options.topIndex !== undefined && isTopEdgeBefore(options.topIndex())
      );
    };
    const isDropAfter = () => {
      const t = dropTarget();
      if (options.inFolder) {
        return (
          t?.kind === "folder-slot" &&
          t.folderId === options.inFolder.folderId &&
          t.vaultIndex === options.inFolder.vaultIndex() &&
          t.placement === "after"
        );
      }
      return (
        options.topIndex !== undefined && isTopEdgeAfter(options.topIndex())
      );
    };

    const displayName = () => getVaultDisplayName(vault);

    return (
      <div
        class={{
          "vault-rail-slot": true,
          "is-drop-before": isDropBefore(),
          "is-drop-after": isDropAfter(),
        }}
      >
        <button
          type="button"
          role="listitem"
          draggable="true"
          data-vault-color={vault.color ?? "neutral"}
          class={{
            "vault-rail-btn": true,
            "is-active": isActive(),
            "is-dragging": isDragging(),
            "is-drop-stack": isStackTarget(),
            "is-in-folder": Boolean(options.inFolder),
          }}
          aria-label={displayName()}
          aria-current={isActive() ? "true" : undefined}
          onClick={() => handleVaultClick(vault)}
          onContextMenu={(e) => openVaultContextMenu(e, vault.path)}
          onMouseEnter={(e) =>
            showTooltipForElement(
              e.currentTarget,
              displayName(),
              vault.displayPath,
              true,
            )
          }
          onMouseLeave={clearTooltip}
          onFocus={(e) =>
            showTooltipForElement(
              e.currentTarget,
              displayName(),
              vault.displayPath,
              true,
            )
          }
          onBlur={clearTooltip}
          onDragStart={(e) => startDrag(e, { kind: "vault", path: vault.path })}
          onDragOver={(e) => {
            if (options.inFolder) {
              handleFolderMemberDragOver(
                e,
                options.inFolder.folderId,
                options.inFolder.folderIndex(),
                vault.path,
                options.inFolder.vaultIndex(),
              );
            } else if (options.topIndex !== undefined) {
              handleTopVaultDragOver(e, vault.path, options.topIndex());
            }
          }}
          onDrop={handleDropEvent}
          onDragEnd={endDrag}
        >
          <VaultTileVisual
            name={vault.name}
            alias={vault.alias}
            shortLabel={vault.shortLabel}
            icon={vault.icon}
            autoIconDataUrl={vault.autoIconDataUrl}
            customIconDataUrl={vault.customIconDataUrl}
            iconSize={15}
          />
        </button>
      </div>
    );
  };

  const renderFolderItem = (
    folder: VaultRailFolderItem,
    index: () => number,
  ) => {
    const members = createMemo(() =>
      folder.vaultPaths
        .map((p) => vaultByPath().get(p))
        .filter((v): v is RecentWorkspace => Boolean(v)),
    );
    const hasActiveVault = () =>
      isVaultActiveInFolder(folder, props.workspace.rootPath());
    const isDragging = () => {
      const src = dragSource();
      return src?.kind === "folder" && src.id === folder.id;
    };
    const isDropInto = () => {
      const t = dropTarget();
      return t?.kind === "folder-into" && t.folderId === folder.id;
    };
    const folderSummary = () => formatFolderSummary(folder, vaultByPath());

    return (
      <div
        class={{
          "vault-rail-slot": true,
          "is-folder-slot": true,
          "is-drop-before": isTopEdgeBefore(index()),
          "is-drop-after": isTopEdgeAfter(index()),
        }}
      >
        <Show
          when={folder.collapsed}
          fallback={
            <div
              class={{
                "vault-folder-capsule": true,
                "is-dragging": isDragging(),
                "is-drop-into": isDropInto(),
              }}
              data-vault-color={folder.color ?? "neutral"}
              role="group"
              aria-label={folder.name}
            >
              <button
                type="button"
                draggable="true"
                class="vault-folder-header"
                data-vault-color={folder.color ?? "neutral"}
                aria-label={`${folder.name} folder`}
                aria-expanded="true"
                onClick={() => handleToggleFolder(folder.id)}
                onContextMenu={(e) => openFolderContextMenu(e, folder.id)}
                onMouseEnter={(e) =>
                  showTooltipForElement(
                    e.currentTarget,
                    folder.name,
                    folderSummary(),
                  )
                }
                onMouseLeave={clearTooltip}
                onFocus={(e) =>
                  showTooltipForElement(
                    e.currentTarget,
                    folder.name,
                    folderSummary(),
                  )
                }
                onBlur={clearTooltip}
                onDragStart={(e) =>
                  startDrag(e, { kind: "folder", id: folder.id })
                }
                onDragOver={(e) =>
                  handleExpandedFolderHeaderDragOver(e, folder.id, index())
                }
                onDrop={handleDropEvent}
                onDragEnd={endDrag}
              >
                <FolderOpenIcon size={13} />
              </button>

              <div class="vault-folder-members">
                <For each={members()}>
                  {(member, memberIdx) =>
                    renderVaultTile(member, {
                      inFolder: {
                        folderId: folder.id,
                        folderIndex: index,
                        vaultIndex: memberIdx,
                      },
                    })
                  }
                </For>
              </div>
            </div>
          }
        >
          <button
            type="button"
            role="listitem"
            draggable="true"
            data-vault-color={folder.color ?? "neutral"}
            class={{
              "vault-folder-collapsed": true,
              "is-active": hasActiveVault(),
              "is-dragging": isDragging(),
              "is-drop-stack": isDropInto(),
            }}
            aria-label={`${folder.name} folder (${members().length} vaults)`}
            aria-expanded="false"
            onClick={() => handleToggleFolder(folder.id)}
            onContextMenu={(e) => openFolderContextMenu(e, folder.id)}
            onMouseEnter={(e) =>
              showTooltipForElement(
                e.currentTarget,
                folder.name,
                folderSummary(),
              )
            }
            onMouseLeave={clearTooltip}
            onFocus={(e) =>
              showTooltipForElement(
                e.currentTarget,
                folder.name,
                folderSummary(),
              )
            }
            onBlur={clearTooltip}
            onDragStart={(e) => startDrag(e, { kind: "folder", id: folder.id })}
            onDragOver={(e) =>
              handleCollapsedFolderDragOver(e, folder.id, index())
            }
            onDrop={handleDropEvent}
            onDragEnd={endDrag}
          >
            <span class="vault-folder-mini-grid" aria-hidden="true">
              <For each={members().slice(0, 4)}>
                {(member) => {
                  const miniImg = () => resolveVaultImageUrl(member);
                  return (
                    <span
                      class="vault-folder-mini-cell"
                      data-vault-color={member.color ?? "neutral"}
                    >
                      <Show
                        when={
                          member.icon?.kind === "preset" && member.icon.name
                        }
                        fallback={
                          <Show
                            when={miniImg()}
                            fallback={
                              <span class="vault-folder-mini-glyph">
                                {getVaultMiniGlyph(member)}
                              </span>
                            }
                          >
                            {(src) => (
                              <img
                                class="vault-folder-mini-img"
                                src={src()}
                                alt=""
                                draggable={false}
                              />
                            )}
                          </Show>
                        }
                      >
                        <VaultPresetIconGlyph
                          name={
                            member.icon?.kind === "preset"
                              ? member.icon.name
                              : "crystal"
                          }
                          size={8}
                        />
                      </Show>
                    </span>
                  );
                }}
              </For>
            </span>
          </button>
        </Show>
      </div>
    );
  };

  return (
    <div
      class="vault-rail-section"
      aria-label="Vaults"
      onDragLeave={(e) => {
        const related = e.relatedTarget as Node | null;
        if (related && (e.currentTarget as HTMLElement).contains(related)) {
          return;
        }
        setDropTarget(null);
      }}
    >
      <div
        class="vault-rail-list"
        role="list"
        onScroll={clearTooltip}
        onDragOver={(e) => {
          if (e.target === e.currentTarget) {
            handleTrailingDropDragOver(e);
          }
        }}
        onDrop={(e) => {
          if (e.target === e.currentTarget) {
            handleDropEvent(e);
          }
        }}
      >
        <For each={railItems()}>
          {(item, index) => (
            <Show
              when={item.kind === "folder"}
              fallback={
                <Show
                  when={item.kind === "vault" && vaultByPath().get(item.path)}
                >
                  {(vault) => renderVaultTile(vault(), { topIndex: index })}
                </Show>
              }
            >
              {renderFolderItem(item as VaultRailFolderItem, index)}
            </Show>
          )}
        </For>

        <div
          class={{
            "vault-rail-slot": true,
            "vault-rail-add-slot": true,
            "is-drop-before": isTrailingDropActive(),
          }}
          onDragOver={handleTrailingDropDragOver}
          onDrop={handleDropEvent}
        >
          <button
            type="button"
            class="vault-rail-add"
            aria-label="Add vault"
            onClick={() => props.onRequestAddVault()}
            onMouseEnter={(e) =>
              showTooltipForElement(
                e.currentTarget,
                "Add vault…",
                withShortcutHint(
                  "Open local folder",
                  props.workspace.settings().shortcuts.openFolder,
                ),
              )
            }
            onMouseLeave={clearTooltip}
            onFocus={(e) =>
              showTooltipForElement(
                e.currentTarget,
                "Add vault…",
                withShortcutHint(
                  "Open local folder",
                  props.workspace.settings().shortcuts.openFolder,
                ),
              )
            }
            onBlur={clearTooltip}
          >
            <PlusIcon size={14} />
          </button>
        </div>
      </div>

      <div class="vault-rail-footer">
        <button
          type="button"
          class="icon-btn vault-rail-settings"
          title={withShortcutHint(
            "Settings",
            props.workspace.settings().shortcuts.openSettings,
          )}
          aria-label="Settings"
          onClick={() => props.onOpenSettings()}
        >
          <SettingsIcon size={15} />
        </button>
      </div>

      <Show when={tooltip()}>
        {(tip) => (
          <Portal>
            <div
              class="vault-rail-tooltip"
              role="tooltip"
              style={{
                left: `${tip().left}px`,
                top: `${tip().top}px`,
              }}
            >
              <div class="vault-rail-tooltip-title">{tip().title}</div>
              <Show when={tip().subtitle}>
                <div
                  class={{
                    "vault-rail-tooltip-sub": true,
                    "is-mono": Boolean(tip().monoSubtitle),
                  }}
                >
                  {tip().subtitle}
                </div>
              </Show>
            </div>
          </Portal>
        )}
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

      <Show when={activeCustomizeVault()}>
        {(target) => (
          <VaultCustomizePopover
            vault={target().vault}
            anchorX={target().anchorX}
            anchorY={target().anchorY}
            onSave={(appearance) =>
              void props.workspace.updateVaultAppearance(
                target().vault.path,
                appearance,
              )
            }
            onPickImage={() => props.workspace.pickVaultIconImage()}
            onClose={() => setCustomizeTarget(null)}
          />
        )}
      </Show>

      <Show when={folderEditor()}>
        {(editor) => (
          <FolderEditPopover
            mode={editor().mode}
            initialName={editor().initialName}
            initialColor={
              editor().mode === "edit"
                ? (editor() as Extract<FolderEditorState, { mode: "edit" }>)
                    .initialColor
                : undefined
            }
            anchorX={editor().anchorX}
            anchorY={editor().anchorY}
            onSubmit={(name, color) => {
              const current = editor();
              if (current.mode === "edit") {
                commitRailItems(
                  updateFolderMeta(railItems(), current.folderId, {
                    name,
                    color,
                  }),
                );
              } else {
                commitRailItems(
                  createFolderForVault(
                    railItems(),
                    current.vaultPath,
                    generateFolderId(),
                    name,
                    color ?? undefined,
                  ),
                );
              }
            }}
            onClose={() => setFolderEditor(null)}
          />
        )}
      </Show>
    </div>
  );
}
