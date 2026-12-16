import { createSignal, For, onSettled, Show } from "solid-js";
import { withShortcutHint } from "../workbench/shortcuts";
import { DEFAULT_TERMINAL_HEIGHT, type TerminalController } from "./controller";

interface TerminalPanelProps {
  terminal: TerminalController;
  toggleShortcut: string;
  onFocusTerminal?: () => void;
}

function TerminalIcon() {
  return (
    <svg
      width="13"
      height="13"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.45"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <path d="M3 4.5 6.75 8 3 11.5" />
      <path d="M8.5 11.5h4.5" />
    </svg>
  );
}

function PlusIcon() {
  return (
    <svg
      width="13"
      height="13"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.5"
      stroke-linecap="round"
    >
      <path d="M8 3.5v9M3.5 8h9" />
    </svg>
  );
}

function CloseIcon() {
  return (
    <svg
      width="12"
      height="12"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.5"
      stroke-linecap="round"
    >
      <path d="M4.25 4.25 11.75 11.75M11.75 4.25 4.25 11.75" />
    </svg>
  );
}

function MaximizeIcon(props: { maximized: boolean }) {
  return (
    <svg
      width="13"
      height="13"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.4"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <Show when={props.maximized} fallback={<path d="M4 10 8 6l4 4" />}>
        <path d="M4 6l4 4 4-4" />
      </Show>
    </svg>
  );
}

function ClearIcon() {
  return (
    <svg
      width="13"
      height="13"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.4"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <path d="M3 4.5h10M6 4.5V3.25a.75.75 0 0 1 .75-.75h2.5a.75.75 0 0 1 .75.75V4.5M5 4.5l.6 8.1a1 1 0 0 0 1 .9h2.8a1 1 0 0 0 1-.9L11 4.5" />
    </svg>
  );
}

function RestartIcon() {
  return (
    <svg
      width="13"
      height="13"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.4"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <path d="M12.5 8a4.5 4.5 0 1 1-1.2-3.05" />
      <path d="M12.5 3.25v2.25h-2.25" />
    </svg>
  );
}

function TerminalViewport(props: {
  sessionId: string;
  active: boolean;
  terminal: TerminalController;
}) {
  let hostEl: HTMLDivElement | undefined;

  onSettled(() => {
    if (!hostEl) return;
    const el = hostEl;
    const id = props.sessionId;
    props.terminal.attachSession(id, el);
    return () => {
      props.terminal.detachSession(id, el);
    };
  });

  return (
    <div
      class={{
        "terminal-viewport": true,
        "is-active": props.active,
      }}
      onMouseDown={() => props.terminal.focusActiveSession()}
    >
      <div class="terminal-xterm-host" ref={hostEl} />
    </div>
  );
}

