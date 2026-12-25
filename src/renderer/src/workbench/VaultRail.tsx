import { createMemo, createSignal, For, onSettled, Show } from "solid-js";
import { Portal } from "@solidjs/web";
import type {
  RecentWorkspace,
  RemoteVaultProfile,
  VaultColorId,
  VaultRailFolderItem,
  VaultRailItem,
} from "@shared/ipc";
import { extractRemoteHostLabel } from "@shared/remoteVault";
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
  resolveVaultRailDropTarget,
  toggleFolderCollapsed,
  ungroupFolder,
  updateFolderMeta,
  type VaultRailDragSource,
  type VaultRailDropTarget,
  type VaultRailItemRect,
  type VaultRailMemberRect,
} from "@shared/vaultRail";
import { ContextMenu, type ContextMenuItem } from "../components/ContextMenu";
import {
  FolderOpenIcon,
  PlusIcon,
  RemoteServerIcon,
  SettingsIcon,
  VaultPresetIconGlyph,
} from "../components/Icons";
import type { WorkspaceState } from "../store/workspace";
import { hasRemoteVaultSupport, transportCapabilities } from "../transport";
import type { WorkbenchLayout } from "./layout";
import { withShortcutHint } from "./shortcuts";
import {
  FolderEditPopover,
  resolveVaultImageUrl,
  VaultCustomizePopover,
  VaultTileVisual,
} from "./VaultCustomizePopover";

const DRAG_THRESHOLD_PX = 5;
const AUTO_SCROLL_EDGE_PX = 28;
const AUTO_SCROLL_MAX_STEP_PX = 6;
const HORIZONTAL_DRAG_TOLERANCE_PX = 160;

interface PendingPointerDrag {
  pointerId: number;
  source: VaultRailDragSource;
  startX: number;
  startY: number;
  lastX: number;
  lastY: number;
  active: boolean;
}

