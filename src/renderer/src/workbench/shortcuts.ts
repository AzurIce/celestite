import {
  DEFAULT_SHORTCUTS,
  type ShortcutActionId,
  type ShortcutMap,
} from "@shared/ipc";

export const IS_MAC =
  typeof navigator !== "undefined" &&
  /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent);

export const IS_WINDOWS =
  typeof navigator !== "undefined" &&
  /Win/i.test(navigator.platform || navigator.userAgent);

export interface ShortcutDefinition {
  id: ShortcutActionId;
  label: string;
  description: string;
  defaultBinding: string;
}

export const SHORTCUT_DEFINITIONS: readonly ShortcutDefinition[] = [
  {
    id: "save",
    label: "Save file",
    description: "Write the active document to disk",
    defaultBinding: DEFAULT_SHORTCUTS.save,
  },
  {
    id: "saveAll",
    label: "Save all files",
    description: "Write all modified documents to disk",
    defaultBinding: DEFAULT_SHORTCUTS.saveAll,
  },
  {
    id: "closeTab",
    label: "Close tab",
    description: "Close the currently active editor tab",
    defaultBinding: DEFAULT_SHORTCUTS.closeTab,
  },
  {
    id: "toggleSidebar",
    label: "Toggle sidebar",
    description: "Show or hide the primary dock panel",
    defaultBinding: DEFAULT_SHORTCUTS.toggleSidebar,
  },
  {
    id: "toggleTerminal",
    label: "Toggle terminal",
    description: "Show or hide the bottom terminal panel",
    defaultBinding: DEFAULT_SHORTCUTS.toggleTerminal,
  },
  {
    id: "toggleMinimap",
    label: "Toggle minimap",
    description: "Show or hide the code minimap in Plain text view",
    defaultBinding: DEFAULT_SHORTCUTS.toggleMinimap,
  },
  {
    id: "switchEditorView",
    label: "Switch editor view",
    description: "Cycle between available views for the active file",
    defaultBinding: DEFAULT_SHORTCUTS.switchEditorView,
  },
  {
    id: "quickOpen",
    label: "Quick open file",
    description: "Fuzzy search and open files across the vault",
    defaultBinding: DEFAULT_SHORTCUTS.quickOpen,
  },
  {
    id: "searchInVault",
    label: "Search in vault",
    description: "Full-text search across files in the vault",
    defaultBinding: DEFAULT_SHORTCUTS.searchInVault,
  },
  {
    id: "goToSymbol",
    label: "Go to symbol in workspace",
    description: "Search headings, functions, and symbols across the vault",
    defaultBinding: DEFAULT_SHORTCUTS.goToSymbol,
  },
  {
    id: "askBot",
    label: "Ask Orca Bot",
    description:
      "Open or focus the Orca Bot sidebar with the current selection",
    defaultBinding: DEFAULT_SHORTCUTS.askBot,
  },
  {
    id: "openFolder",
    label: "Open folder",
    description: "Open a local workspace folder",
    defaultBinding: DEFAULT_SHORTCUTS.openFolder,
  },
  {
    id: "openSettings",
    label: "Settings",
    description: "Open or close workspace settings",
    defaultBinding: DEFAULT_SHORTCUTS.openSettings,
  },
];

const IGNORED_KEYS = new Set([
  "Control",
  "Shift",
  "Alt",
  "Meta",
  "AltGraph",
  "CapsLock",
  "NumLock",
  "ScrollLock",
  "OS",
  "Dead",
]);

const CODE_PUNCTUATION_MAP: Record<string, string> = {
  Comma: ",",
  Period: ".",
  Slash: "/",
  Semicolon: ";",
  Quote: "'",
  BracketLeft: "[",
  BracketRight: "]",
  Backslash: "\\",
  Minus: "-",
  Equal: "=",
  Backquote: "`",
  Space: "Space",
};

const PRINTABLE_SYMBOLS = new Set([
  ",",
  ".",
  "/",
  ";",
  "'",
  "[",
  "]",
  "\\",
  "-",
  "=",
  "`",
]);

const FUNCTION_KEY_RE = /^F([1-9]|1[0-2])$/i;

const KEY_ALIASES: Record<string, string> = {
  " ": "Space",
  space: "Space",
  spacebar: "Space",
  esc: "Escape",
  escape: "Escape",
  del: "Delete",
  delete: "Delete",
  backspace: "Backspace",
  enter: "Enter",
  return: "Enter",
  tab: "Tab",
  arrowup: "ArrowUp",
  up: "ArrowUp",
  arrowdown: "ArrowDown",
  down: "ArrowDown",
  arrowleft: "ArrowLeft",
  left: "ArrowLeft",
  arrowright: "ArrowRight",
  right: "ArrowRight",
  home: "Home",
  end: "End",
  pageup: "PageUp",
  pagedown: "PageDown",
  insert: "Insert",
};

