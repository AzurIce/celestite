import { createSignal } from "solid-js";

export interface VaultSearchFocusRequest {
  seq: number;
  prefill?: string;
}

const [focusRequest, setFocusRequest] =
  createSignal<VaultSearchFocusRequest | null>(null);
const [recentOpenedPaths, setRecentOpenedPaths] = createSignal<string[]>([]);

let focusSeq = 0;
const MAX_RECENT_OPENED = 40;

/**
 * Triggers the desktop Search dock view to focus its input (and optionally
 * prefill a single-line selection from the active editor).
 */
export function requestVaultSearchFocus(prefill?: string): void {
  focusSeq += 1;
  setFocusRequest({
    seq: focusSeq,
    ...(prefill !== undefined ? { prefill } : {}),
  });
}

export const vaultSearchFocusRequest = focusRequest;

export function recordDesktopRecentFile(relPath: string): void {
  const clean = relPath.trim();
  if (!clean) return;
  setRecentOpenedPaths((prev) => {
    if (prev[0] === clean) return prev;
    return [clean, ...prev.filter((p) => p !== clean)].slice(
      0,
      MAX_RECENT_OPENED,
    );
  });
}

export function resetDesktopRecentFiles(): void {
  setRecentOpenedPaths([]);
}

export const desktopRecentOpenedPaths = recentOpenedPaths;
