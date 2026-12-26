/**
 * Unified mobile soft-keyboard & visualViewport tracker.
 *
 * Strictly detects actual soft-keyboard expansion by comparing `visualViewport`
 * height against a per-orientation baseline (and `window.innerHeight`) instead
 * of conflating `<textarea>` focus with keyboard visibility. This guarantees
 * that when the OS dismisses the soft keyboard while an input remains focused,
 * the UI (bottom dual-tab bar, editor toolbar, safe-area padding) recovers
 * immediately without requiring an extra tap to blur.
 */

export const SOFT_KEYBOARD_HEIGHT_THRESHOLD_PX = 120;
export const ORIENTATION_WIDTH_DELTA_PX = 50;
export const MIN_VIEWPORT_HEIGHT_PX = 240;

export interface ViewportMetrics {
  innerWidth: number;
  innerHeight: number;
  visualWidth: number | null;
  visualHeight: number | null;
  offsetTop: number;
  scale: number;
}

export interface SoftKeyboardTrackerState {
  baselineWidth: number;
  baselineHeight: number;
  keyboardOpen: boolean;
  keyboardHeight: number;
  viewportHeight: number;
  offsetTop: number;
}

export interface MobileBottomTabBarVisibilityInput {
  editing: boolean;
  orcaEnabled: boolean;
  showBlockSelectBar: boolean;
  showNativeSelectionBar: boolean;
  activeTab: "reader" | "chat";
  softKeyboardOpen: boolean;
}

export interface VisualViewportLike {
  readonly width: number;
  readonly height: number;
  readonly offsetTop: number;
  readonly scale?: number;
  addEventListener: (type: string, listener: () => void) => void;
  removeEventListener: (type: string, listener: () => void) => void;
}

export interface WindowViewportLike {
  readonly innerWidth: number;
  readonly innerHeight: number;
  readonly visualViewport?: VisualViewportLike | null;
  addEventListener: (type: string, listener: () => void) => void;
  removeEventListener: (type: string, listener: () => void) => void;
}

export interface DocumentFocusLike {
  readonly activeElement?: unknown;
  addEventListener: (type: string, listener: () => void) => void;
  removeEventListener: (type: string, listener: () => void) => void;
}

interface NormalizedMetrics {
  innerWidth: number;
  innerHeight: number;
  effectiveWidth: number;
  rawVisualHeight: number;
  effectiveVisualHeight: number;
  offsetTop: number;
}

function sanitizeDimension(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : fallback;
}

function normalizeMetrics(metrics: ViewportMetrics): NormalizedMetrics {
  const scale = sanitizeDimension(metrics.scale, 1);
  const innerWidth = sanitizeDimension(metrics.innerWidth, 0);
  const innerHeight = sanitizeDimension(metrics.innerHeight, 0);

  const hasVisualHeight =
    typeof metrics.visualHeight === "number" &&
    Number.isFinite(metrics.visualHeight) &&
    metrics.visualHeight > 0;
  const rawVisualHeight = hasVisualHeight
    ? (metrics.visualHeight as number)
    : innerHeight;
  const effectiveVisualHeight = hasVisualHeight
    ? rawVisualHeight * scale
    : innerHeight;

  const hasVisualWidth =
    typeof metrics.visualWidth === "number" &&
    Number.isFinite(metrics.visualWidth) &&
    metrics.visualWidth > 0;
  const effectiveWidth =
    innerWidth > 0
      ? innerWidth
      : hasVisualWidth
        ? (metrics.visualWidth as number) * scale
        : 0;

  const offsetTop =
    typeof metrics.offsetTop === "number" && Number.isFinite(metrics.offsetTop)
      ? Math.max(0, metrics.offsetTop)
      : 0;

  return {
    innerWidth,
    innerHeight,
    effectiveWidth,
    rawVisualHeight,
    effectiveVisualHeight,
    offsetTop,
  };
}

