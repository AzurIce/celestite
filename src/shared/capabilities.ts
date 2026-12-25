export type TransportMode = "desktop-local" | "desktop-remote" | "web";

export interface TransportCapabilities {
  mode: TransportMode;
  readOnly: boolean;
  write: boolean;
  git: boolean;
  lspFull: boolean;
  notistRender: boolean;
  search: boolean;
  terminal: boolean;
  orca: boolean;
  slides: boolean;
  nativeDialogs: boolean;
  nativeFilePaths: boolean;
  shellIntegration: boolean;
  windowCloseGuard: boolean;
}

export const DESKTOP_LOCAL_CAPABILITIES: TransportCapabilities = {
  mode: "desktop-local",
  readOnly: false,
  write: true,
  git: true,
  lspFull: true,
  notistRender: true,
  search: true,
  terminal: true,
  orca: true,
  slides: true,
  nativeDialogs: true,
  nativeFilePaths: true,
  shellIntegration: true,
  windowCloseGuard: true,
};

export function createWebCapabilities(options?: {
  readOnly?: boolean;
  git?: boolean;
  notistRender?: boolean;
  lspFull?: boolean;
  search?: boolean;
  terminal?: boolean;
  orca?: boolean;
}): TransportCapabilities {
  const readOnly = options?.readOnly ?? true;
  return {
    mode: "web",
    readOnly,
    write: !readOnly,
    git: options?.git ?? false,
    lspFull: options?.lspFull ?? false,
    notistRender: options?.notistRender ?? true,
    search: options?.search ?? true,
    terminal: options?.terminal ?? false,
    orca: options?.orca ?? false,
    slides: false,
    nativeDialogs: false,
    nativeFilePaths: false,
    shellIntegration: false,
    windowCloseGuard: false,
  };
}
