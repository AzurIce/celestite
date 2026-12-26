export interface TerminalKeyEventLike {
  type: string;
  key: string;
  code: string;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  metaKey: boolean;
  repeat?: boolean;
  preventDefault: () => void;
}

export interface TerminalKeyHandlerDeps {
  isMac: boolean;
  isToggleShortcut: (ev: TerminalKeyEventLike) => boolean;
  hasSelection: () => boolean;
  getSelection: () => string;
  clearSelection: () => void;
  clearTerminal: () => void;
  copyText: (text: string) => void;
  onCreateSession: () => void;
}

/**
 * Custom xterm `attachCustomKeyEventHandler` factory.
 *
 * Returning `false` tells xterm to ignore the keydown without cancelling the
 * browser's default action (unless `ev.preventDefault()` is explicitly called).
 *
 * Paste shortcuts (`Cmd+V` on macOS, `Ctrl+Shift+V` on Linux/Windows) intentionally
 * return `false` WITHOUT calling `navigator.clipboard.readText()` or
 * `ev.preventDefault()`, so the browser / Electron Edit menu dispatches a single
 * native DOM `paste` event to xterm's built-in `handlePasteEvent` (preserving
 * bracketed paste, multiline normalization, CJK/Unicode, and right-click/menu paste
 * through one unified path with zero double-paste).
 */
export function createTerminalKeyEventHandler(
  deps: TerminalKeyHandlerDeps,
): (ev: TerminalKeyEventLike) => boolean {
  return (ev) => {
    if (ev.type !== "keydown") return true;

    // Let toggle-terminal shortcut escape xterm to the app handler
    if (deps.isToggleShortcut(ev)) {
      return false;
    }

    // Ctrl+Shift+` creates a new terminal session
    if (
      ev.ctrlKey &&
      ev.shiftKey &&
      !ev.altKey &&
      !ev.metaKey &&
      ev.code === "Backquote"
    ) {
      ev.preventDefault();
      deps.onCreateSession();
      return false;
    }

    const lower = ev.key.toLowerCase();

    if (deps.isMac) {
      if (ev.metaKey && !ev.ctrlKey && !ev.altKey && !ev.shiftKey) {
        if (lower === "c") {
          if (deps.hasSelection()) {
            ev.preventDefault();
            deps.copyText(deps.getSelection());
          }
          return false;
        }
        if (lower === "v") {
          // Delegate to native paste event (handled once by xterm's paste listener)
          if (ev.repeat) {
            ev.preventDefault();
          }
          return false;
        }
        if (lower === "k") {
          ev.preventDefault();
          deps.clearTerminal();
          return false;
        }
      }
    } else {
      // Ctrl+C copies when text is selected; otherwise passes through to PTY (SIGINT)
      if (ev.ctrlKey && !ev.shiftKey && !ev.altKey && !ev.metaKey) {
        if (lower === "c" && deps.hasSelection()) {
          ev.preventDefault();
          deps.copyText(deps.getSelection());
          deps.clearSelection();
          return false;
        }
      }

      if (ev.ctrlKey && ev.shiftKey && !ev.altKey && !ev.metaKey) {
        if (lower === "c") {
          ev.preventDefault();
          if (deps.hasSelection()) {
            deps.copyText(deps.getSelection());
          }
          return false;
        }
        if (lower === "v") {
          // Delegate to native paste event (handled once by xterm's paste listener)
          if (ev.repeat) {
            ev.preventDefault();
          }
          return false;
        }
      }
    }

    return true;
  };
}