export function isEditableElement(el: unknown): boolean {
  if (!el || typeof el !== "object") return false;
  const node = el as {
    tagName?: unknown;
    type?: unknown;
    readOnly?: unknown;
    disabled?: unknown;
    isContentEditable?: unknown;
    getAttribute?: (name: string) => string | null;
  };
  if (node.disabled === true || node.readOnly === true) return false;
  const tag =
    typeof node.tagName === "string" ? node.tagName.toUpperCase() : "";
  if (tag === "TEXTAREA") return true;
  if (tag === "INPUT") {
    const type =
      typeof node.type === "string" ? node.type.toLowerCase() : "text";
    return ![
      "button",
      "checkbox",
      "color",
      "file",
      "hidden",
      "image",
      "radio",
      "range",
      "reset",
      "submit",
    ].includes(type);
  }
  if (node.isContentEditable === true) return true;
  if (typeof node.getAttribute === "function") {
    const ce = node.getAttribute("contenteditable");
    if (ce === "" || ce === "true" || ce === "plaintext-only") return true;
  }
  return false;
}

export function readWindowViewportMetrics(
  win?: Pick<
    WindowViewportLike,
    "innerWidth" | "innerHeight" | "visualViewport"
  >,
): ViewportMetrics {
  const target = win ?? (typeof window !== "undefined" ? window : undefined);
  if (!target) {
    return {
      innerWidth: 0,
      innerHeight: 0,
      visualWidth: null,
      visualHeight: null,
      offsetTop: 0,
      scale: 1,
    };
  }
  const vv = target.visualViewport ?? null;
  return {
    innerWidth: sanitizeDimension(target.innerWidth, 0),
    innerHeight: sanitizeDimension(target.innerHeight, 0),
    visualWidth: vv ? sanitizeDimension(vv.width, 0) : null,
    visualHeight: vv ? sanitizeDimension(vv.height, 0) : null,
    offsetTop:
      vv && Number.isFinite(vv.offsetTop) ? Math.max(0, vv.offsetTop) : 0,
    scale: vv ? sanitizeDimension(vv.scale, 1) : 1,
  };
}

export function createSoftKeyboardTrackerState(
  initial: ViewportMetrics,
  thresholdPx: number = SOFT_KEYBOARD_HEIGHT_THRESHOLD_PX,
): SoftKeyboardTrackerState {
  const normalized = normalizeMetrics(initial);
  const baselineHeight = Math.max(
    normalized.innerHeight,
    normalized.effectiveVisualHeight,
  );
  const compression = Math.max(
    0,
    baselineHeight - normalized.effectiveVisualHeight,
  );
  const keyboardOpen = compression >= thresholdPx;

  return {
    baselineWidth: normalized.effectiveWidth,
    baselineHeight,
    keyboardOpen,
    keyboardHeight: keyboardOpen ? Math.round(compression) : 0,
    viewportHeight: Math.round(normalized.rawVisualHeight),
    offsetTop: Math.round(normalized.offsetTop),
  };
}

export function updateSoftKeyboardTrackerState(
  prev: SoftKeyboardTrackerState,
  next: ViewportMetrics,
  options: {
    thresholdPx?: number;
    hasFocusedEditable?: boolean;
  } = {},
): SoftKeyboardTrackerState {
  const thresholdPx = options.thresholdPx ?? SOFT_KEYBOARD_HEIGHT_THRESHOLD_PX;
  const hasFocusedEditable = options.hasFocusedEditable ?? false;
  const normalized = normalizeMetrics(next);

  const widthChanged =
    prev.baselineWidth > 0 &&
    normalized.effectiveWidth > 0 &&
    Math.abs(normalized.effectiveWidth - prev.baselineWidth) >=
      ORIENTATION_WIDTH_DELTA_PX;

  const layoutDelta = Math.max(
    0,
    normalized.innerHeight - normalized.effectiveVisualHeight,
  );

  let baselineWidth =
    prev.baselineWidth > 0 ? prev.baselineWidth : normalized.effectiveWidth;
  let baselineHeight = prev.baselineHeight;

  if (widthChanged || baselineHeight <= 0) {
    // Orientation change or first valid measurement: reset baseline cleanly.
    baselineWidth = normalized.effectiveWidth;
    baselineHeight = Math.max(
      normalized.innerHeight,
      normalized.effectiveVisualHeight,
    );
  } else {
    const currentFull = Math.max(
      normalized.innerHeight,
      normalized.effectiveVisualHeight,
    );
    if (currentFull > baselineHeight) {
      // Browser chrome retracted or viewport grew back taller.
      baselineHeight = currentFull;
    } else if (layoutDelta < 10 && !hasFocusedEditable && !prev.keyboardOpen) {
      // Non-keyboard viewport resize (e.g. split-screen / desktop window shrink
      // while no editable input is focused and keyboard wasn't already open).
      baselineHeight = currentFull;
    }
  }

  const referenceHeight = Math.max(baselineHeight, normalized.innerHeight);
  const compression = Math.max(
    0,
    referenceHeight - normalized.effectiveVisualHeight,
  );
  const keyboardOpen = compression >= thresholdPx;

  return {
    baselineWidth,
    baselineHeight,
    keyboardOpen,
    keyboardHeight: keyboardOpen ? Math.round(compression) : 0,
    viewportHeight: Math.round(normalized.rawVisualHeight),
    offsetTop: Math.round(normalized.offsetTop),
  };
}

