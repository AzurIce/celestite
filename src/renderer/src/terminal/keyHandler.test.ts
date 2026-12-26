import { describe, expect, test } from "bun:test";
import {
  createTerminalKeyEventHandler,
  type TerminalKeyEventLike,
} from "./keyHandler";

function makeKeyEvent(
  overrides: Partial<TerminalKeyEventLike> & { key: string; code?: string },
): TerminalKeyEventLike & { defaultPrevented: boolean } {
  const ev = {
    type: "keydown",
    code: overrides.code ?? `Key${overrides.key.toUpperCase()}`,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    metaKey: false,
    repeat: false,
    defaultPrevented: false,
    ...overrides,
    preventDefault() {
      ev.defaultPrevented = true;
    },
  };
  return ev;
}

describe("createTerminalKeyEventHandler (single-path paste & copy/SIGINT)", () => {
  test("Linux/Windows Ctrl+Shift+V delegates once to native paste without manual paste or preventDefault", () => {
    const writesToPty: string[] = [];
    const copied: string[] = [];
    let created = 0;

    const handler = createTerminalKeyEventHandler({
      isMac: false,
      isToggleShortcut: () => false,
      hasSelection: () => false,
      getSelection: () => "",
      clearSelection: () => {},
      clearTerminal: () => {},
      copyText: (t) => copied.push(t),
      onCreateSession: () => {
        created += 1;
      },
    });

    const ev = makeKeyEvent({
      key: "V",
      code: "KeyV",
      ctrlKey: true,
      shiftKey: true,
    });

    // Returns false so xterm skips keydown, and leaves default unprevented so
    // browser/Electron dispatches the single native `paste` event to xterm.
    expect(handler(ev)).toBe(false);
    expect(ev.defaultPrevented).toBe(false);

    // Simulate xterm's native `paste` handler receiving bracketed / multiline CJK text once
    const clipboardText = "你好世界\nsecond line";
    if (!ev.defaultPrevented) {
      writesToPty.push(
        `\x1b[200~${clipboardText.replace(/\r?\n/g, "\r")}\x1b[201~`,
      );
    }

    expect(writesToPty).toEqual(["\x1b[200~你好世界\rsecond line\x1b[201~"]);
    expect(writesToPty).toHaveLength(1);
    expect(copied).toEqual([]);
    expect(created).toBe(0);

    // Key repeat on Ctrl+Shift+V is suppressed so holding keys does not spam pastes
    const repeatEv = makeKeyEvent({
      key: "V",
      code: "KeyV",
      ctrlKey: true,
      shiftKey: true,
      repeat: true,
    });
    expect(handler(repeatEv)).toBe(false);
    expect(repeatEv.defaultPrevented).toBe(true);
  });

  test("macOS Cmd+V delegates once to native paste without manual paste or preventDefault", () => {
    const writesToPty: string[] = [];
    const handler = createTerminalKeyEventHandler({
      isMac: true,
      isToggleShortcut: () => false,
      hasSelection: () => false,
      getSelection: () => "",
      clearSelection: () => {},
      clearTerminal: () => {},
      copyText: () => {},
      onCreateSession: () => {},
    });

    const ev = makeKeyEvent({
      key: "v",
      code: "KeyV",
      metaKey: true,
    });

    expect(handler(ev)).toBe(false);
    expect(ev.defaultPrevented).toBe(false);

    if (!ev.defaultPrevented) {
      writesToPty.push("pasted-once");
    }
    expect(writesToPty).toEqual(["pasted-once"]);
  });

  test("Linux/Windows Ctrl+C copies when selected and passes through SIGINT when unselected", () => {
    let selected = true;
    const copied: string[] = [];
    let clearedSelection = 0;

    const handler = createTerminalKeyEventHandler({
      isMac: false,
      isToggleShortcut: () => false,
      hasSelection: () => selected,
      getSelection: () => "selected text",
      clearSelection: () => {
        selected = false;
        clearedSelection += 1;
      },
      clearTerminal: () => {},
      copyText: (t) => copied.push(t),
      onCreateSession: () => {},
    });

    // With selection: copies, clears selection, prevents default, blocks SIGINT
    const copyEv = makeKeyEvent({ key: "c", code: "KeyC", ctrlKey: true });
    expect(handler(copyEv)).toBe(false);
    expect(copyEv.defaultPrevented).toBe(true);
    expect(copied).toEqual(["selected text"]);
    expect(clearedSelection).toBe(1);

    // Without selection: returns true so xterm sends \x03 (SIGINT) to PTY
    const sigintEv = makeKeyEvent({ key: "c", code: "KeyC", ctrlKey: true });
    expect(handler(sigintEv)).toBe(true);
    expect(sigintEv.defaultPrevented).toBe(false);
    expect(copied).toEqual(["selected text"]);

    // Plain Ctrl+V (without Shift) passes through to PTY (e.g., vim/bash literal-next)
    const ctrlV = makeKeyEvent({ key: "v", code: "KeyV", ctrlKey: true });
    expect(handler(ctrlV)).toBe(true);
  });

  test("Ctrl+Shift+C copies selection, Cmd+K clears terminal, Ctrl+Shift+` creates session, toggle escapes", () => {
    const copied: string[] = [];
    let cleared = 0;
    let created = 0;

    const linuxHandler = createTerminalKeyEventHandler({
      isMac: false,
      isToggleShortcut: (ev) =>
        ev.ctrlKey && !ev.shiftKey && ev.code === "Backquote",
      hasSelection: () => true,
      getSelection: () => "line 1",
      clearSelection: () => {},
      clearTerminal: () => {
        cleared += 1;
      },
      copyText: (t) => copied.push(t),
      onCreateSession: () => {
        created += 1;
      },
    });

    const toggleEv = makeKeyEvent({
      key: "`",
      code: "Backquote",
      ctrlKey: true,
    });
    expect(linuxHandler(toggleEv)).toBe(false);
    expect(toggleEv.defaultPrevented).toBe(false);

    const shiftCopy = makeKeyEvent({
      key: "C",
      code: "KeyC",
      ctrlKey: true,
      shiftKey: true,
    });
    expect(linuxHandler(shiftCopy)).toBe(false);
    expect(shiftCopy.defaultPrevented).toBe(true);
    expect(copied).toEqual(["line 1"]);

    const newTerm = makeKeyEvent({
      key: "~",
      code: "Backquote",
      ctrlKey: true,
      shiftKey: true,
    });
    expect(linuxHandler(newTerm)).toBe(false);
    expect(newTerm.defaultPrevented).toBe(true);
    expect(created).toBe(1);

    const macHandler = createTerminalKeyEventHandler({
      isMac: true,
      isToggleShortcut: () => false,
      hasSelection: () => false,
      getSelection: () => "",
      clearSelection: () => {},
      clearTerminal: () => {
        cleared += 1;
      },
      copyText: () => {},
      onCreateSession: () => {},
    });

    const cmdK = makeKeyEvent({ key: "k", code: "KeyK", metaKey: true });
    expect(macHandler(cmdK)).toBe(false);
    expect(cmdK.defaultPrevented).toBe(true);
    expect(cleared).toBe(1);
  });
});
