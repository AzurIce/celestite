import {
  createEffect,
  createMemo,
  createSignal,
  For,
  onSettled,
  Show,
} from "solid-js";
import {
  DEFAULT_SHORTCUTS,
  type AutoSaveMode,
  type MinimapMode,
  type ShortcutActionId,
  type ThemePreference,
} from "@shared/ipc";
import {
  DEFAULT_LSP_SERVERS,
  resolveLspServerConfigs,
  type LspServerConfig,
  type LspServerOverride,
} from "@shared/lsp";
import {
  CheckIcon,
  CloseIcon,
  FolderIcon,
  ResetIcon,
} from "../components/Icons";
import { getLspClient } from "../lsp/client";
import { normalizeScopePath, type WorkspaceState } from "../store/workspace";
import {
  eventToShortcut,
  findShortcutConflicts,
  formatShortcutTokens,
  IS_MAC,
  isShortcutCustomized,
  isValidGlobalShortcut,
  SHORTCUT_DEFINITIONS,
} from "./shortcuts";

interface SettingsModalProps {
  workspace: WorkspaceState;
  initialSection?: SettingsSection;
  onOpenLspLogs?: (serverId: string | null) => void;
  onClose: () => void;
}

export type SettingsSection =
  "appearance" | "editor" | "files" | "lsp" | "shortcuts";

const SECTIONS: { id: SettingsSection; label: string }[] = [
  { id: "appearance", label: "Appearance" },
  { id: "editor", label: "Editor" },
  { id: "files", label: "Files" },
  { id: "lsp", label: "Language Servers" },
  { id: "shortcuts", label: "Shortcuts" },
];

function parseCommandLine(
  raw: string,
): { command: string; args: string[] } | null {
  const tokens: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current) {
        tokens.push(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }
  if (current) tokens.push(current);
  if (tokens.length === 0) return null;
  return { command: tokens[0], args: tokens.slice(1) };
}

function formatCommandLine(command: string, args: readonly string[]): string {
  const quoteIfNeeded = (tok: string) =>
    /\s/.test(tok) ? `"${tok.replace(/"/g, '\\"')}"` : tok;
  return [command, ...args].map(quoteIfNeeded).join(" ");
}

const THEME_OPTIONS: { value: ThemePreference; label: string }[] = [
  { value: "system", label: "System" },
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
];

const FONT_SIZE_OPTIONS = [13, 14, 15, 16, 18];
const WIDTH_OPTIONS = [640, 720, 820, 960];

const SEMANTIC_OPTIONS = [
  { value: "off", label: "Syntax" },
  { value: "combined", label: "Combined" },
  { value: "full", label: "Semantic" },
] as const;

const AUTO_SAVE_OPTIONS: { value: AutoSaveMode; label: string }[] = [
  { value: "off", label: "Off" },
  { value: "afterDelay", label: "After delay" },
  { value: "onBlur", label: "On blur" },
];

const MINIMAP_OPTIONS: { value: MinimapMode; label: string }[] = [
  { value: "auto", label: "Auto" },
  { value: "always", label: "Always" },
  { value: "never", label: "Never" },
];

