import { describe, expect, test } from "bun:test";
import {
  createSoftKeyboardTrackerState,
  getViewportOverlayStyle,
  isEditableElement,
  shouldShowMobileBottomTabBar,
  SOFT_KEYBOARD_HEIGHT_THRESHOLD_PX,
  subscribeSoftKeyboardViewport,
  updateSoftKeyboardTrackerState,
  type DocumentFocusLike,
  type SoftKeyboardTrackerState,
  type VisualViewportLike,
  type WindowViewportLike,
} from "./mobileViewport";

class FakeEventBus {
  private readonly listeners = new Map<string, Set<() => void>>();

  addEventListener = (type: string, listener: () => void) => {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  };

  removeEventListener = (type: string, listener: () => void) => {
    this.listeners.get(type)?.delete(listener);
  };

  emit(type: string) {
    for (const fn of this.listeners.get(type) ?? []) {
      fn();
    }
  }

  listenerCount(type: string): number {
    return this.listeners.get(type)?.size ?? 0;
  }
}

describe("mobileViewport soft-keyboard detection & bottom tab bar visibility", () => {
  test("focus without visualViewport compression (physical keyboard / desktop sim) keeps tab bar visible", () => {
    let state = createSoftKeyboardTrackerState({
      innerWidth: 390,
      innerHeight: 844,
      visualWidth: 390,
      visualHeight: 844,
      offsetTop: 0,
      scale: 1,
    });
    expect(state.keyboardOpen).toBe(false);
    expect(
      shouldShowMobileBottomTabBar({
        editing: false,
        orcaEnabled: true,
        showBlockSelectBar: false,
        showNativeSelectionBar: false,
        activeTab: "chat",
        softKeyboardOpen: state.keyboardOpen,
      }),
    ).toBe(true);

    // Focus textarea with no viewport height drop
    state = updateSoftKeyboardTrackerState(
      state,
      {
        innerWidth: 390,
        innerHeight: 844,
        visualWidth: 390,
        visualHeight: 844,
        offsetTop: 0,
        scale: 1,
      },
      { hasFocusedEditable: true },
    );
    expect(state.keyboardOpen).toBe(false);
    expect(state.keyboardHeight).toBe(0);
    expect(getViewportOverlayStyle(state)).toEqual({});
    expect(
      shouldShowMobileBottomTabBar({
        editing: false,
        orcaEnabled: true,
        showBlockSelectBar: false,
        showNativeSelectionBar: false,
        activeTab: "chat",
        softKeyboardOpen: state.keyboardOpen,
      }),
    ).toBe(true);
  });

  test("resizes-visual keyboard open hides tab bar, and dismissing while textarea stays focused immediately restores it", () => {
    let state = createSoftKeyboardTrackerState({
      innerWidth: 390,
      innerHeight: 844,
      visualWidth: 390,
      visualHeight: 844,
      offsetTop: 0,
      scale: 1,
    });

    // Soft keyboard opens (visualViewport compressed by 324px)
    state = updateSoftKeyboardTrackerState(
      state,
      {
        innerWidth: 390,
        innerHeight: 844,
        visualWidth: 390,
        visualHeight: 520,
        offsetTop: 0,
        scale: 1,
      },
      { hasFocusedEditable: true },
    );
    expect(state.keyboardOpen).toBe(true);
    expect(state.keyboardHeight).toBe(324);
    expect(getViewportOverlayStyle(state)).toEqual({
      height: "520px",
      "max-height": "520px",
      top: "0px",
    });
    expect(
      shouldShowMobileBottomTabBar({
        editing: false,
        orcaEnabled: true,
        showBlockSelectBar: false,
        showNativeSelectionBar: false,
        activeTab: "chat",
        softKeyboardOpen: state.keyboardOpen,
      }),
    ).toBe(false);

    // User dismisses keyboard via system back/hide button while textarea stays focused
    state = updateSoftKeyboardTrackerState(
      state,
      {
        innerWidth: 390,
        innerHeight: 844,
        visualWidth: 390,
        visualHeight: 844,
        offsetTop: 0,
        scale: 1,
      },
      { hasFocusedEditable: true },
    );
    expect(state.keyboardOpen).toBe(false);
    expect(state.keyboardHeight).toBe(0);
    expect(getViewportOverlayStyle(state)).toEqual({});
    expect(
      shouldShowMobileBottomTabBar({
        editing: false,
        orcaEnabled: true,
        showBlockSelectBar: false,
        showNativeSelectionBar: false,
        activeTab: "chat",
        softKeyboardOpen: state.keyboardOpen,
      }),
    ).toBe(true);
  });

  test("resizes-content Android keyboard open/dismiss (innerHeight shrinks with visualViewport) and blur during close", () => {
    let state = createSoftKeyboardTrackerState({
      innerWidth: 390,
      innerHeight: 844,
      visualWidth: 390,
      visualHeight: 844,
      offsetTop: 0,
      scale: 1,
    });

    // Both innerHeight and visualViewport.height shrink together while input is focused
    state = updateSoftKeyboardTrackerState(
      state,
      {
        innerWidth: 390,
        innerHeight: 520,
        visualWidth: 390,
        visualHeight: 520,
        offsetTop: 0,
        scale: 1,
      },
      { hasFocusedEditable: true },
    );
    expect(state.keyboardOpen).toBe(true);
    expect(state.baselineHeight).toBe(844);
    expect(state.keyboardHeight).toBe(324);

    // Blur fires before keyboard close animation finishes: baseline must NOT shrink to 520
    state = updateSoftKeyboardTrackerState(
      state,
      {
        innerWidth: 390,
        innerHeight: 520,
        visualWidth: 390,
        visualHeight: 520,
        offsetTop: 0,
        scale: 1,
      },
      { hasFocusedEditable: false },
    );
    expect(state.baselineHeight).toBe(844);
    expect(state.keyboardOpen).toBe(true);

    // Viewport restores back to 844 -> keyboard immediately closed
    state = updateSoftKeyboardTrackerState(
      state,
      {
        innerWidth: 390,
        innerHeight: 844,
        visualWidth: 390,
        visualHeight: 844,
        offsetTop: 0,
        scale: 1,
      },
      { hasFocusedEditable: true },
    );
    expect(state.keyboardOpen).toBe(false);
    expect(state.keyboardHeight).toBe(0);
  });

  test("respects 120px compression threshold and ignores small browser chrome deltas", () => {
    let state = createSoftKeyboardTrackerState({
      innerWidth: 390,
      innerHeight: 844,
      visualWidth: 390,
      visualHeight: 844,
      offsetTop: 0,
      scale: 1,
    });

    // Browser URL bar shift (56px) and just below threshold (119px) do not trigger keyboardOpen
    state = updateSoftKeyboardTrackerState(state, {
      innerWidth: 390,
      innerHeight: 844,
      visualWidth: 390,
      visualHeight: 844 - (SOFT_KEYBOARD_HEIGHT_THRESHOLD_PX - 1),
      offsetTop: 0,
      scale: 1,
    });
    expect(state.keyboardOpen).toBe(false);

    // Exact threshold (120px) triggers keyboardOpen
    state = updateSoftKeyboardTrackerState(state, {
      innerWidth: 390,
      innerHeight: 844,
      visualWidth: 390,
      visualHeight: 844 - SOFT_KEYBOARD_HEIGHT_THRESHOLD_PX,
      offsetTop: 12,
      scale: 1,
    });
    expect(state.keyboardOpen).toBe(true);
    expect(state.keyboardHeight).toBe(SOFT_KEYBOARD_HEIGHT_THRESHOLD_PX);
    expect(getViewportOverlayStyle(state)).toEqual({
      height: "724px",
      "max-height": "724px",
      top: "12px",
    });
  });

  test("orientation changes update baseline cleanly without false keyboard detection", () => {
    let state = createSoftKeyboardTrackerState({
      innerWidth: 390,
      innerHeight: 844,
      visualWidth: 390,
      visualHeight: 844,
      offsetTop: 0,
      scale: 1,
    });

    // Rotate portrait (390x844) -> landscape (844x390), even with textarea focused
    state = updateSoftKeyboardTrackerState(
      state,
      {
        innerWidth: 844,
        innerHeight: 390,
        visualWidth: 844,
        visualHeight: 390,
        offsetTop: 0,
        scale: 1,
      },
      { hasFocusedEditable: true },
    );
    expect(state.baselineWidth).toBe(844);
    expect(state.baselineHeight).toBe(390);
    expect(state.keyboardOpen).toBe(false);

    // Open keyboard in landscape (vv.height = 190, compression = 200 >= 120)
    state = updateSoftKeyboardTrackerState(
      state,
      {
        innerWidth: 844,
        innerHeight: 390,
        visualWidth: 844,
        visualHeight: 190,
        offsetTop: 0,
        scale: 1,
      },
      { hasFocusedEditable: true },
    );
    expect(state.keyboardOpen).toBe(true);
    expect(state.keyboardHeight).toBe(200);
    // Clamped to MIN_VIEWPORT_HEIGHT_PX = 240
    expect(getViewportOverlayStyle(state)).toEqual({
      height: "240px",
      "max-height": "240px",
      top: "0px",
    });

    // Dismiss keyboard in landscape while still focused
    state = updateSoftKeyboardTrackerState(
      state,
      {
        innerWidth: 844,
        innerHeight: 390,
        visualWidth: 844,
        visualHeight: 390,
        offsetTop: 0,
        scale: 1,
      },
      { hasFocusedEditable: true },
    );
    expect(state.keyboardOpen).toBe(false);

    // Rotate back landscape (844x390) -> portrait (390x844)
    state = updateSoftKeyboardTrackerState(state, {
      innerWidth: 390,
      innerHeight: 844,
      visualWidth: 390,
      visualHeight: 844,
      offsetTop: 0,
      scale: 1,
    });
    expect(state.baselineWidth).toBe(390);
    expect(state.baselineHeight).toBe(844);
    expect(state.keyboardOpen).toBe(false);
  });

  test("ignores pinch-zoom and re-baselines non-keyboard split-screen resizes", () => {
    let state = createSoftKeyboardTrackerState({
      innerWidth: 390,
      innerHeight: 844,
      visualWidth: 390,
      visualHeight: 844,
      offsetTop: 0,
      scale: 1,
    });

    // 2x pinch-zoom halves visualHeight to 422, but effective height (422 * 2 = 844) is uncompressed
    state = updateSoftKeyboardTrackerState(state, {
      innerWidth: 390,
      innerHeight: 844,
      visualWidth: 195,
      visualHeight: 422,
      offsetTop: 80,
      scale: 2,
    });
    expect(state.keyboardOpen).toBe(false);

    // Split-screen shrink while no input is focused re-baselines to 500
    state = updateSoftKeyboardTrackerState(
      state,
      {
        innerWidth: 390,
        innerHeight: 500,
        visualWidth: 390,
        visualHeight: 500,
        offsetTop: 0,
        scale: 1,
      },
      { hasFocusedEditable: false },
    );
    expect(state.baselineHeight).toBe(500);
    expect(state.keyboardOpen).toBe(false);
  });

  test("shouldShowMobileBottomTabBar handles editing, selection bars, reader/chat tabs, and orcaEnabled", () => {
    const base = {
      editing: false,
      orcaEnabled: true,
      showBlockSelectBar: false,
      showNativeSelectionBar: false,
      activeTab: "chat" as const,
      softKeyboardOpen: false,
    };

    expect(shouldShowMobileBottomTabBar(base)).toBe(true);
    expect(
      shouldShowMobileBottomTabBar({ ...base, softKeyboardOpen: true }),
    ).toBe(false);
    expect(
      shouldShowMobileBottomTabBar({
        ...base,
        activeTab: "reader",
        softKeyboardOpen: true,
      }),
    ).toBe(true);
    expect(shouldShowMobileBottomTabBar({ ...base, editing: true })).toBe(
      false,
    );
    expect(shouldShowMobileBottomTabBar({ ...base, orcaEnabled: false })).toBe(
      false,
    );
    expect(
      shouldShowMobileBottomTabBar({ ...base, showBlockSelectBar: true }),
    ).toBe(false);
    expect(
      shouldShowMobileBottomTabBar({ ...base, showNativeSelectionBar: true }),
    ).toBe(false);
  });

  test("isEditableElement accurately classifies editable inputs vs buttons/readonly", () => {
    expect(isEditableElement({ tagName: "TEXTAREA" })).toBe(true);
    expect(isEditableElement({ tagName: "textarea", readOnly: true })).toBe(
      false,
    );
    expect(isEditableElement({ tagName: "INPUT", type: "text" })).toBe(true);
    expect(isEditableElement({ tagName: "INPUT", type: "search" })).toBe(true);
    expect(isEditableElement({ tagName: "INPUT", type: "file" })).toBe(false);
    expect(isEditableElement({ tagName: "INPUT", type: "button" })).toBe(false);
    expect(isEditableElement({ tagName: "DIV", isContentEditable: true })).toBe(
      true,
    );
    expect(isEditableElement({ tagName: "BUTTON" })).toBe(false);
    expect(isEditableElement(null)).toBe(false);
  });

  test("subscribeSoftKeyboardViewport reacts to visualViewport resize/scroll, focus, orientation, and cleans up", () => {
    const winBus = new FakeEventBus();
    const vvBus = new FakeEventBus();
    const docBus = new FakeEventBus();

    const fakeTextarea = { tagName: "TEXTAREA" };
    const vvState = { width: 390, height: 844, offsetTop: 0, scale: 1 };
    const winState = { innerWidth: 390, innerHeight: 844 };
    const docState: { activeElement: unknown } = { activeElement: null };

    const visualViewport: VisualViewportLike = {
      get width() {
        return vvState.width;
      },
      get height() {
        return vvState.height;
      },
      get offsetTop() {
        return vvState.offsetTop;
      },
      get scale() {
        return vvState.scale;
      },
      addEventListener: vvBus.addEventListener,
      removeEventListener: vvBus.removeEventListener,
    };

    const win: WindowViewportLike = {
      get innerWidth() {
        return winState.innerWidth;
      },
      get innerHeight() {
        return winState.innerHeight;
      },
      visualViewport,
      addEventListener: winBus.addEventListener,
      removeEventListener: winBus.removeEventListener,
    };

    const doc: DocumentFocusLike = {
      get activeElement() {
        return docState.activeElement;
      },
      addEventListener: docBus.addEventListener,
      removeEventListener: docBus.removeEventListener,
    };

    const history: SoftKeyboardTrackerState[] = [];
    const unsubscribe = subscribeSoftKeyboardViewport(
      (next) => history.push(next),
      { win, doc },
    );

    expect(history).toHaveLength(1);
    expect(history[0]?.keyboardOpen).toBe(false);

    // Focus textarea without keyboard compression -> no duplicate emission, still closed
    docState.activeElement = fakeTextarea;
    docBus.emit("focusin");
    expect(history).toHaveLength(1);

    // Keyboard expands via visualViewport resize
    vvState.height = 510;
    vvBus.emit("resize");
    expect(history).toHaveLength(2);
    expect(history[1]?.keyboardOpen).toBe(true);
    expect(history[1]?.keyboardHeight).toBe(334);
    expect(history[1]?.viewportHeight).toBe(510);

    // Visual viewport scrolls while keyboard is open (iOS offsetTop shift)
    vvState.offsetTop = 24;
    vvBus.emit("scroll");
    expect(history).toHaveLength(3);
    expect(history[2]?.offsetTop).toBe(24);
    expect(history[2]?.keyboardOpen).toBe(true);

    // Keyboard dismissed by OS while textarea REMAINS activeElement
    vvState.height = 844;
    vvState.offsetTop = 0;
    vvBus.emit("resize");
    expect(docState.activeElement).toBe(fakeTextarea);
    expect(history).toHaveLength(4);
    expect(history[3]?.keyboardOpen).toBe(false);
    expect(history[3]?.keyboardHeight).toBe(0);

    // Rotate to landscape -> baseline resets cleanly, still closed
    winState.innerWidth = 844;
    winState.innerHeight = 390;
    vvState.width = 844;
    vvState.height = 390;
    winBus.emit("orientationchange");
    expect(history[history.length - 1]?.keyboardOpen).toBe(false);

    unsubscribe();
    expect(vvBus.listenerCount("resize")).toBe(0);
    expect(vvBus.listenerCount("scroll")).toBe(0);
    expect(winBus.listenerCount("resize")).toBe(0);
    expect(winBus.listenerCount("orientationchange")).toBe(0);
    expect(docBus.listenerCount("focusin")).toBe(0);
    expect(docBus.listenerCount("focusout")).toBe(0);
  });
});
