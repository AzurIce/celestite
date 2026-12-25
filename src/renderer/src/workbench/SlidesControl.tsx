import { createEffect, createSignal, onSettled, Show } from "solid-js";
import type { SlidesState } from "@shared/ipc";
import { isSlideDocument } from "@shared/languages";
import { activeTransport, transportCapabilities } from "../transport";

export function SlidesControl(props: { path?: string }) {
  const slidesEnabled = () => transportCapabilities().slides;
  const [state, setState] = createSignal<SlidesState>({ status: "idle" });
  const [visible, setVisible] = createSignal(false);
  const [reason, setReason] = createSignal<string | null>(
    "Checking notist slide dev…",
  );
  const active = () => state().status !== "idle";
  let generation = 0;
  async function checkTool() {
    if (!slidesEnabled() || active() || !isSlideDocument(props.path ?? ""))
      return;
    const current = ++generation;
    const message = await activeTransport()
      .slidesUnavailable()
      .catch(() => "Could not check notist slide dev.");
    if (current === generation) setReason(message);
  }
  createEffect(
    () => (slidesEnabled() && !active() ? props.path : undefined),
    () => {
      void checkTool();
    },
  );
  let toggle: HTMLButtonElement | undefined;
  createEffect(
    () => ({ t: activeTransport(), enabled: slidesEnabled() }),
    ({ t, enabled }) => {
      if (!enabled) {
        setState({ status: "idle" });
        return;
      }
      const unsubscribe = t.onSlidesState(setState);
      return () => {
        unsubscribe();
      };
    },
  );
  onSettled(() => {
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape" && visible()) {
        event.stopPropagation();
        if (toggle?.parentElement?.contains(document.activeElement))
          toggle.focus();
        setVisible(false);
      }
    };
    window.addEventListener("keydown", escape, true);
    return () => {
      window.removeEventListener("keydown", escape, true);
    };
  });
  const label = () =>
    state().status === "starting"
      ? "Cancel Slides startup"
      : active()
        ? "Stop Slides preview"
        : "Start Slides preview";
  const path = () => {
    const s = state();
    return s.status === "idle" ? props.path : s.path;
  };
  const url = () => {
    const s = state();
    return s.status === "running" ? s.url : undefined;
  };
  const error = () => {
    const s = state();
    return s.status !== "starting" && s.error;
  };
  return (
    <Show
      when={slidesEnabled() && (active() || isSlideDocument(props.path ?? ""))}
    >
      <div
        class="slides-control"
        onMouseEnter={() => {
          setVisible(true);
          void checkTool();
        }}
        onMouseLeave={() => setVisible(false)}
        onFocusIn={() => setVisible(true)}
        onFocusOut={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null))
            setVisible(false);
        }}
      >
        <button
          type="button"
          disabled={!active() && !!reason()}
          title={(!active() && reason()) || undefined}
          ref={toggle}
          class="slides-toggle"
          data-status={error() ? "error" : state().status}
          aria-label={label()}
          aria-expanded={visible() ? "true" : "false"}
          onClick={() =>
            active()
              ? void activeTransport().stopSlides()
              : void activeTransport().startSlides(props.path!)
          }
        >
          <svg
            width="16"
            height="16"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="1.7"
            stroke-linecap="round"
            stroke-linejoin="round"
            aria-hidden="true"
          >
            <Show
              when={active()}
              fallback={
                <>
                  <path d="M2 4h20M4 4v12h16V4M12 16v5m-4 0h8" />
                  <path d="M10 7.5v5l4-2.5z" fill="currentColor" />
                </>
              }
            >
              <rect
                x="5"
                y="5"
                width="14"
                height="14"
                rx="2"
                fill="currentColor"
                stroke="none"
              />
            </Show>
          </svg>
        </button>
        <Show when={visible()}>
          <div class="slides-popup">
            <div role="group" aria-label="Slides preview">
              <strong>
                {url()
                  ? "Slides preview"
                  : state().status === "starting"
                    ? "Starting Slides…"
                    : label()}
              </strong>
              <span>{path()}</span>
              <Show when={url()} keyed>
                {(href) => (
                  <a
                    href={href}
                    draggable={false}
                    onAuxClick={(e) => e.preventDefault()}
                    onClick={(e) => {
                      e.preventDefault();
                      void activeTransport().openSlides();
                    }}
                  >
                    {href}
                  </a>
                )}
              </Show>
              <Show when={!active() && !error() && !reason()}>
                Uses the saved file
              </Show>
              <Show when={!active() && reason()}>
                <span>{reason()}</span>
              </Show>
              <Show when={error()}>
                <span role="alert">{error()}</span>
              </Show>
            </div>
          </div>
        </Show>
      </div>
    </Show>
  );
}