export function SettingsModal(props: SettingsModalProps) {
  const lspClient = getLspClient();
  const [section, setSection] = createSignal<SettingsSection>(
    props.initialSection ?? "appearance",
  );
  const [newServerName, setNewServerName] = createSignal("");
  const [newServerExts, setNewServerExts] = createSignal("");
  const [newServerCmd, setNewServerCmd] = createSignal("");
  const [newServerError, setNewServerError] = createSignal<string | null>(null);
  const [recordingAction, setRecordingAction] =
    createSignal<ShortcutActionId | null>(null);
  const [recordingHint, setRecordingHint] = createSignal<string | null>(null);
  onSettled(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (recordingAction() !== null) {
          e.preventDefault();
          setRecordingAction(null);
          setRecordingHint(null);
          return;
        }
        e.preventDefault();
        props.onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  });

  const s = () => props.workspace.settings();
  const resolvedLspServers = createMemo(() =>
    resolveLspServerConfigs(s().lspServers),
  );

  const updateLspOverride = (
    serverId: string,
    patch: Partial<LspServerOverride>,
  ) => {
    const current = { ...(s().lspServers ?? {}) };
    const existing = current[serverId] ?? {};
    current[serverId] = { ...existing, ...patch };
    void props.workspace.updateSettings({ lspServers: current });
  };

  const resetOrRemoveLspServer = (server: LspServerConfig) => {
    const current = { ...(s().lspServers ?? {}) };
    delete current[server.id];
    void props.workspace.updateSettings({ lspServers: current });
  };

  const commitLspCommand = (server: LspServerConfig, raw: string) => {
    const parsed = parseCommandLine(raw.trim());
    if (!parsed) return;
    if (
      parsed.command === server.command &&
      parsed.args.length === server.args.length &&
      parsed.args.every((a, i) => a === server.args[i])
    ) {
      return;
    }
    updateLspOverride(server.id, {
      command: parsed.command,
      args: parsed.args,
    });
  };

  const addCustomLspServer = () => {
    const name = newServerName().trim();
    const exts = newServerExts()
      .split(/[,\s]+/)
      .map((e) => e.trim().replace(/^\./, "").toLowerCase())
      .filter(Boolean);
    const parsed = parseCommandLine(newServerCmd().trim());

    if (!name) {
      setNewServerError("Enter a server name");
      return;
    }
    if (exts.length === 0) {
      setNewServerError("Enter at least one file extension (e.g. go, toml)");
      return;
    }
    if (!parsed) {
      setNewServerError("Enter a command (e.g. gopls)");
      return;
    }

    const baseId = name
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, "-")
      .replace(/^-+|-+$/g, "");
    const id = baseId || `lsp-${Date.now().toString(36)}`;
    const existingIds = new Set(resolvedLspServers().map((item) => item.id));
    if (existingIds.has(id)) {
      setNewServerError(`A server with id "${id}" already exists`);
      return;
    }

    setNewServerError(null);
    updateLspOverride(id, {
      name,
      command: parsed.command,
      args: parsed.args,
      extensions: exts,
      languageId: exts[0],
      enabled: true,
    });
    setNewServerName("");
    setNewServerExts("");
    setNewServerCmd("");
  };
  const conflicts = createMemo(() => findShortcutConflicts(s().shortcuts));
  const hasCustomizedShortcuts = createMemo(() =>
    SHORTCUT_DEFINITIONS.some((def) =>
      isShortcutCustomized(def.id, s().shortcuts[def.id] ?? ""),
    ),
  );

  const updateShortcut = (actionId: ShortcutActionId, binding: string) => {
    void props.workspace.updateSettings({
      shortcuts: {
        ...s().shortcuts,
        [actionId]: binding,
      },
    });
  };

  const resetAllShortcuts = () => {
    setRecordingAction(null);
    setRecordingHint(null);
    void props.workspace.updateSettings({
      shortcuts: { ...DEFAULT_SHORTCUTS },
    });
  };

  const handleShortcutKeyDown = (
    actionId: ShortcutActionId,
    e: KeyboardEvent,
  ) => {
    if (recordingAction() !== actionId) return;
    e.preventDefault();
    e.stopPropagation();

    if (e.key === "Escape") {
      setRecordingAction(null);
      setRecordingHint(null);
      return;
    }

    if (
      (e.key === "Backspace" || e.key === "Delete") &&
      !e.ctrlKey &&
      !e.metaKey &&
      !e.altKey &&
      !e.shiftKey
    ) {
      updateShortcut(actionId, "");
      setRecordingAction(null);
      setRecordingHint(null);
      return;
    }

    const recorded = eventToShortcut(e);
    if (!recorded) return;

    if (!isValidGlobalShortcut(recorded)) {
      setRecordingHint(
        IS_MAC
          ? "Include ⌘ / Ctrl / ⌥ or use F1–F12"
          : "Include Ctrl / Alt or use F1–F12",
      );
      return;
    }

    updateShortcut(actionId, recorded);
    setRecordingAction(null);
    setRecordingHint(null);
    if (e.currentTarget instanceof HTMLElement) {
      e.currentTarget.blur();
    }
  };

  return (
    <div
      class="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Settings"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) props.onClose();
      }}
    >
      <div class="settings-window">
        <aside class="settings-sidebar">
          <div class="settings-sidebar-title">Settings</div>
          <nav class="settings-nav" aria-label="Settings categories">
            <For each={SECTIONS}>
              {(item) => (
                <button
                  type="button"
                  class={{
                    "settings-nav-item": true,
                    "is-active": section() === item.id,
                  }}
                  onClick={() => setSection(item.id)}
                >
                  {item.label}
                </button>
              )}
            </For>
          </nav>

          <div class="settings-sidebar-footer">
            <Show
              when={props.workspace.rootPath()}
              fallback={<span>No folder open</span>}
            >
              <span title=".celestite/settings.json">
                .celestite/settings.json
              </span>
            </Show>
          </div>
        </aside>

        <section class="settings-content">
          <div class="settings-content-header">
            <h2 class="settings-heading">
              {SECTIONS.find((item) => item.id === section())?.label}
            </h2>
            <button
              type="button"
              class="icon-btn"
              aria-label="Close settings"
              onClick={() => props.onClose()}
            >
              <CloseIcon size={13} />
            </button>
          </div>

          <div class="settings-list">
            <Show when={section() === "appearance"}>
              <div class="setting-row">
                <div class="setting-info">
                  <div class="setting-label">Theme</div>
                  <div class="setting-desc">
                    Color scheme for this workspace
                  </div>
                </div>
                <div class="segmented-control">
                  <For each={THEME_OPTIONS}>
                    {(opt) => (
                      <button
                        type="button"
                        class={{
                          "segmented-btn": true,
                          "is-active": s().theme === opt.value,
                        }}
                        onClick={() =>
                          void props.workspace.updateSettings({
                            theme: opt.value,
                          })
                        }
                      >
                        {opt.label}
                      </button>
                    )}
                  </For>
                </div>
              </div>

              <div class="setting-row">
                <div class="setting-info">
                  <div class="setting-label">Editor font size</div>
                  <div class="setting-desc">Base text size in pixels</div>
                </div>
                <div class="segmented-control">
                  <For each={FONT_SIZE_OPTIONS}>
                    {(size) => (
                      <button
                        type="button"
                        class={{
                          "segmented-btn": true,
                          "is-active": s().editorFontSize === size,
                        }}
                        onClick={() =>
                          void props.workspace.updateSettings({
                            editorFontSize: size,
                          })
                        }
                      >
                        {size}
                      </button>
                    )}
                  </For>
                </div>
              </div>

              <div class="setting-row">
                <div class="setting-info">
                  <div class="setting-label">Reading width</div>
                  <div class="setting-desc">
                    Maximum line width in Markdown view
                  </div>
                </div>
                <div class="segmented-control">
                  <For each={WIDTH_OPTIONS}>
                    {(width) => (
                      <button
                        type="button"
                        class={{
                          "segmented-btn": true,
                          "is-active": s().markdownMaxWidth === width,
                        }}
                        onClick={() =>
                          void props.workspace.updateSettings({
                            markdownMaxWidth: width,
                          })
                        }
                      >
                        {width}
                      </button>
                    )}
                  </For>
                </div>
              </div>
            </Show>

            <Show when={section() === "editor"}>
              <div class="setting-row">
                <div class="setting-info">
                  <div class="setting-label">Code highlighting</div>
                  <div class="setting-desc">
                    {s().semanticHighlighting === "off"
                      ? "Use local Tree-sitter syntax highlighting only"
                      : s().semanticHighlighting === "full"
                        ? "Use language server colors when available, with local syntax as a fallback"
                        : "Add language server colors to local syntax highlighting"}
                  </div>
                </div>
                <div
                  class="segmented-control"
                  role="group"
                  aria-label="Code highlighting"
                >
                  <For each={SEMANTIC_OPTIONS}>
                    {(opt) => (
                      <button
                        type="button"
                        aria-pressed={
                          s().semanticHighlighting === opt.value
                            ? "true"
                            : "false"
                        }
                        class={{
                          "segmented-btn": true,
                          "is-active": s().semanticHighlighting === opt.value,
                        }}
                        onClick={() =>
                          void props.workspace.updateSettings({
                            semanticHighlighting: opt.value,
                          })
                        }
                      >
                        {opt.label}
                      </button>
                    )}
                  </For>
                </div>
              </div>

              <div class="setting-row">
                <div class="setting-info">
                  <div class="setting-label">Auto save</div>
                  <div class="setting-desc">
                    Automatically write modified files to disk
                  </div>
                </div>
                <div class="segmented-control">
                  <For each={AUTO_SAVE_OPTIONS}>
                    {(opt) => (
                      <button
                        type="button"
                        class={{
                          "segmented-btn": true,
                          "is-active": s().autoSave === opt.value,
                        }}
                        onClick={() =>
                          void props.workspace.updateSettings({
                            autoSave: opt.value,
                          })
                        }
                      >
                        {opt.label}
                      </button>
                    )}
                  </For>
                </div>
              </div>

              <div class="setting-row">
                <div class="setting-info">
                  <div class="setting-label">Tab size</div>
                  <div class="setting-desc">Number of spaces per indent</div>
                </div>
                <div class="segmented-control">
                  <For each={[2, 4]}>
                    {(spaces) => (
                      <button
                        type="button"
                        class={{
                          "segmented-btn": true,
                          "is-active": s().tabSize === spaces,
                        }}
                        onClick={() =>
                          void props.workspace.updateSettings({
                            tabSize: spaces,
                          })
                        }
                      >
                        {spaces} spaces
                      </button>
                    )}
                  </For>
                </div>
              </div>

              <div class="setting-row">
                <div class="setting-info">
                  <div class="setting-label">Word wrap</div>
                  <div class="setting-desc">
                    Wrap long lines in Plain text view
                  </div>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={s().wordWrap ? "true" : "false"}
                  class={{ "toggle-switch": true, "is-on": s().wordWrap }}
                  onClick={() =>
                    void props.workspace.updateSettings({
                      wordWrap: !s().wordWrap,
                    })
                  }
                >
                  <span class="toggle-thumb" />
                </button>
              </div>

              <div class="setting-row">
                <div class="setting-info">
                  <div class="setting-label">Minimap</div>
                  <div class="setting-desc">
                    {s().minimap === "never"
                      ? "Hide code overview in Plain text view"
                      : s().minimap === "always"
                        ? "Always show code overview in Plain text view"
                        : "Show code overview in wide, scrollable Plain text panes"}
                  </div>
                </div>
                <div
                  class="segmented-control"
                  role="group"
                  aria-label="Minimap"
                >
                  <For each={MINIMAP_OPTIONS}>
                    {(opt) => (
                      <button
                        type="button"
                        aria-pressed={
                          s().minimap === opt.value ? "true" : "false"
                        }
                        class={{
                          "segmented-btn": true,
                          "is-active": s().minimap === opt.value,
                        }}
                        onClick={() =>
                          void props.workspace.updateSettings({
                            minimap: opt.value,
                          })
                        }
                      >
                        {opt.label}
                      </button>
                    )}
                  </For>
                </div>
              </div>

              <FolderSetting
                workspace={props.workspace}
                field="notistComponentsDir"
                label="Notist web components dir"
                description="Vault-relative folder for custom Notist Web Component scripts (falls back to module directory when empty)"
                placeholder="e.g. components"
              />
            </Show>

            <Show when={section() === "files"}>
              <FolderSetting
                workspace={props.workspace}
                field="pastedImagesDir"
                label="Pasted images"
                description="Folder in this vault for images pasted into Markdown and Notist. Missing folders are created on paste. Clear to save beside each note."
                placeholder="Beside the note"
              />
              <div class="setting-row">
                <div class="setting-info">
                  <div class="setting-label">Show hidden files</div>
                  <div class="setting-desc">
                    Display files and folders starting with a dot
                  </div>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={s().showHiddenFiles ? "true" : "false"}
                  class={{
                    "toggle-switch": true,
                    "is-on": s().showHiddenFiles,
                  }}
                  onClick={() =>
                    void props.workspace.updateSettings({
                      showHiddenFiles: !s().showHiddenFiles,
                    })
                  }
                >
                  <span class="toggle-thumb" />
                </button>
              </div>

              <div class="setting-row">
                <div class="setting-info">
                  <div class="setting-label">Git status colors</div>
                  <div class="setting-desc">
                    Highlight modified, untracked, and ignored items
                  </div>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={s().showGitStatus ? "true" : "false"}
                  class={{ "toggle-switch": true, "is-on": s().showGitStatus }}
                  onClick={() =>
                    void props.workspace.updateSettings({
                      showGitStatus: !s().showGitStatus,
                    })
                  }
                >
                  <span class="toggle-thumb" />
                </button>
              </div>
            </Show>

            <Show when={section() === "lsp"}>
              <div class="setting-row">
                <div class="setting-info">
                  <div class="setting-label">Load direnv environment</div>
                  <div class="setting-desc">
                    Run <code class="setting-code">direnv export json</code> in
                    this vault when starting language servers (recommended on
                    NixOS)
                  </div>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={s().lspUseDirenv ? "true" : "false"}
                  class={{ "toggle-switch": true, "is-on": s().lspUseDirenv }}
                  onClick={() =>
                    void props.workspace.updateSettings({
                      lspUseDirenv: !s().lspUseDirenv,
                    })
                  }
                >
                  <span class="toggle-thumb" />
                </button>
              </div>

              <div class="lsp-server-list">
                <For each={resolvedLspServers()}>
                  {(server) => {
                    const status = () => lspClient.statuses()[server.id];
                    const state = () => status()?.state ?? "idle";
                    const stateLabel = () => {
                      if (!server.enabled) return "Disabled";
                      switch (state()) {
                        case "ready":
                          return "Ready";
                        case "starting":
                          return "Starting…";
                        case "unavailable":
                          return "Not found";
                        case "error":
                          return "Error";
                        default:
                          return "Idle";
                      }
                    };
                    const isBuiltIn = () =>
                      DEFAULT_LSP_SERVERS.some((p) => p.id === server.id);
                    const hasOverride = () =>
                      Boolean(s().lspServers?.[server.id]);

                    return (
                      <div class="lsp-server-card">
                        <div class="lsp-server-head">
                          <div class="lsp-server-title-group">
                            <span
                              class={{
                                "lsp-status-dot": true,
                                "is-ready":
                                  server.enabled && state() === "ready",
                                "is-starting":
                                  server.enabled && state() === "starting",
                                "is-unavailable":
                                  server.enabled && state() === "unavailable",
                                "is-error":
                                  server.enabled && state() === "error",
                              }}
                            />
                            <span class="lsp-server-name">{server.name}</span>
                            <span class="lsp-server-state">{stateLabel()}</span>
                            <div class="lsp-ext-list">
                              <For each={server.extensions}>
                                {(ext) => (
                                  <span class="lsp-ext-pill">.{ext}</span>
                                )}
                              </For>
                            </div>
                          </div>

                          <div class="lsp-server-actions">
                            <Show when={props.onOpenLspLogs}>
                              {(openLogs) => (
                                <button
                                  type="button"
                                  class="lsp-mini-btn"
                                  title={`View logs for ${server.name}`}
                                  onClick={() => openLogs()(server.id)}
                                >
                                  Logs
                                </button>
                              )}
                            </Show>
                            <Show when={server.enabled}>
                              <button
                                type="button"
                                class="lsp-mini-btn"
                                title={`Restart ${server.name}`}
                                onClick={() =>
                                  void lspClient.restartServer(server.id)
                                }
                              >
                                Restart
                              </button>
                            </Show>
                            <Show when={hasOverride()}>
                              <button
                                type="button"
                                class="icon-btn shortcut-reset-btn"
                                title={
                                  isBuiltIn()
                                    ? "Reset to default"
                                    : "Remove custom server"
                                }
                                aria-label={
                                  isBuiltIn()
                                    ? `Reset ${server.name}`
                                    : `Remove ${server.name}`
                                }
                                onClick={() => resetOrRemoveLspServer(server)}
                              >
                                <Show
                                  when={isBuiltIn()}
                                  fallback={<CloseIcon size={11} />}
                                >
                                  <ResetIcon size={12} />
                                </Show>
                              </button>
                            </Show>
                            <button
                              type="button"
                              role="switch"
                              aria-label={`Enable ${server.name}`}
                              aria-checked={server.enabled ? "true" : "false"}
                              class={{
                                "toggle-switch": true,
                                "is-on": server.enabled,
                              }}
                              onClick={() =>
                                updateLspOverride(server.id, {
                                  enabled: !server.enabled,
                                })
                              }
                            >
                              <span class="toggle-thumb" />
                            </button>
                          </div>
                        </div>

                        <div class="lsp-cmd-row">
                          <span class="lsp-cmd-label">Command</span>
                          <input
                            type="text"
                            class="setting-input lsp-cmd-input"
                            value={formatCommandLine(
                              server.command,
                              server.args,
                            )}
                            placeholder="binary --stdio"
                            onKeyDown={(e) => {
                              if (e.key === "Enter") {
                                commitLspCommand(server, e.currentTarget.value);
                                e.currentTarget.blur();
                              }
                            }}
                            onBlur={(e) =>
                              commitLspCommand(server, e.currentTarget.value)
                            }
                          />
                        </div>

                        <Show when={server.enabled && status()?.message}>
                          {(msg) => (
                            <div
                              class={{
                                "lsp-server-msg": true,
                                "is-error": state() === "error",
                              }}
                            >
                              {msg()}
                            </div>
                          )}
                        </Show>
                      </div>
                    );
                  }}
                </For>
              </div>

              <div class="lsp-add-card">
                <div class="lsp-add-title">Add custom stdio server</div>
                <div class="lsp-add-grid">
                  <input
                    type="text"
                    class="setting-input"
                    placeholder="Name (e.g. gopls)"
                    value={newServerName()}
                    onInput={(e) => {
                      setNewServerName(e.currentTarget.value);
                      if (newServerError()) setNewServerError(null);
                    }}
                  />
                  <input
                    type="text"
                    class="setting-input"
                    placeholder="Extensions (e.g. go, mod)"
                    value={newServerExts()}
                    onInput={(e) => {
                      setNewServerExts(e.currentTarget.value);
                      if (newServerError()) setNewServerError(null);
                    }}
                  />
                  <input
                    type="text"
                    class="setting-input lsp-cmd-input"
                    placeholder="Command (e.g. gopls serve)"
                    value={newServerCmd()}
                    onInput={(e) => {
                      setNewServerCmd(e.currentTarget.value);
                      if (newServerError()) setNewServerError(null);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        addCustomLspServer();
                      }
                    }}
                  />
                  <button
                    type="button"
                    class="lsp-mini-btn lsp-add-btn"
                    onClick={addCustomLspServer}
                  >
                    Add
                  </button>
                </div>
                <Show when={newServerError()}>
                  {(err) => <div class="setting-error">{err()}</div>}
                </Show>
              </div>
            </Show>

            <Show when={section() === "shortcuts"}>
              <div class="shortcut-toolbar">
                <span class="shortcut-toolbar-hint">
                  Click a shortcut to rebind · Backspace to clear · Esc to
                  cancel
                </span>
                <Show when={hasCustomizedShortcuts()}>
                  <button
                    type="button"
                    class="shortcut-reset-all"
                    onClick={resetAllShortcuts}
                  >
                    Reset all
                  </button>
                </Show>
              </div>

              <For each={SHORTCUT_DEFINITIONS}>
                {(def) => {
                  const binding = () => s().shortcuts[def.id] ?? "";
                  const tokens = () => formatShortcutTokens(binding());
                  const isRecording = () => recordingAction() === def.id;
                  const isCustom = () =>
                    isShortcutCustomized(def.id, binding());
                  const conflictLabels = () =>
                    (conflicts()[def.id] ?? []).map(
                      (otherId) =>
                        SHORTCUT_DEFINITIONS.find((d) => d.id === otherId)
                          ?.label ?? otherId,
                    );

                  return (
                    <div class="setting-row">
                      <div class="setting-info">
                        <div class="setting-label">{def.label}</div>
                        <div class="setting-desc">{def.description}</div>
                        <Show when={conflictLabels().length > 0}>
                          <div class="shortcut-conflict">
                            Conflicts with {conflictLabels().join(", ")}
                          </div>
                        </Show>
                        <Show when={isRecording() && recordingHint()}>
                          {(hint) => <div class="shortcut-hint">{hint()}</div>}
                        </Show>
                      </div>

                      <div class="shortcut-controls">
                        <Show when={isCustom()}>
                          <button
                            type="button"
                            class="icon-btn shortcut-reset-btn"
                            title="Reset to default"
                            aria-label={`Reset ${def.label} shortcut`}
                            onClick={() => {
                              setRecordingAction(null);
                              setRecordingHint(null);
                              updateShortcut(def.id, def.defaultBinding);
                            }}
                          >
                            <ResetIcon size={12} />
                          </button>
                        </Show>

                        <button
                          type="button"
                          class={{
                            "shortcut-btn": true,
                            "is-recording": isRecording(),
                            "is-empty": !isRecording() && tokens().length === 0,
                          }}
                          data-shortcut-recorder={
                            isRecording() ? "true" : undefined
                          }
                          aria-label={`Change shortcut for ${def.label}`}
                          onClick={(e) => {
                            if (isRecording()) {
                              setRecordingAction(null);
                              setRecordingHint(null);
                              e.currentTarget.blur();
                            } else {
                              setRecordingAction(def.id);
                              setRecordingHint(null);
                              e.currentTarget.focus();
                            }
                          }}
                          onKeyDown={(e) => handleShortcutKeyDown(def.id, e)}
                          onBlur={() => {
                            if (isRecording()) {
                              setRecordingAction(null);
                              setRecordingHint(null);
                            }
                          }}
                        >
                          <Show
                            when={!isRecording()}
                            fallback={
                              <span class="shortcut-recording-label">
                                Press keys…
                              </span>
                            }
                          >
                            <Show
                              when={tokens().length > 0}
                              fallback={
                                <span class="shortcut-unassigned">
                                  Unassigned
                                </span>
                              }
                            >
                              <span class="shortcut-keycaps">
                                <For each={tokens()}>
                                  {(token) => <kbd class="keycap">{token}</kbd>}
                                </For>
                              </span>
                            </Show>
                          </Show>
                        </button>
                      </div>
                    </div>
                  );
                }}
              </For>
            </Show>
          </div>
        </section>
      </div>
    </div>
  );
}

