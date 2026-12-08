import { createMemo, createSignal, For, onSettled, Show } from "solid-js";
import {
  DEFAULT_SHORTCUTS,
  type AutoSaveMode,
  type ShortcutActionId,
  type ThemePreference,
} from "@shared/ipc";
import { CloseIcon, ResetIcon } from "../components/Icons";
import type { WorkspaceState } from "../store/workspace";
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
  onClose: () => void;
}

type SettingsSection = "appearance" | "editor" | "files" | "shortcuts";

const SECTIONS: { id: SettingsSection; label: string }[] = [
  { id: "appearance", label: "Appearance" },
  { id: "editor", label: "Editor" },
  { id: "files", label: "Files" },
  { id: "shortcuts", label: "Shortcuts" },
];

const THEME_OPTIONS: { value: ThemePreference; label: string }[] = [
  { value: "system", label: "System" },
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
];

const FONT_SIZE_OPTIONS = [13, 14, 15, 16, 18];
const WIDTH_OPTIONS = [640, 720, 820, 960];

const AUTO_SAVE_OPTIONS: { value: AutoSaveMode; label: string }[] = [
  { value: "off", label: "Off" },
  { value: "afterDelay", label: "After delay" },
  { value: "onBlur", label: "On blur" },
];

export function SettingsModal(props: SettingsModalProps) {
  const [section, setSection] = createSignal<SettingsSection>("appearance");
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
            </Show>

            <Show when={section() === "files"}>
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
