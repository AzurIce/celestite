import { createSignal } from "solid-js";
import type { AppVersions } from "@shared/ipc";

export default function App() {
  const [versions, setVersions] = createSignal<AppVersions | null>(null);
  const [pong, setPong] = createSignal<string>("");
  const [count, setCount] = createSignal(0);

  void window.celestite.getVersions().then(setVersions);

  const handlePing = async () => {
    const next = count() + 1;
    setCount(next);
    const reply = await window.celestite.ping(`hello #${next}`);
    setPong(reply);
  };

  return (
    <main class="shell">
      <header class="header">
        <h1>Celestite</h1>
        <p class="subtitle">Electron + SolidJS + NixOS skeleton</p>
      </header>

      <section class="panel">
        <div class="row">
          <button type="button" onClick={() => void handlePing()}>
            Test IPC Ping
          </button>
          <span class="reply">
            {pong() || "Click to verify main <-> renderer IPC"}
          </span>
        </div>

        <dl class="versions">
          <div>
            <dt>Electron</dt>
            <dd>{versions()?.electron ?? "..."}</dd>
          </div>
          <div>
            <dt>Chromium</dt>
            <dd>{versions()?.chrome ?? "..."}</dd>
          </div>
          <div>
            <dt>Node.js</dt>
            <dd>{versions()?.node ?? "..."}</dd>
          </div>
          <div>
            <dt>Platform</dt>
            <dd>{versions()?.platform ?? "..."}</dd>
          </div>
        </dl>
      </section>
    </main>
  );
}