export function TerminalPanel(props: TerminalPanelProps) {
  const [resizing, setResizing] = createSignal(false);

  const activeSession = () => {
    const id = props.terminal.activeSessionId();
    return id ? (props.terminal.getSession(id) ?? null) : null;
  };

  const handleResizePointerDown = (e: PointerEvent) => {
    if (e.button !== 0 || props.terminal.maximized()) return;
    e.preventDefault();

    const startY = e.clientY;
    const startHeight = props.terminal.height();
    setResizing(true);

    const onMove = (moveEvent: PointerEvent) => {
      const delta = startY - moveEvent.clientY;
      props.terminal.setPanelHeight(startHeight + delta);
    };

    const onUp = () => {
      setResizing(false);
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
    };

    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
  };

  const panelStyle = () => {
    if (!props.terminal.open()) return undefined;
    if (props.terminal.maximized()) {
      return { flex: "1 1 auto", height: "auto" };
    }
    return { height: `${props.terminal.height()}px` };
  };

  return (
    <section
      class={{
        "terminal-panel": true,
        "is-open": props.terminal.open(),
        "is-maximized": props.terminal.maximized(),
        "is-resizing": resizing(),
      }}
      style={panelStyle()}
      aria-label="Integrated Terminal"
      onFocusIn={() => props.onFocusTerminal?.()}
      onMouseDown={() => props.onFocusTerminal?.()}
    >
      <Show when={!props.terminal.maximized()}>
        <div
          class="terminal-resize-sash"
          title="Drag to resize terminal (double-click to reset)"
          onPointerDown={handleResizePointerDown}
          onDblClick={() =>
            props.terminal.setPanelHeight(DEFAULT_TERMINAL_HEIGHT)
          }
        />
      </Show>

      <header class="terminal-header">
        <div
          class="terminal-tabs"
          role="tablist"
          aria-label="Terminal sessions"
        >
          <span class="terminal-header-label">
            <TerminalIcon />
            <span>Terminal</span>
          </span>

          <div class="terminal-tab-list">
            <For each={props.terminal.sessionIds()}>
              {(sessionId) => {
                const session = () => props.terminal.getSession(sessionId);
                const isActive = () =>
                  props.terminal.activeSessionId() === sessionId;
                const isExited = () => session()?.status === "exited";
                return (
                  <Show when={session()}>
                    {(s) => (
                      <div
                        role="tab"
                        tabindex={0}
                        aria-selected={isActive() ? "true" : "false"}
                        class={{
                          "terminal-tab": true,
                          "is-active": isActive(),
                          "is-exited": isExited(),
                        }}
                        title={`${s().shell} — ${s().cwd}`}
                        onClick={() => props.terminal.selectSession(sessionId)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" || e.key === " ") {
                            e.preventDefault();
                            props.terminal.selectSession(sessionId);
                          }
                        }}
                      >
                        <span
                          class={{
                            "terminal-tab-dot": true,
                            "is-running": s().status === "running",
                            "is-exited": isExited(),
                          }}
                        />
                        <span class="terminal-tab-title">{s().title}</span>
                        <button
                          type="button"
                          class="terminal-tab-close"
                          title="Kill terminal"
                          aria-label={`Kill ${s().title}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            void props.terminal.closeSession(sessionId);
                          }}
                        >
                          <CloseIcon />
                        </button>
                      </div>
                    )}
                  </Show>
                );
              }}
            </For>
          </div>
        </div>

        <div class="terminal-actions">
          <Show
            when={activeSession()?.status === "exited" ? activeSession() : null}
          >
            {(session) => (
              <button
                type="button"
                class="terminal-action-btn"
                title="Restart terminal"
                onClick={() => void props.terminal.restartSession(session().id)}
              >
                <RestartIcon />
                <span class="terminal-action-label">
                  Restart ({session().exitCode ?? "ended"})
                </span>
              </button>
            )}
          </Show>

          <button
            type="button"
            class="terminal-icon-btn"
            title="New terminal (Ctrl+Shift+`)"
            disabled={props.terminal.creating()}
            onClick={() => void props.terminal.createSession()}
          >
            <PlusIcon />
          </button>

          <button
            type="button"
            class="terminal-icon-btn"
            title="Clear terminal output"
            disabled={!activeSession()}
            onClick={() => props.terminal.clearActiveSession()}
          >
            <ClearIcon />
          </button>

          <button
            type="button"
            class="terminal-icon-btn"
            title={
              props.terminal.maximized()
                ? "Restore terminal height"
                : "Maximize terminal panel"
            }
            onClick={() => props.terminal.toggleMaximized()}
          >
            <MaximizeIcon maximized={props.terminal.maximized()} />
          </button>

          <button
            type="button"
            class="terminal-icon-btn"
            title={withShortcutHint("Hide terminal", props.toggleShortcut)}
            onClick={() => props.terminal.closePanel()}
          >
            <CloseIcon />
          </button>
        </div>
      </header>

      <Show when={props.terminal.hostError()}>
        {(err) => (
          <div class="terminal-error-banner" role="alert">
            <span class="terminal-error-text">{err()}</span>
            <button
              type="button"
              class="terminal-retry-btn"
              onClick={() => void props.terminal.createSession()}
            >
              Retry
            </button>
          </div>
        )}
      </Show>

      <div class="terminal-body">
        <Show
          when={props.terminal.sessionIds().length > 0}
          fallback={
            <div class="terminal-empty">
              <Show
                when={!props.terminal.creating()}
                fallback={<span>Starting shell…</span>}
              >
                <button
                  type="button"
                  class="terminal-start-btn"
                  onClick={() => void props.terminal.createSession()}
                >
                  New Terminal
                </button>
              </Show>
            </div>
          }
        >
          <For each={props.terminal.sessionIds()}>
            {(sessionId) => (
              <TerminalViewport
                sessionId={sessionId}
                active={props.terminal.activeSessionId() === sessionId}
                terminal={props.terminal}
              />
            )}
          </For>
        </Show>
      </div>
    </section>
  );
}