interface ResolvedShortcut {
  ctrl: boolean;
  alt: boolean;
  shift: boolean;
  meta: boolean;
  key: string;
}

function normalizeKeyToken(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  if (trimmed.length === 1) {
    if (/^[a-z]$/i.test(trimmed)) return trimmed.toUpperCase();
    if (/^[0-9]$/.test(trimmed) || PRINTABLE_SYMBOLS.has(trimmed)) {
      return trimmed;
    }
  }

  if (FUNCTION_KEY_RE.test(trimmed)) {
    return trimmed.toUpperCase();
  }

  const alias = KEY_ALIASES[trimmed.toLowerCase()];
  if (alias) return alias;

  return null;
}

function extractEventKey(e: KeyboardEvent): string | null {
  if (IGNORED_KEYS.has(e.key)) return null;

  // Prefer ASCII key when valid (respects non-QWERTY layouts)
  if (e.key && e.key !== "Process" && e.key !== "Unidentified") {
    const normalized = normalizeKeyToken(e.key);
    if (normalized) return normalized;
  }

  // Fallback to physical `e.code` (handles IME "Process", Shift+Digit/Punctuation,
  // and macOS Option-modified characters)
  if (/^Key[A-Z]$/.test(e.code)) {
    return e.code.slice(3);
  }
  if (/^Digit[0-9]$/.test(e.code)) {
    return e.code.slice(5);
  }
  if (FUNCTION_KEY_RE.test(e.code)) {
    return e.code.toUpperCase();
  }
  if (e.code in CODE_PUNCTUATION_MAP) {
    return CODE_PUNCTUATION_MAP[e.code];
  }
  const codeAlias = KEY_ALIASES[e.code.toLowerCase()];
  if (codeAlias) return codeAlias;

  return null;
}

/**
 * Parses a canonical or user-edited shortcut string into explicit platform
 * modifier flags + normalized key.
 */
function resolveShortcut(binding: string): ResolvedShortcut | null {
  const trimmed = binding.trim();
  if (!trimmed) return null;

  const parts = trimmed
    .split("+")
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length === 0) return null;

  let ctrl = false;
  let alt = false;
  let shift = false;
  let meta = false;
  let key: string | null = null;

  for (const part of parts) {
    const lower = part.toLowerCase();
    if (lower === "mod" || lower === "cmdorctrl") {
      if (IS_MAC) meta = true;
      else ctrl = true;
    } else if (lower === "ctrl" || lower === "control") {
      ctrl = true;
    } else if (lower === "alt" || lower === "option" || lower === "opt") {
      alt = true;
    } else if (lower === "shift") {
      shift = true;
    } else if (
      lower === "meta" ||
      lower === "cmd" ||
      lower === "command" ||
      lower === "super"
    ) {
      meta = true;
    } else {
      const normalized = normalizeKeyToken(part);
      if (!normalized || key !== null) return null;
      key = normalized;
    }
  }

  if (!key) return null;
  return { ctrl, alt, shift, meta, key };
}

function serializeResolved(r: ResolvedShortcut): string {
  const tokens: string[] = [];
  if (IS_MAC) {
    if (r.meta) tokens.push("Mod");
    if (r.ctrl) tokens.push("Ctrl");
  } else {
    if (r.ctrl) tokens.push("Mod");
    if (r.meta) tokens.push("Meta");
  }
  if (r.alt) tokens.push("Alt");
  if (r.shift) tokens.push("Shift");
  tokens.push(r.key);
  return tokens.join("+");
}

function resolvedSignature(r: ResolvedShortcut): string {
  return `${r.ctrl ? 1 : 0}:${r.alt ? 1 : 0}:${r.shift ? 1 : 0}:${r.meta ? 1 : 0}:${r.key}`;
}

/**
 * Converts a KeyboardEvent into a canonical shortcut string (e.g. "Mod+Shift+S"),
 * or `null` if the event is a lone modifier or unrecognized key.
 */
export function eventToShortcut(e: KeyboardEvent): string | null {
  const key = extractEventKey(e);
  if (!key) return null;
  return serializeResolved({
    ctrl: e.ctrlKey,
    alt: e.altKey,
    shift: e.shiftKey,
    meta: e.metaKey,
    key,
  });
}

