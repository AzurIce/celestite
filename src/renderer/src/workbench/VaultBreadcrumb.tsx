import { createEffect, createSignal, For, Show } from "solid-js";
import type { RemoteVaultProfile } from "@shared/ipc";
import { extractRemoteHostLabel } from "@shared/remoteVault";
import { getVaultDisplayName } from "@shared/vaultRail";
import {
  CheckIcon,
  ChevronDownIcon,
  CloseIcon,
  FolderIcon,
  RemoteServerIcon,
} from "../components/Icons";
import type { WorkspaceState } from "../store/workspace";
import { hasRemoteVaultSupport, transportCapabilities } from "../transport";
import type { DockSide } from "./types";

interface VaultBreadcrumbProps {
  workspace: WorkspaceState;
  side: DockSide;
  remoteVaults?: readonly RemoteVaultProfile[];
  activeRemoteVaultId?: string | null;
  onRequestAddVault: () => void;
  onRequestConnectRemote?: () => void;
  onRequestSwitchVault: (dirPath: string) => void;
  onRequestSwitchRemoteVault?: (vault: RemoteVaultProfile) => void;
}

export function VaultBreadcrumb(props: VaultBreadcrumbProps) {
  const [menuOpen, setMenuOpen] = createSignal(false);
  let containerEl: HTMLDivElement | undefined;

  createEffect(
    () => menuOpen(),
    (isOpen) => {
      if (!isOpen) return;
      const onMouseDown = (e: MouseEvent) => {
        if (containerEl && !containerEl.contains(e.target as Node)) {
          setMenuOpen(false);
        }
      };
      const onKeyDown = (e: KeyboardEvent) => {
        if (e.key === "Escape") {
          e.preventDefault();
          setMenuOpen(false);
        }
      };
      window.addEventListener("mousedown", onMouseDown);
      window.addEventListener("keydown", onKeyDown);
      return () => {
        window.removeEventListener("mousedown", onMouseDown);
        window.removeEventListener("keydown", onKeyDown);
      };
    },
  );

  const hasVault = () => props.workspace.rootPath() !== null;
  const isScoped = () => props.workspace.activeScopePath() !== "";

  const handleSelectScope = (scopePath: string) => {
    setMenuOpen(false);
    props.workspace.setActiveScope(scopePath);
  };

  const handleVaultSegmentClick = () => {
    if (!hasVault()) {
      props.onRequestAddVault();
      return;
    }
    if (isScoped()) {
      setMenuOpen(false);
      props.workspace.setActiveScope("");
      return;
    }
    setMenuOpen((v) => !v);
  };

  return (
    <div
      ref={(el) => {
        containerEl = el;
      }}
      class="vault-breadcrumb"
    >
      <Show
        when={hasVault()}
        fallback={
          <button
            type="button"
            class="vault-crumb-btn is-empty"
            title="Add a local folder as a vault"
            onClick={() => props.onRequestAddVault()}
          >
            <FolderIcon size={13} />
            <span class="vault-crumb-label">Add vault</span>
          </button>
        }
      >
        <div class="vault-breadcrumb-trail">
          <button
            type="button"
            class={{
              "vault-crumb-btn": true,
              "is-parent": isScoped(),
              "is-open": !isScoped() && menuOpen(),
            }}
            title={
              isScoped()
                ? `${props.workspace.workspaceName()} — Return to vault root`
                : props.workspace.workspaceDisplayPath()
            }
            aria-haspopup={!isScoped() ? "menu" : undefined}
            aria-expanded={!isScoped() && menuOpen() ? "true" : undefined}
            onClick={handleVaultSegmentClick}
          >
            <span class="workspace-mark" />
            <span class="vault-crumb-label">
              {props.workspace.workspaceName()}
            </span>
            <Show when={!isScoped()}>
              <span class="workspace-chevron">
                <ChevronDownIcon size={11} />
              </span>
            </Show>
          </button>

          <Show when={isScoped()}>
            <span class="vault-crumb-sep" aria-hidden="true">
              /
            </span>
            <button
              type="button"
              class={{
                "vault-crumb-btn": true,
                "is-scope": true,
                "is-open": menuOpen(),
              }}
              title={`${props.workspace.activeScope().name} (${props.workspace.activeScopePath()})`}
              aria-haspopup="menu"
              aria-expanded={menuOpen() ? "true" : "false"}
              onClick={() => setMenuOpen((v) => !v)}
            >
              <span class="vault-crumb-label">
                {props.workspace.activeScope().name}
              </span>
              <span class="workspace-chevron">
                <ChevronDownIcon size={11} />
              </span>
            </button>
          </Show>
        </div>
      </Show>

      <Show when={menuOpen() && hasVault()}>
        <div
          class={{
            "workspace-menu": true,
            [`is-${props.side}`]: true,
          }}
          role="menu"
          aria-label="Scopes and vaults"
        >
          <div class="workspace-menu-section">Scopes</div>
          <div class="workspace-menu-list">
            <For each={props.workspace.scopes()}>
              {(scope) => {
                const isCurrent = () =>
                  scope.path === props.workspace.activeScopePath();
                return (
                  <div
                    role="menuitem"
                    tabindex={0}
                    class={{
                      "workspace-menu-item": true,
                      "is-current": isCurrent(),
                    }}
                    onClick={() => handleSelectScope(scope.path)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        handleSelectScope(scope.path);
                      }
                    }}
                  >
                    <div class="workspace-menu-info">
                      <span class="workspace-menu-name">{scope.name}</span>
                      <span class="workspace-menu-path">
                        {scope.isRoot ? "Vault root" : scope.path}
                      </span>
                    </div>

                    <Show
                      when={isCurrent()}
                      fallback={
                        <Show when={!scope.isRoot}>
                          <button
                            type="button"
                            class="workspace-menu-remove"
                            title="Remove scope"
                            aria-label={`Remove scope ${scope.name}`}
                            onClick={(e) => {
                              e.stopPropagation();
                              void props.workspace.removeScope(scope.id);
                            }}
                          >
                            <CloseIcon size={11} />
                          </button>
                        </Show>
                      }
                    >
                      <span class="workspace-menu-check">
                        <CheckIcon size={13} />
                      </span>
                    </Show>
                  </div>
                );
              }}
            </For>
          </div>

          <Show
            when={
              props.workspace.recentWorkspaces().length > 1 ||
              (props.remoteVaults?.length ?? 0) > 0
            }
          >
            <div class="workspace-menu-sep" role="separator" />
            <div class="workspace-menu-section">Vaults</div>
            <div class="workspace-menu-list">
              <For each={props.workspace.recentWorkspaces()}>
                {(vault) => {
                  const isCurrent = () =>
                    !props.activeRemoteVaultId &&
                    vault.path === props.workspace.rootPath();
                  return (
                    <div
                      role="menuitem"
                      tabindex={0}
                      class={{
                        "workspace-menu-item": true,
                        "is-current": isCurrent(),
                      }}
                      onClick={() => {
                        setMenuOpen(false);
                        if (!isCurrent()) {
                          props.onRequestSwitchVault(vault.path);
                        }
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          setMenuOpen(false);
                          if (!isCurrent()) {
                            props.onRequestSwitchVault(vault.path);
                          }
                        }
                      }}
                    >
                      <div class="workspace-menu-info">
                        <span class="workspace-menu-name">
                          {getVaultDisplayName(vault)}
                        </span>
                        <span class="workspace-menu-path">
                          {vault.displayPath}
                        </span>
                      </div>
                      <Show when={isCurrent()}>
                        <span class="workspace-menu-check">
                          <CheckIcon size={13} />
                        </span>
                      </Show>
                    </div>
                  );
                }}
              </For>
              <For each={props.remoteVaults ?? []}>
                {(rv) => {
                  const isCurrent = () => props.activeRemoteVaultId === rv.id;
                  return (
                    <div
                      role="menuitem"
                      tabindex={0}
                      class={{
                        "workspace-menu-item": true,
                        "is-current": isCurrent(),
                      }}
                      onClick={() => {
                        setMenuOpen(false);
                        if (!isCurrent()) {
                          props.onRequestSwitchRemoteVault?.(rv);
                        }
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          setMenuOpen(false);
                          if (!isCurrent()) {
                            props.onRequestSwitchRemoteVault?.(rv);
                          }
                        }
                      }}
                    >
                      <div class="workspace-menu-info">
                        <span class="workspace-menu-name">
                          {getVaultDisplayName(rv)}
                        </span>
                        <span class="workspace-menu-path">
                          Remote · {extractRemoteHostLabel(rv.serverUrl)}
                        </span>
                      </div>
                      <Show when={isCurrent()}>
                        <span class="workspace-menu-check">
                          <CheckIcon size={13} />
                        </span>
                      </Show>
                    </div>
                  );
                }}
              </For>
            </div>
          </Show>

          <Show
            when={
              transportCapabilities().nativeDialogs ||
              (hasRemoteVaultSupport() && props.onRequestConnectRemote)
            }
          >
            <div class="workspace-menu-sep" role="separator" />
            <Show when={transportCapabilities().nativeDialogs}>
              <button
                type="button"
                role="menuitem"
                class="workspace-menu-action"
                onClick={() => {
                  setMenuOpen(false);
                  props.onRequestAddVault();
                }}
              >
                <FolderIcon size={14} />
                <span>Add vault…</span>
              </button>
            </Show>
            <Show
              when={hasRemoteVaultSupport() && props.onRequestConnectRemote}
            >
              <button
                type="button"
                role="menuitem"
                class="workspace-menu-action"
                onClick={() => {
                  setMenuOpen(false);
                  props.onRequestConnectRemote?.();
                }}
              >
                <RemoteServerIcon size={14} />
                <span>Connect remote vault…</span>
              </button>
            </Show>
          </Show>
        </div>
      </Show>
    </div>
  );
}
