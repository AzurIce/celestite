export const ORCA_COMPOSER_HEIGHT_STORAGE_KEY = "celestite.orca.composerHeight";

export const DEFAULT_COMPOSER_HEIGHT = 64;
export const MIN_COMPOSER_HEIGHT = 64;
export const MAX_COMPOSER_PANEL_RATIO = 0.55;
export const MIN_MESSAGES_VISIBLE_HEIGHT = 140;
export const FALLBACK_MAX_COMPOSER_HEIGHT = 360;

export interface ComposerResizeBoundsInput {
  /** Total height of the `.orca-view` container in CSS pixels. */
  panelHeight: number;
  /**
   * Combined height of non-message, non-textarea vertical chrome
   * (pins bar, banners, composer padding/gaps, attachments, worker strip, chips, footer).
   */
  reservedChromeHeight?: number;
  minHeight?: number;
  maxPanelRatio?: number;
  minMessagesHeight?: number;
  fallbackMaxHeight?: number;
}

export interface DraggedComposerHeightInput {
  startHeight: number;
  startClientY: number;
  currentClientY: number;
  bounds: ComposerResizeBoundsInput;
}

export type ComposerHeightStorageReader = Pick<Storage, "getItem">;
export type ComposerHeightStorageWriter = Pick<
  Storage,
  "setItem" | "removeItem"
>;

export function computeComposerMaxHeight(
  input: ComposerResizeBoundsInput,
): number {
  const minHeight = Math.max(
    1,
    Math.round(input.minHeight ?? MIN_COMPOSER_HEIGHT),
  );
  if (!Number.isFinite(input.panelHeight) || input.panelHeight <= 0) {
    const fallback = Math.round(
      input.fallbackMaxHeight ?? FALLBACK_MAX_COMPOSER_HEIGHT,
    );
    return Math.max(minHeight, fallback);
  }

  const ratio =
    input.maxPanelRatio !== undefined && Number.isFinite(input.maxPanelRatio)
      ? Math.max(0, Math.min(1, input.maxPanelRatio))
      : MAX_COMPOSER_PANEL_RATIO;
  const minMessages =
    input.minMessagesHeight !== undefined &&
    Number.isFinite(input.minMessagesHeight)
      ? Math.max(0, input.minMessagesHeight)
      : MIN_MESSAGES_VISIBLE_HEIGHT;
  const reserved =
    input.reservedChromeHeight !== undefined &&
    Number.isFinite(input.reservedChromeHeight)
      ? Math.max(0, input.reservedChromeHeight)
      : 0;

  const maxByRatio = input.panelHeight * ratio;
  const maxByMessages = input.panelHeight - reserved - minMessages;
  const rawMax = Math.floor(Math.min(maxByRatio, maxByMessages));
  return Math.max(minHeight, rawMax);
}

export function clampComposerHeight(
  height: number,
  bounds: ComposerResizeBoundsInput,
): number {
  const minHeight = Math.max(
    1,
    Math.round(bounds.minHeight ?? MIN_COMPOSER_HEIGHT),
  );
  const maxHeight = computeComposerMaxHeight(bounds);
  if (!Number.isFinite(height)) {
    return minHeight;
  }
  return Math.min(maxHeight, Math.max(minHeight, Math.round(height)));
}

export function computeDraggedComposerHeight(
  input: DraggedComposerHeightInput,
): number {
  const deltaY = input.currentClientY - input.startClientY;
  // Dragging upward (deltaY < 0) increases height; downward (deltaY > 0) decreases height.
  const targetHeight = input.startHeight - deltaY;
  return clampComposerHeight(targetHeight, input.bounds);
}

function getDefaultStorage(): Storage | null {
  try {
    return typeof localStorage !== "undefined" ? localStorage : null;
  } catch {
    return null;
  }
}

export function loadSavedComposerHeight(
  storage?: ComposerHeightStorageReader | null,
): number {
  const store = storage === undefined ? getDefaultStorage() : storage;
  if (!store) return DEFAULT_COMPOSER_HEIGHT;
  try {
    const raw = store.getItem(ORCA_COMPOSER_HEIGHT_STORAGE_KEY);
    if (!raw) return DEFAULT_COMPOSER_HEIGHT;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed) || parsed < MIN_COMPOSER_HEIGHT) {
      return DEFAULT_COMPOSER_HEIGHT;
    }
    return Math.round(parsed);
  } catch {
    return DEFAULT_COMPOSER_HEIGHT;
  }
}

export function saveComposerHeight(
  height: number,
  storage?: ComposerHeightStorageWriter | null,
): void {
  const store = storage === undefined ? getDefaultStorage() : storage;
  if (!store || !Number.isFinite(height)) return;
  try {
    const normalized = Math.max(MIN_COMPOSER_HEIGHT, Math.round(height));
    store.setItem(ORCA_COMPOSER_HEIGHT_STORAGE_KEY, String(normalized));
  } catch {
    // Ignore storage quota or privacy-mode errors
  }
}

export function clearSavedComposerHeight(
  storage?: ComposerHeightStorageWriter | null,
): void {
  const store = storage === undefined ? getDefaultStorage() : storage;
  if (!store) return;
  try {
    store.removeItem(ORCA_COMPOSER_HEIGHT_STORAGE_KEY);
  } catch {
    // Ignore storage errors
  }
}
