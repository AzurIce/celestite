export type TerminalSessionStatus = "starting" | "running" | "exited" | "error";

export interface TerminalSessionInfo {
  id: string;
  title: string;
  shell: string;
  cwd: string;
  cols: number;
  rows: number;
  pid?: number;
  status: TerminalSessionStatus;
  exitCode?: number | null;
  signal?: string | null;
  createdAt: number;
}

export interface TerminalCreateOptions {
  cwd?: string;
  cols?: number;
  rows?: number;
  title?: string;
  shell?: string;
}

export interface TerminalDataEvent {
  sessionId: string;
  data: string;
  /** Raw byte count from PTY master, used to acknowledge backpressure */
  bytes: number;
}

export interface TerminalExitEvent {
  sessionId: string;
  exitCode: number | null;
  signal: string | null;
}

export type TerminalHostState = "stopped" | "starting" | "ready" | "error";

export interface TerminalHostStatusEvent {
  state: TerminalHostState;
  message?: string;
}

export interface PersistedTerminalLayout {
  open: boolean;
  height: number;
  maximized: boolean;
}

export const DEFAULT_TERMINAL_LAYOUT: PersistedTerminalLayout = {
  open: false,
  height: 260,
  maximized: false,
};