/**
 * Ensures a recorded global shortcut won't hijack normal text typing.
 * Allows any combination with Ctrl/Cmd/Alt/Meta, or standalone F1–F12 keys.
 */
export function isValidGlobalShortcut(binding: string): boolean {
  const resolved = resolveShortcut(binding);
  if (!resolved) return false;
  if (resolved.ctrl || resolved.alt || resolved.meta) return true;
  return FUNCTION_KEY_RE.test(resolved.key);
}

export function normalizeShortcut(binding: string): string {
  const resolved = resolveShortcut(binding);
  return resolved ? serializeResolved(resolved) : "";
}

export function matchesShortcut(e: KeyboardEvent, binding: string): boolean {
  const expected = resolveShortcut(binding);
  if (!expected) return false;

  const eventKey = extractEventKey(e);
  if (!eventKey) return false;

  return (
    e.ctrlKey === expected.ctrl &&
    e.altKey === expected.alt &&
    e.shiftKey === expected.shift &&
    e.metaKey === expected.meta &&
    eventKey === expected.key
  );
}

export function matchShortcutAction(
  e: KeyboardEvent,
  shortcuts: ShortcutMap,
): ShortcutActionId | null {
  for (const def of SHORTCUT_DEFINITIONS) {
    const binding = shortcuts[def.id];
    if (binding && matchesShortcut(e, binding)) {
      return def.id;
    }
  }
  return null;
}

const PRETTY_KEY_LABELS: Record<string, string> = {
  ArrowUp: "↑",
  ArrowDown: "↓",
  ArrowLeft: "←",
  ArrowRight: "→",
  Backspace: "⌫",
  Delete: "Del",
  Escape: "Esc",
  Enter: "↵",
  Space: "Space",
  Tab: "Tab",
};

/**
 * Returns individual display tokens for rendering keycaps in Settings UI.
 */
export function formatShortcutTokens(binding: string): string[] {
  const resolved = resolveShortcut(binding);
  if (!resolved) return [];

  const tokens: string[] = [];
  if (IS_MAC) {
    if (resolved.ctrl) tokens.push("⌃");
    if (resolved.alt) tokens.push("⌥");
    if (resolved.shift) tokens.push("⇧");
    if (resolved.meta) tokens.push("⌘");
  } else {
    if (resolved.ctrl) tokens.push("Ctrl");
    if (resolved.alt) tokens.push("Alt");
    if (resolved.shift) tokens.push("Shift");
    if (resolved.meta) tokens.push("Super");
  }
  tokens.push(PRETTY_KEY_LABELS[resolved.key] ?? resolved.key);
  return tokens;
}

/**
 * Formats a shortcut string for tooltips and context menus (e.g. "Ctrl+S" or "⌘S").
 */
export function formatShortcut(binding: string): string {
  const tokens = formatShortcutTokens(binding);
  if (tokens.length === 0) return "";
  return IS_MAC ? tokens.join("") : tokens.join("+");
}

/**
 * Formats a tooltip title with an optional trailing shortcut hint.
 */
export function withShortcutHint(label: string, binding: string): string {
  const formatted = formatShortcut(binding);
  return formatted ? `${label} (${formatted})` : label;
}

/**
 * Finds actions that share the same effective keybinding on the current platform.
 */
export function findShortcutConflicts(
  shortcuts: ShortcutMap,
): Partial<Record<ShortcutActionId, ShortcutActionId[]>> {
  const bySig = new Map<string, ShortcutActionId[]>();

  for (const def of SHORTCUT_DEFINITIONS) {
    const resolved = resolveShortcut(shortcuts[def.id] ?? "");
    if (!resolved) continue;
    const sig = resolvedSignature(resolved);
    const list = bySig.get(sig);
    if (list) list.push(def.id);
    else bySig.set(sig, [def.id]);
  }

  const conflicts: Partial<Record<ShortcutActionId, ShortcutActionId[]>> = {};
  for (const ids of bySig.values()) {
    if (ids.length <= 1) continue;
    for (const id of ids) {
      conflicts[id] = ids.filter((other) => other !== id);
    }
  }
  return conflicts;
}

export function isShortcutCustomized(
  actionId: ShortcutActionId,
  binding: string,
): boolean {
  const def = DEFAULT_SHORTCUTS[actionId];
  const rCurrent = resolveShortcut(binding);
  const rDefault = resolveShortcut(def);
  if (!rCurrent && !rDefault) return false;
  if (!rCurrent || !rDefault) return true;
  return resolvedSignature(rCurrent) !== resolvedSignature(rDefault);
}
