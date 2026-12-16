import type { ITheme } from "@xterm/xterm";

export type ResolvedThemeMode = "light" | "dark";

export function resolveDocumentThemeMode(): ResolvedThemeMode {
  if (typeof document === "undefined") return "light";
  return document.documentElement.dataset.theme === "dark" ? "dark" : "light";
}

const LIGHT_TERMINAL_THEME: ITheme = {
  background: "#ffffff",
  foreground: "#18181b",
  cursor: "#18181b",
  cursorAccent: "#ffffff",
  selectionBackground: "rgba(24, 24, 27, 0.16)",
  selectionInactiveBackground: "rgba(24, 24, 27, 0.09)",
  black: "#18181b",
  red: "#b83737",
  green: "#2d7a47",
  yellow: "#9a6715",
  blue: "#1f5c8a",
  magenta: "#6d3b8e",
  cyan: "#28667a",
  white: "#e4e4e7",
  brightBlack: "#71717a",
  brightRed: "#cf4545",
  brightGreen: "#358f53",
  brightYellow: "#b57a1c",
  brightBlue: "#2973ab",
  brightMagenta: "#844ca8",
  brightCyan: "#317d96",
  brightWhite: "#f4f4f5",
};

const DARK_TERMINAL_THEME: ITheme = {
  background: "#161617",
  foreground: "#ececee",
  cursor: "#ececee",
  cursorAccent: "#161617",
  selectionBackground: "rgba(236, 236, 238, 0.2)",
  selectionInactiveBackground: "rgba(236, 236, 238, 0.1)",
  black: "#27272a",
  red: "#e06c6c",
  green: "#7dc993",
  yellow: "#d8a64f",
  blue: "#7ab3df",
  magenta: "#c39be3",
  cyan: "#6dbad4",
  white: "#d4d4d8",
  brightBlack: "#71717a",
  brightRed: "#ed8585",
  brightGreen: "#95d9a8",
  brightYellow: "#e5bc73",
  brightBlue: "#96c5eb",
  brightMagenta: "#d4b3ee",
  brightCyan: "#88cde3",
  brightWhite: "#f4f4f5",
};

export function getTerminalTheme(mode: ResolvedThemeMode): ITheme {
  return mode === "dark" ? DARK_TERMINAL_THEME : LIGHT_TERMINAL_THEME;
}

export function getTerminalFontFamily(): string {
  if (typeof window !== "undefined") {
    const val = getComputedStyle(document.documentElement)
      .getPropertyValue("--font-mono")
      .trim();
    if (val) return val;
  }
  return '"JetBrains Mono", "SF Mono", ui-monospace, SFMono-Regular, Menlo, monospace';
}