function FolderSetting(props: {
  workspace: WorkspaceState;
  field: "pastedImagesDir" | "notistComponentsDir";
  label: string;
  description: string;
  placeholder: string;
}) {
  const [dirDraft, setDirDraft] = createSignal(
    props.workspace.settings()[props.field],
  );
  const [dirError, setDirError] = createSignal<string | null>(null);
  const [menuOpen, setMenuOpen] = createSignal(false);
  const [highlightedFolderIdx, setHighlightedFolderIdx] = createSignal(-1);
  const [menuPos, setMenuPos] = createSignal<{
    top: number;
    left: number;
    width: number;
  } | null>(null);

  let wrapEl: HTMLDivElement | undefined;

  createEffect(
    () => props.workspace.settings()[props.field],
    (dir) => {
      setDirDraft(dir);
      setDirError(null);
    },
  );

  const openMenu = () => {
    if (wrapEl) {
      const rect = wrapEl.getBoundingClientRect();
      const maxHeight = 200;
      const spaceBelow = window.innerHeight - rect.bottom - 12;
      const top =
        spaceBelow >= 120 || spaceBelow >= rect.top
          ? rect.bottom + 4
          : Math.max(12, rect.top - maxHeight - 4);
      setMenuPos({ top, left: rect.left, width: rect.width });
    }
    setHighlightedFolderIdx(-1);
    setMenuOpen(true);
  };

  const commitDir = (raw: string) => {
    setMenuOpen(false);
    setHighlightedFolderIdx(-1);
    const trimmed = raw.trim();
    if (!trimmed) {
      setDirError(null);
      setDirDraft("");
      if (props.workspace.settings()[props.field] !== "") {
        void props.workspace.updateSettings({ [props.field]: "" });
      }
      return;
    }
    const normalized = normalizeScopePath(trimmed);
    if (!normalized || /^(?:[\\/]|[a-z]:)/i.test(trimmed)) {
      setDirError("Use a relative folder path inside this vault");
      return;
    }
    setDirError(null);
    setDirDraft(normalized);
    if (normalized !== props.workspace.settings()[props.field]) {
      void props.workspace.updateSettings({ [props.field]: normalized });
    }
  };

  const folderSuggestions = createMemo(() => {
    const q = dirDraft().trim().toLowerCase();
    const showDotDirs = q.startsWith(".");
    return [...props.workspace.folders()]
      .filter((folder) => {
        if (!folder) return false;
        const hasDotSeg = folder.split("/").some((seg) => seg.startsWith("."));
        if (hasDotSeg && !showDotDirs) return false;
        if (q && !folder.toLowerCase().includes(q)) return false;
        return true;
      })
      .sort((a, b) => a.localeCompare(b));
  });

  return (
    <div class="setting-row">
      <div class="setting-info">
        <div class="setting-label">{props.label}</div>
        <div class="setting-desc">{props.description}</div>
        <Show when={dirError()}>
          {(msg) => <div class="setting-error">{msg()}</div>}
        </Show>
      </div>
      <div
        ref={(el) => {
          wrapEl = el;
        }}
        class="setting-input-wrap"
      >
        <input
          type="text"
          class={{
            "setting-input": true,
            "is-invalid": dirError() !== null,
          }}
          role="combobox"
          aria-expanded={menuOpen() ? "true" : "false"}
          aria-autocomplete="list"
          aria-label={props.label}
          placeholder={props.placeholder}
          value={dirDraft()}
          onFocus={() => openMenu()}
          onClick={() => {
            if (!menuOpen()) openMenu();
          }}
          onInput={(e) => {
            setDirDraft(e.currentTarget.value);
            if (dirError()) setDirError(null);
            if (!menuOpen()) openMenu();
            setHighlightedFolderIdx(-1);
          }}
          onKeyDown={(e) => {
            const items = folderSuggestions();
            if (e.key === "ArrowDown") {
              e.preventDefault();
              if (!menuOpen()) {
                openMenu();
              }
              if (items.length > 0) {
                setHighlightedFolderIdx((prev) =>
                  prev + 1 >= items.length ? 0 : prev + 1,
                );
              }
              return;
            }
            if (e.key === "ArrowUp") {
              e.preventDefault();
              if (menuOpen() && items.length > 0) {
                setHighlightedFolderIdx((prev) =>
                  prev <= 0 ? items.length - 1 : prev - 1,
                );
              }
              return;
            }
            if (e.key === "Enter") {
              e.preventDefault();
              const idx = highlightedFolderIdx();
              if (menuOpen() && idx >= 0 && items[idx]) {
                e.currentTarget.value = items[idx];
              }
              e.currentTarget.blur();
            } else if (e.key === "Escape") {
              e.preventDefault();
              e.stopPropagation();
              if (menuOpen()) {
                setMenuOpen(false);
                setHighlightedFolderIdx(-1);
              } else {
                e.currentTarget.value = props.workspace.settings()[props.field];
                e.currentTarget.blur();
              }
            }
          }}
          onBlur={(e) => commitDir(e.currentTarget.value)}
        />
        <Show when={dirDraft().trim().length > 0}>
          <button
            type="button"
            class="setting-input-clear"
            title="Clear directory"
            aria-label={`Clear ${props.label}`}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => commitDir("")}
          >
            <CloseIcon size={11} />
          </button>
        </Show>
        <Show when={menuOpen() && folderSuggestions().length > 0 && menuPos()}>
          {(pos) => (
            <div
              class="setting-dropdown"
              role="listbox"
              style={{
                top: `${pos().top}px`,
                left: `${pos().left}px`,
                width: `${pos().width}px`,
              }}
            >
              <For each={folderSuggestions()}>
                {(folder, index) => {
                  const isSelected = () =>
                    folder === props.workspace.settings()[props.field];
                  const isHighlighted = () =>
                    index() === highlightedFolderIdx();
                  return (
                    <button
                      type="button"
                      role="option"
                      aria-selected={isSelected() ? "true" : "false"}
                      class={{
                        "setting-dropdown-item": true,
                        "is-selected": isSelected(),
                        "is-highlighted": isHighlighted(),
                      }}
                      title={folder}
                      onMouseDown={(e) => {
                        e.preventDefault();
                        commitDir(folder);
                      }}
                      onMouseEnter={() => setHighlightedFolderIdx(index())}
                    >
                      <FolderIcon size={12} />
                      <span class="setting-dropdown-path">{folder}</span>
                      <Show when={isSelected()}>
                        <span class="setting-dropdown-check">
                          <CheckIcon size={11} />
                        </span>
                      </Show>
                    </button>
                  );
                }}
              </For>
            </div>
          )}
        </Show>
      </div>
    </div>
  );
}
