import { createSignal, For, Show } from "solid-js";
import type { RecentWorkspace } from "@shared/ipc";
import { ContextMenu, type ContextMenuItem } from "../components/ContextMenu";
import { PlusIcon, SettingsIcon, SidebarLeftIcon } from "../components/Icons";
import type { WorkspaceState } from "../store/workspace";
import type { WorkbenchLayout } from "./layout";
import { withShortcutHint } from "./shortcuts";

interface VaultRailProps {
  workspace: WorkspaceState;
  layout: WorkbenchLayout;
  onOpenSettings: () => void;
  onRequestAddVault: () => void;
  onRequestSwitchVault: (dirPath: string) => void;
  onRequestRemoveVault: (dirPath: string) => void;
}

interface VaultContextMenuState {
  x: number;
  y: number;
  vault: RecentWorkspace;
}

function getVaultMonogram(name: string): string {
  const cleaned = name.trim();
  if (!cleaned) return "V";

  const firstChar = Array.from(cleaned)[0] ?? "V";
  // CJK or non-Latin characters look cleanest as a single glyph
  if (/[^\x00-\x7F]/.test(firstChar)) {
    return firstChar;
  }

  const words = cleaned.split(/[\s._-]+/).filter(Boolean);
  if (words.length >= 2) {
    return `${words[0][0]}${words[1][0]}`.toUpperCase();
  }
  return cleaned.slice(0, 2).toUpperCase();
}

export function VaultRail(props: VaultRailProps) {
  const [contextMenu, setContextMenu] =
    createSignal<VaultContextMenuState | null>(null);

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

  const menuItems = (): ContextMenuItem[] => {
    const menu = contextMenu();
    if (!menu) return [];
    const isCurrent = menu.vault.path === props.workspace.rootPath();
    const items: ContextMenuItem[] = [];
    if (!isCurrent) {
      items.push({
        id: "open-vault",
        label: "Switch to vault",
        onSelect: () => props.onRequestSwitchVault(menu.vault.path),
      });
    }
    items.push({
      id: "remove-vault",
      label: "Remove from list",
      separatorBefore: items.length > 0,
      onSelect: () => props.onRequestRemoveVault(menu.vault.path),
    });
    return items;
  };

  return (
    <nav class="dock-rail is-left vault-rail" aria-label="Vaults">
      <div class="dock-rail-header">
        <button
          type="button"
          class="icon-btn"
          title={withShortcutHint(
            isPrimaryOpen() ? "Hide sidebar" : "Show sidebar",
            props.workspace.settings().shortcuts.toggleSidebar,
          )}
          aria-label="Toggle sidebar"
          aria-pressed={isPrimaryOpen() ? "true" : "false"}
          onClick={() => props.layout.togglePrimaryDock()}
        >
          <SidebarLeftIcon size={15} />
        </button>
      </div>

      <div class="vault-rail-list" role="list">
        <For each={props.workspace.recentWorkspaces()}>
          {(vault) => {
            const isActive = () => vault.path === props.workspace.rootPath();
            return (
              <button
                type="button"
                role="listitem"
                class={{
                  "vault-rail-btn": true,
                  "is-active": isActive(),
                }}
                title={`${vault.name}\n${vault.displayPath}`}
                aria-label={vault.name}
                aria-current={isActive() ? "true" : undefined}
                onClick={() => handleVaultClick(vault)}
                onContextMenu={(e) => {
                  e.preventDefault();
                  setContextMenu({ x: e.clientX, y: e.clientY, vault });
                }}
              >
                <span class="vault-rail-monogram">
                  {getVaultMonogram(vault.name)}
                </span>
              </button>
            );
          }}
        </For>

        <button
          type="button"
          class="vault-rail-add"
          title={withShortcutHint(
            "Add vault…",
            props.workspace.settings().shortcuts.openFolder,
          )}
          aria-label="Add vault"
          onClick={() => props.onRequestAddVault()}
        >
          <PlusIcon size={14} />
        </button>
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
    </nav>
  );
}