interface VaultRailSectionProps {
  workspace: WorkspaceState;
  layout: WorkbenchLayout;
  remoteVaults?: readonly RemoteVaultProfile[];
  activeRemoteVaultId?: string | null;
  onOpenSettings: () => void;
  onRequestAddVault: () => void;
  onRequestConnectRemote?: () => void;
  onRequestSwitchVault: (dirPath: string) => void;
  onRequestSwitchRemoteVault?: (vault: RemoteVaultProfile) => void;
  onRequestEditRemoteVault?: (vault: RemoteVaultProfile) => void;
  onRequestDisconnectRemote?: () => void;
  onRequestRemoveRemoteVault?: (vaultId: string) => void;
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
      kind: "remote";
      x: number;
      y: number;
      anchorX: number;
      anchorY: number;
      vaultId: string;
    }
  | {
      kind: "folder";
      x: number;
      y: number;
      anchorX: number;
      anchorY: number;
      folderId: string;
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
  const [dropTarget, setDropTarget] = createSignal<VaultRailDropTarget | null>(
    null,
  );
  const [dragGhostPos, setDragGhostPos] = createSignal<{
    x: number;
    y: number;
  } | null>(null);

  let listEl: HTMLDivElement | undefined;
  let pendingDrag: PendingPointerDrag | null = null;
  let autoScrollRafId: number | null = null;
  let clickSuppressTimer: number | null = null;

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

  const isLocalActive = (vaultPath: string) =>
    !props.activeRemoteVaultId && vaultPath === props.workspace.rootPath();

  const handleVaultClick = (vault: RecentWorkspace) => {
    if (isLocalActive(vault.path)) {
      if (!isPrimaryOpen()) {
        props.layout.togglePrimaryDock();
      }
      return;
    }
    props.onRequestSwitchVault(vault.path);
  };

  const handleRemoteVaultClick = (vault: RemoteVaultProfile) => {
    if (props.activeRemoteVaultId === vault.id) {
      if (!isPrimaryOpen()) {
        props.layout.togglePrimaryDock();
      }
      return;
    }
    props.onRequestSwitchRemoteVault?.(vault);
  };

  const openRemoteContextMenu = (e: MouseEvent, vaultId: string) => {
    e.preventDefault();
    e.stopPropagation();
    clearTooltip();
    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
    setContextMenu({
      kind: "remote",
      x: e.clientX,
      y: e.clientY,
      anchorX: rect.right + 10,
      anchorY: rect.top,
      vaultId,
    });
  };

  const commitRailItems = (next: VaultRailItem[]) => {
    void props.workspace.saveVaultRailItems(next);
  };

  const handleToggleFolder = (folderId: string) => {
    commitRailItems(toggleFolderCollapsed(railItems(), folderId));
  };

  const applyDrop = (
    source: VaultRailDragSource,
    target: VaultRailDropTarget,
  ) => {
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

  const measureRailItemRects = (): VaultRailItemRect[] => {
    if (!listEl) return [];
    const slotEls = listEl.querySelectorAll<HTMLElement>(
      ":scope > [data-rail-top-index]",
    );
    const rects: VaultRailItemRect[] = [];
    for (const slotEl of slotEls) {
      const index = Number(slotEl.dataset.railTopIndex);
      const kind = slotEl.dataset.railItemKind as
        "vault" | "folder" | undefined;
      const key = slotEl.dataset.railKey;
      if (!Number.isInteger(index) || !kind || !key) continue;
      const box = slotEl.getBoundingClientRect();
      if (kind === "vault") {
        rects.push({
          index,
          kind: "vault",
          key,
          top: box.top,
          bottom: box.bottom,
        });
      } else {
        const collapsed = slotEl.dataset.railFolderCollapsed === "true";
        if (collapsed) {
          rects.push({
            index,
            kind: "folder",
            key,
            top: box.top,
            bottom: box.bottom,
            collapsed: true,
          });
        } else {
          const headerEl = slotEl.querySelector<HTMLElement>(
            "[data-rail-folder-header]",
          );
          const headerBox = headerEl?.getBoundingClientRect();
          const memberEls = slotEl.querySelectorAll<HTMLElement>(
            "[data-rail-member-path]",
          );
          const memberRects: VaultRailMemberRect[] = [];
          for (const memberEl of memberEls) {
            const vaultPath = memberEl.dataset.railMemberPath;
            const vaultIndex = Number(memberEl.dataset.railMemberIndex);
            if (!vaultPath || !Number.isInteger(vaultIndex)) continue;
            const mBox = memberEl.getBoundingClientRect();
            memberRects.push({
              vaultPath,
              vaultIndex,
              top: mBox.top,
              bottom: mBox.bottom,
            });
          }
          rects.push({
            index,
            kind: "folder",
            key,
            top: box.top,
            bottom: box.bottom,
            collapsed: false,
            headerRect: headerBox
              ? { top: headerBox.top, bottom: headerBox.bottom }
              : undefined,
            memberRects,
          });
        }
      }
    }
    return rects;
  };

  const updateDropTargetAt = (
    clientX: number,
    clientY: number,
    source: VaultRailDragSource,
  ): VaultRailDropTarget | null => {
    const listBox = listEl?.getBoundingClientRect();
    if (
      listBox &&
      (clientX < listBox.left - 80 ||
        clientX > listBox.right + HORIZONTAL_DRAG_TOLERANCE_PX)
    ) {
      setDropTarget(null);
      return null;
    }
    const itemRects = measureRailItemRects();
    const next = resolveVaultRailDropTarget(clientY, source, itemRects);
    setDropTarget(next);
    return next;
  };

  const clearClickSuppression = () => {
    window.removeEventListener("click", swallowSyntheticClick, true);
    if (clickSuppressTimer !== null) {
      window.clearTimeout(clickSuppressTimer);
      clickSuppressTimer = null;
    }
  };

  const swallowSyntheticClick = (e: MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    clearClickSuppression();
  };

  const armClickSuppression = () => {
    clearClickSuppression();
    window.addEventListener("click", swallowSyntheticClick, true);
    clickSuppressTimer = window.setTimeout(clearClickSuppression, 0);
  };

  const stopAutoScroll = () => {
    if (autoScrollRafId !== null) {
      window.cancelAnimationFrame(autoScrollRafId);
      autoScrollRafId = null;
    }
  };

  const runAutoScrollTick = () => {
    autoScrollRafId = null;
    if (!pendingDrag || !pendingDrag.active) return;

    if (listEl && listEl.scrollHeight > listEl.clientHeight) {
      const box = listEl.getBoundingClientRect();
      const y = pendingDrag.lastY;
      const maxScrollTop = listEl.scrollHeight - listEl.clientHeight;
      let scrolled = false;

      if (y < box.top + AUTO_SCROLL_EDGE_PX && listEl.scrollTop > 0) {
        const dist = Math.max(0, y - box.top);
        const ratio = (AUTO_SCROLL_EDGE_PX - dist) / AUTO_SCROLL_EDGE_PX;
        const step = Math.max(1, Math.round(ratio * AUTO_SCROLL_MAX_STEP_PX));
        listEl.scrollTop = Math.max(0, listEl.scrollTop - step);
        scrolled = true;
      } else if (
        y > box.bottom - AUTO_SCROLL_EDGE_PX &&
        listEl.scrollTop < maxScrollTop
      ) {
        const dist = Math.max(0, box.bottom - y);
        const ratio = (AUTO_SCROLL_EDGE_PX - dist) / AUTO_SCROLL_EDGE_PX;
        const step = Math.max(1, Math.round(ratio * AUTO_SCROLL_MAX_STEP_PX));
        listEl.scrollTop = Math.min(maxScrollTop, listEl.scrollTop + step);
        scrolled = true;
      }

      if (scrolled) {
        updateDropTargetAt(
          pendingDrag.lastX,
          pendingDrag.lastY,
          pendingDrag.source,
        );
      }
    }

    autoScrollRafId = window.requestAnimationFrame(runAutoScrollTick);
  };

  const cleanupDrag = () => {
    window.removeEventListener("pointermove", handleWindowPointerMove);
    window.removeEventListener("pointerup", handleWindowPointerUp);
    window.removeEventListener("pointercancel", handleWindowPointerCancel);
    window.removeEventListener("keydown", handleWindowKeyDown, true);
    window.removeEventListener("blur", handleWindowBlur);
    stopAutoScroll();
    pendingDrag = null;
    document.body.classList.remove("is-vault-rail-dragging");
    setDragSource(null);
    setDropTarget(null);
    setDragGhostPos(null);
  };

  const handleWindowPointerMove = (e: PointerEvent) => {
    if (!pendingDrag || e.pointerId !== pendingDrag.pointerId) return;
    pendingDrag.lastX = e.clientX;
    pendingDrag.lastY = e.clientY;

    if (!pendingDrag.active) {
      const dist = Math.hypot(
        e.clientX - pendingDrag.startX,
        e.clientY - pendingDrag.startY,
      );
      if (dist < DRAG_THRESHOLD_PX) return;
      pendingDrag.active = true;
      clearTooltip();
      setContextMenu(null);
      setDragSource(pendingDrag.source);
      document.body.classList.add("is-vault-rail-dragging");
      stopAutoScroll();
      autoScrollRafId = window.requestAnimationFrame(runAutoScrollTick);
    }

    e.preventDefault();
    setDragGhostPos({ x: e.clientX, y: e.clientY });
    updateDropTargetAt(e.clientX, e.clientY, pendingDrag.source);
  };

  const handleWindowPointerUp = (e: PointerEvent) => {
    if (!pendingDrag || e.pointerId !== pendingDrag.pointerId) return;
    const { active, source } = pendingDrag;
    if (active) {
      const finalTarget = updateDropTargetAt(e.clientX, e.clientY, source);
      cleanupDrag();
      armClickSuppression();
      if (finalTarget) {
        applyDrop(source, finalTarget);
      }
      return;
    }
    cleanupDrag();
  };

  const handleWindowPointerCancel = (e: PointerEvent) => {
    if (!pendingDrag || e.pointerId !== pendingDrag.pointerId) return;
    const wasActive = pendingDrag.active;
    cleanupDrag();
    if (wasActive) {
      armClickSuppression();
    }
  };

  const handleWindowKeyDown = (e: KeyboardEvent) => {
    if (e.key === "Escape" && pendingDrag) {
      if (pendingDrag.active) {
        e.preventDefault();
        e.stopPropagation();
      }
      cleanupDrag();
    }
  };

  const handleWindowBlur = () => {
    if (pendingDrag) {
      cleanupDrag();
    }
  };

  const beginPointerDrag = (e: PointerEvent, source: VaultRailDragSource) => {
    if (e.button !== 0) return;
    if (pendingDrag) {
      cleanupDrag();
    }
    pendingDrag = {
      pointerId: e.pointerId,
      source,
      startX: e.clientX,
      startY: e.clientY,
      lastX: e.clientX,
      lastY: e.clientY,
      active: false,
    };
    window.addEventListener("pointermove", handleWindowPointerMove);
    window.addEventListener("pointerup", handleWindowPointerUp);
    window.addEventListener("pointercancel", handleWindowPointerCancel);
    window.addEventListener("keydown", handleWindowKeyDown, true);
    window.addEventListener("blur", handleWindowBlur);
  };

  onSettled(() => () => {
    cleanupDrag();
    clearClickSuppression();
  });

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

    if (menu.kind === "remote") {
      const rv = (props.remoteVaults ?? []).find((v) => v.id === menu.vaultId);
      if (!rv) return [];
      const isCurrent = props.activeRemoteVaultId === rv.id;
      const items: ContextMenuItem[] = [];
      if (isCurrent) {
        items.push({
          id: "disconnect-remote",
          label: "Disconnect",
          onSelect: () => props.onRequestDisconnectRemote?.(),
        });
      } else {
        items.push({
          id: "connect-remote",
          label: "Connect",
          onSelect: () => props.onRequestSwitchRemoteVault?.(rv),
        });
      }
      items.push({
        id: "edit-remote",
        label: "Edit connection…",
        onSelect: () => props.onRequestEditRemoteVault?.(rv),
      });
      items.push({
        id: "remove-remote",
        label: "Remove from list",
        separatorBefore: true,
        onSelect: () => props.onRequestRemoveRemoteVault?.(rv.id),
      });
      return items;
    }

    const vault = vaultByPath().get(menu.vaultPath);
    if (!vault) return [];
    const isCurrent = isLocalActive(vault.path);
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

  const dragGhost = createMemo(() => {
    const pos = dragGhostPos();
    const src = dragSource();
    if (!pos || !src) return null;
    if (src.kind === "vault") {
      const vault = vaultByPath().get(src.path);
      return vault ? ({ kind: "vault", pos, vault } as const) : null;
    }
    const folder = railItems().find(
      (i): i is VaultRailFolderItem => i.kind === "folder" && i.id === src.id,
    );
    if (!folder) return null;
    const members = folder.vaultPaths
      .map((p) => vaultByPath().get(p))
      .filter((v): v is RecentWorkspace => Boolean(v));
    return { kind: "folder", pos, folder, members } as const;
  });

  const renderFolderMiniGrid = (members: () => RecentWorkspace[]) => (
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
                when={member.icon?.kind === "preset" && member.icon.name}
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
  );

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
    const isActive = () => isLocalActive(vault.path);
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
        data-rail-top-index={
          options.topIndex !== undefined ? options.topIndex() : undefined
        }
        data-rail-item-kind={
          options.topIndex !== undefined ? "vault" : undefined
        }
        data-rail-key={options.topIndex !== undefined ? vault.path : undefined}
        data-rail-member-path={options.inFolder ? vault.path : undefined}
        data-rail-member-index={
          options.inFolder ? options.inFolder.vaultIndex() : undefined
        }
      >
        <button
          type="button"
          role="listitem"
          data-vault-color={vault.color ?? "neutral"}
          data-vault-path={vault.path}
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
          onPointerDown={(e) =>
            beginPointerDrag(e, { kind: "vault", path: vault.path })
          }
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
      !props.activeRemoteVaultId &&
      isVaultActiveInFolder(folder, props.workspace.rootPath());
    const isDragging = () => {
      const src = dragSource();
      return src?.kind === "folder" && src.id === folder.id;
    };
    const isDropIntoCollapsed = () => {
      const t = dropTarget();
      return t?.kind === "folder-into" && t.folderId === folder.id;
    };
    const isDropIntoExpanded = () => {
      const t = dropTarget();
      return (
        (t?.kind === "folder-into" && t.folderId === folder.id) ||
        (t?.kind === "folder-slot" && t.folderId === folder.id)
      );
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
        data-rail-top-index={index()}
        data-rail-item-kind="folder"
        data-rail-key={folder.id}
        data-rail-folder-collapsed={folder.collapsed ? "true" : "false"}
      >
        <Show
          when={folder.collapsed}
          fallback={
            <div
              class={{
                "vault-folder-capsule": true,
                "is-dragging": isDragging(),
                "is-drop-into": isDropIntoExpanded(),
              }}
              data-vault-color={folder.color ?? "neutral"}
              data-folder-id={folder.id}
              role="group"
              aria-label={folder.name}
            >
              <button
                type="button"
                class="vault-folder-header"
                data-vault-color={folder.color ?? "neutral"}
                data-rail-folder-header="true"
                aria-label={`${folder.name} folder`}
                aria-expanded="true"
                onClick={() => handleToggleFolder(folder.id)}
                onContextMenu={(e) => openFolderContextMenu(e, folder.id)}
                onPointerDown={(e) =>
                  beginPointerDrag(e, { kind: "folder", id: folder.id })
                }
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
            data-vault-color={folder.color ?? "neutral"}
            data-folder-id={folder.id}
            class={{
              "vault-folder-collapsed": true,
              "is-active": hasActiveVault(),
              "is-dragging": isDragging(),
              "is-drop-stack": isDropIntoCollapsed(),
            }}
            aria-label={`${folder.name} folder (${members().length} vaults)`}
            aria-expanded="false"
            onClick={() => handleToggleFolder(folder.id)}
            onContextMenu={(e) => openFolderContextMenu(e, folder.id)}
            onPointerDown={(e) =>
              beginPointerDrag(e, { kind: "folder", id: folder.id })
            }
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
          >
            {renderFolderMiniGrid(members)}
          </button>
        </Show>
      </div>
    );
  };

  return (
    <div class="vault-rail-section" aria-label="Vaults">
      <div
        ref={listEl}
        class={{
          "vault-rail-list": true,
          "is-dragging-active": Boolean(dragSource()),
        }}
        role="list"
        onScroll={clearTooltip}
        onDragStart={(e) => e.preventDefault()}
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

        <Show when={(props.remoteVaults?.length ?? 0) > 0}>
          <div class="vault-rail-divider" role="separator" />
          <For each={props.remoteVaults ?? []}>
            {(rv) => {
              const isActive = () => props.activeRemoteVaultId === rv.id;
              const displayName = () => getVaultDisplayName(rv);
              const hostLabel = () => extractRemoteHostLabel(rv.serverUrl);
              return (
                <div class="vault-rail-slot" data-remote-vault-id={rv.id}>
                  <button
                    type="button"
                    role="listitem"
                    data-vault-color={rv.color ?? "slate"}
                    data-remote-vault={rv.id}
                    class={{
                      "vault-rail-btn": true,
                      "is-remote": true,
                      "is-active": isActive(),
                    }}
                    aria-label={`${displayName()} (Remote)`}
                    aria-current={isActive() ? "true" : undefined}
                    onClick={() => handleRemoteVaultClick(rv)}
                    onContextMenu={(e) => openRemoteContextMenu(e, rv.id)}
                    onMouseEnter={(e) =>
                      showTooltipForElement(
                        e.currentTarget,
                        displayName(),
                        `Remote · ${hostLabel()}`,
                        true,
                      )
                    }
                    onMouseLeave={clearTooltip}
                    onFocus={(e) =>
                      showTooltipForElement(
                        e.currentTarget,
                        displayName(),
                        `Remote · ${hostLabel()}`,
                        true,
                      )
                    }
                    onBlur={clearTooltip}
                  >
                    <VaultTileVisual
                      name={rv.name}
                      alias={rv.alias}
                      shortLabel={rv.shortLabel}
                      icon={rv.icon}
                      iconSize={15}
                    />
                    <span class="vault-rail-remote-badge" aria-hidden="true">
                      <RemoteServerIcon size={8} />
                    </span>
                  </button>
                </div>
              );
            }}
          </For>
        </Show>

        <Show when={transportCapabilities().nativeDialogs}>
          <div class="vault-rail-slot vault-rail-add-slot">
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
        </Show>

        <Show when={hasRemoteVaultSupport() && props.onRequestConnectRemote}>
          <div class="vault-rail-slot vault-rail-add-slot">
            <button
              type="button"
              class="vault-rail-add vault-rail-add-remote"
              aria-label="Connect remote vault"
              onClick={() => props.onRequestConnectRemote?.()}
              onMouseEnter={(e) =>
                showTooltipForElement(
                  e.currentTarget,
                  "Connect remote vault…",
                  "Connect to celestite serve",
                )
              }
              onMouseLeave={clearTooltip}
              onFocus={(e) =>
                showTooltipForElement(
                  e.currentTarget,
                  "Connect remote vault…",
                  "Connect to celestite serve",
                )
              }
              onBlur={clearTooltip}
            >
              <RemoteServerIcon size={13} />
            </button>
          </div>
        </Show>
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

      <Show when={dragGhost()}>
        {(ghost) => (
          <Portal>
            <Show
              when={ghost().kind === "vault"}
              fallback={(() => {
                const folderGhost = () =>
                  ghost() as Extract<
                    NonNullable<ReturnType<typeof dragGhost>>,
                    { kind: "folder" }
                  >;
                return (
                  <div
                    class="vault-rail-drag-ghost is-folder"
                    data-vault-color={folderGhost().folder.color ?? "neutral"}
                    style={{
                      transform: `translate3d(${folderGhost().pos.x - 14}px, ${folderGhost().pos.y - 14}px, 0) scale(1.06)`,
                    }}
                  >
                    {renderFolderMiniGrid(() => folderGhost().members)}
                  </div>
                );
              })()}
            >
              {(() => {
                const vaultGhost = () =>
                  ghost() as Extract<
                    NonNullable<ReturnType<typeof dragGhost>>,
                    { kind: "vault" }
                  >;
                return (
                  <div
                    class="vault-rail-drag-ghost"
                    data-vault-color={vaultGhost().vault.color ?? "neutral"}
                    style={{
                      transform: `translate3d(${vaultGhost().pos.x - 14}px, ${vaultGhost().pos.y - 14}px, 0) scale(1.06)`,
                    }}
                  >
                    <VaultTileVisual
                      name={vaultGhost().vault.name}
                      alias={vaultGhost().vault.alias}
                      shortLabel={vaultGhost().vault.shortLabel}
                      icon={vaultGhost().vault.icon}
                      autoIconDataUrl={vaultGhost().vault.autoIconDataUrl}
                      customIconDataUrl={vaultGhost().vault.customIconDataUrl}
                      iconSize={15}
                    />
                  </div>
                );
              })()}
            </Show>
          </Portal>
        )}
      </Show>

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