export function sameSoftKeyboardVisualState(
  a: SoftKeyboardTrackerState,
  b: SoftKeyboardTrackerState,
): boolean {
  return (
    a.keyboardOpen === b.keyboardOpen &&
    a.keyboardHeight === b.keyboardHeight &&
    a.viewportHeight === b.viewportHeight &&
    a.offsetTop === b.offsetTop
  );
}

export function shouldShowMobileBottomTabBar(
  input: MobileBottomTabBarVisibilityInput,
): boolean {
  if (input.editing) return false;
  if (!input.orcaEnabled) return false;
  if (input.showBlockSelectBar || input.showNativeSelectionBar) return false;
  if (input.activeTab === "chat" && input.softKeyboardOpen) return false;
  return true;
}

export function getViewportOverlayStyle(
  state: SoftKeyboardTrackerState,
): Record<string, string> {
  if (!state.keyboardOpen) return {};
  const height = `${Math.max(MIN_VIEWPORT_HEIGHT_PX, Math.round(state.viewportHeight))}px`;
  const top = `${Math.max(0, Math.round(state.offsetTop))}px`;
  return {
    height,
    "max-height": height,
    top,
  };
}

export function subscribeSoftKeyboardViewport(
  onChange: (state: SoftKeyboardTrackerState) => void,
  options: {
    win?: WindowViewportLike;
    doc?: DocumentFocusLike;
    thresholdPx?: number;
  } = {},
): () => void {
  const win =
    options.win ?? (typeof window !== "undefined" ? window : undefined);
  const doc =
    options.doc ?? (typeof document !== "undefined" ? document : undefined);
  const thresholdPx = options.thresholdPx ?? SOFT_KEYBOARD_HEIGHT_THRESHOLD_PX;

  if (!win) {
    return () => {};
  }

  let state = createSoftKeyboardTrackerState(
    readWindowViewportMetrics(win),
    thresholdPx,
  );
  onChange(state);

  const sync = () => {
    const next = updateSoftKeyboardTrackerState(
      state,
      readWindowViewportMetrics(win),
      {
        thresholdPx,
        hasFocusedEditable: isEditableElement(doc?.activeElement),
      },
    );
    const changed = !sameSoftKeyboardVisualState(state, next);
    state = next;
    if (changed) {
      onChange(next);
    }
  };

  const vv = win.visualViewport ?? null;
  vv?.addEventListener("resize", sync);
  vv?.addEventListener("scroll", sync);
  win.addEventListener("resize", sync);
  win.addEventListener("orientationchange", sync);
  doc?.addEventListener("focusin", sync);
  doc?.addEventListener("focusout", sync);

  return () => {
    vv?.removeEventListener("resize", sync);
    vv?.removeEventListener("scroll", sync);
    win.removeEventListener("resize", sync);
    win.removeEventListener("orientationchange", sync);
    doc?.removeEventListener("focusin", sync);
    doc?.removeEventListener("focusout", sync);
  };
}
