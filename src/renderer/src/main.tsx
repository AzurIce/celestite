/* @refresh reload */
import { createSignal, lazy, Loading, onSettled, Show } from "solid-js";
import { render } from "@solidjs/web";
import "katex/dist/katex.min.css";
import "./styles/tokens.css";
import "./styles/shell.css";
import { resolveShellMode } from "./mobile/mode";
import { initTransport, isAuthStatusError } from "./transport";

const DesktopApp = lazy(() => import("./App"));
const MobileReaderApp = lazy(() => import("./mobile/MobileReaderApp"));
const WebLoginView = lazy(() =>
  import("./mobile/MobileLoginView").then((m) => ({
    default: m.MobileLoginView,
  })),
);

const transport = initTransport();

if (
  transport.capabilities.mode === "web" &&
  typeof navigator !== "undefined" &&
  "serviceWorker" in navigator
) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("/sw.js").catch(() => {
      // Ignore SW registration failures (e.g. non-HTTPS non-localhost contexts)
    });
  });
}

function RootShell() {
  const mode = resolveShellMode({
    transportMode: transport.capabilities.mode,
    search: window.location.search,
    matchesMobileWidth: window.matchMedia("(max-width: 768px)").matches,
  });

  const needsInitialWebCaps =
    mode !== "reader" && transport.capabilities.mode === "web";
  const [webBootReady, setWebBootReady] = createSignal(!needsInitialWebCaps);
  const [webAuthRequired, setWebAuthRequired] = createSignal(false);

  const bootWideWeb = () => {
    setWebAuthRequired(false);
    setWebBootReady(false);
    void (
      transport.refreshCapabilities?.() ??
      Promise.resolve(transport.capabilities)
    )
      .then(() => {
        setWebBootReady(true);
      })
      .catch((err) => {
        if (isAuthStatusError(err)) {
          setWebAuthRequired(true);
        } else {
          setWebBootReady(true);
        }
      });
  };

  onSettled(() => {
    if (needsInitialWebCaps) {
      bootWideWeb();
    }
    const unsubAuth =
      mode !== "reader" && transport.onAuthRequired
        ? transport.onAuthRequired(() => {
            if (transport.capabilities.mode === "web") {
              setWebAuthRequired(true);
            }
          })
        : undefined;
    return () => {
      unsubAuth?.();
    };
  });

  const loadingFallback = (
    <div
      style={{
        height: "100%",
        display: "grid",
        "place-items": "center",
        color: "var(--text-muted)",
        "font-size": "13px",
      }}
    >
      Loading Celestite…
    </div>
  );

  return (
    <Loading fallback={loadingFallback}>
      <Show
        when={mode === "reader"}
        fallback={
          <Show
            when={!webAuthRequired()}
            fallback={<WebLoginView onAuthenticated={() => bootWideWeb()} />}
          >
            <Show when={webBootReady()} fallback={loadingFallback}>
              <DesktopApp />
            </Show>
          </Show>
        }
      >
        <MobileReaderApp />
      </Show>
    </Loading>
  );
}

render(() => <RootShell />, document.getElementById("root")!);
