import { describe, expect, test } from "bun:test";
import {
  clampComposerHeight,
  clearSavedComposerHeight,
  computeComposerMaxHeight,
  computeDraggedComposerHeight,
  DEFAULT_COMPOSER_HEIGHT,
  FALLBACK_MAX_COMPOSER_HEIGHT,
  loadSavedComposerHeight,
  MIN_COMPOSER_HEIGHT,
  ORCA_COMPOSER_HEIGHT_STORAGE_KEY,
  saveComposerHeight,
} from "./composerResize";

function createMemoryStorage() {
  const map = new Map<string, string>();
  return {
    map,
    getItem(key: string) {
      return map.get(key) ?? null;
    },
    setItem(key: string, value: string) {
      map.set(key, value);
    },
    removeItem(key: string) {
      map.delete(key);
    },
  };
}

describe("Orca composer resize bounds and clamping", () => {
  test("limits max height by both 55% panel ratio and reserved messages visibility", () => {
    // Spacious panel: 55% of 800 = 440, vs 800 - 140 chrome - 140 minMessages = 520 -> 440
    expect(
      computeComposerMaxHeight({
        panelHeight: 800,
        reservedChromeHeight: 140,
      }),
    ).toBe(440);

    // Tall composer chrome (attachments + worker strip + chips):
    // 55% of 800 = 440, vs 800 - 280 chrome - 140 minMessages = 380 -> 380
    expect(
      computeComposerMaxHeight({
        panelHeight: 800,
        reservedChromeHeight: 280,
      }),
    ).toBe(380);
  });

  test("never drops below minHeight when panel shrinks severely", () => {
    expect(
      computeComposerMaxHeight({
        panelHeight: 220,
        reservedChromeHeight: 140,
      }),
    ).toBe(MIN_COMPOSER_HEIGHT);

    expect(
      clampComposerHeight(260, {
        panelHeight: 220,
        reservedChromeHeight: 140,
      }),
    ).toBe(MIN_COMPOSER_HEIGHT);
  });

  test("uses fallback max height when container height is unavailable or zero", () => {
    expect(computeComposerMaxHeight({ panelHeight: 0 })).toBe(
      FALLBACK_MAX_COMPOSER_HEIGHT,
    );
    expect(clampComposerHeight(220, { panelHeight: 0 })).toBe(220);
    expect(clampComposerHeight(999, { panelHeight: 0 })).toBe(
      FALLBACK_MAX_COMPOSER_HEIGHT,
    );
  });

  test("dragging upward increases height and dragging downward decreases height", () => {
    const bounds = { panelHeight: 800, reservedChromeHeight: 140 };

    // Upward drag (deltaY = -120) increases height by 120px
    expect(
      computeDraggedComposerHeight({
        startHeight: DEFAULT_COMPOSER_HEIGHT,
        startClientY: 600,
        currentClientY: 480,
        bounds,
      }),
    ).toBe(DEFAULT_COMPOSER_HEIGHT + 120);

    // Downward drag (deltaY = +60) decreases height by 60px
    expect(
      computeDraggedComposerHeight({
        startHeight: 184,
        startClientY: 480,
        currentClientY: 540,
        bounds,
      }),
    ).toBe(124);

    // Dragging past bottom clamps to minHeight
    expect(
      computeDraggedComposerHeight({
        startHeight: 100,
        startClientY: 500,
        currentClientY: 700,
        bounds,
      }),
    ).toBe(MIN_COMPOSER_HEIGHT);

    // Dragging past top clamps to dynamic maxHeight (440)
    expect(
      computeDraggedComposerHeight({
        startHeight: 100,
        startClientY: 600,
        currentClientY: 50,
        bounds,
      }),
    ).toBe(440);
  });

  test("re-clamps preferred height dynamically when container shrinks and restores when it grows", () => {
    const userPreferred = 240;

    // Compact container: 440 - 140 chrome - 140 minMessages = 160
    const shrunk = clampComposerHeight(userPreferred, {
      panelHeight: 440,
      reservedChromeHeight: 140,
    });
    expect(shrunk).toBe(160);

    // Panel grows back to 800 -> full preferred height is restored
    const restored = clampComposerHeight(userPreferred, {
      panelHeight: 800,
      reservedChromeHeight: 140,
    });
    expect(restored).toBe(userPreferred);
  });

  test("persists, restores, validates, and resets saved composer height", () => {
    const storage = createMemoryStorage();
    expect(loadSavedComposerHeight(storage)).toBe(DEFAULT_COMPOSER_HEIGHT);

    saveComposerHeight(192.4, storage);
    expect(storage.getItem(ORCA_COMPOSER_HEIGHT_STORAGE_KEY)).toBe("192");
    expect(loadSavedComposerHeight(storage)).toBe(192);

    // Double-click reset clears stored height back to default
    clearSavedComposerHeight(storage);
    expect(storage.getItem(ORCA_COMPOSER_HEIGHT_STORAGE_KEY)).toBeNull();
    expect(loadSavedComposerHeight(storage)).toBe(DEFAULT_COMPOSER_HEIGHT);

    // Rejects invalid / sub-minimum persisted values gracefully
    storage.setItem(ORCA_COMPOSER_HEIGHT_STORAGE_KEY, "not-a-number");
    expect(loadSavedComposerHeight(storage)).toBe(DEFAULT_COMPOSER_HEIGHT);

    storage.setItem(ORCA_COMPOSER_HEIGHT_STORAGE_KEY, "12");
    expect(loadSavedComposerHeight(storage)).toBe(DEFAULT_COMPOSER_HEIGHT);
  });
});
