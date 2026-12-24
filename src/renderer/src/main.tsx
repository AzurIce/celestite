/* @refresh reload */
import { lazy, Loading, Show } from "solid-js";
import { render } from "@solidjs/web";
import "katex/dist/katex.min.css";
import "./styles/tokens.css";
import "./styles/shell.css";
import { resolveShellMode } from "./mobile/mode";
import { initTransport } from "./transport";

const DesktopApp = lazy(() => import("./App"));
const MobileReaderApp = lazy(() => import("./mobile/MobileReaderApp"));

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

  return (
    <Loading
      fallback={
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
      }
    >
      <Show when={mode === "reader"} fallback={<DesktopApp />}>
        <MobileReaderApp />
      </Show>
    </Loading>
  );
}

render(() => <RootShell />, document.getElementById("root")!);
