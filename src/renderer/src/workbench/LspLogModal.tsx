import {
  createEffect,
  createMemo,
  createSignal,
  For,
  onSettled,
  Show,
} from "solid-js";
import type { LspLogEntry } from "@shared/lsp";
import { CloseIcon } from "../components/Icons";
import { getLspClient } from "../lsp/client";
import type { WorkspaceState } from "../store/workspace";

interface LspLogModalProps {
  workspace: WorkspaceState;
  initialServerId?: string | null;
  onOpenSettings: () => void;
  onClose: () => void;
}

function formatTime(ts: number): string {
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  const ss = String(d.getSeconds()).padStart(2, "0");
  const ms = String(d.getMilliseconds()).padStart(3, "0");
  return `${hh}:${mm}:${ss}.${ms}`;
}

export function LspLogModal(props: LspLogModalProps) {
  const lspClient = getLspClient();
  const [filterServer, setFilterServer] = createSignal<string>(
    props.initialServerId ?? "all",
  );
  const [showRpc, setShowRpc] = createSignal(true);
  const [copied, setCopied] = createSignal(false);

  let scrollEl: HTMLDivElement | undefined;

  onSettled(() => {
    void lspClient.loadLogs();
    void lspClient.refreshStatuses();
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        props.onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  });

  const servers = createMemo(() =>
    lspClient.getAllServers(props.workspace.settings()),
  );

  const selectedServerStatus = createMemo(() => {
    const id = filterServer();
    if (id === "all") return null;
    return lspClient.statuses()[id] ?? null;
  });

  const filteredLogs = createMemo<LspLogEntry[]>(() => {
    const serverFilter = filterServer();
    const includeRpc = showRpc();
    return lspClient.logs().filter((entry) => {
      if (!includeRpc && entry.level === "rpc") return false;
      if (serverFilter === "all") return true;
      return entry.serverId === serverFilter || entry.serverId === "system";
    });
  });

  createEffect(
    () => filteredLogs().length,
    () => {
      if (scrollEl) {
        scrollEl.scrollTop = scrollEl.scrollHeight;
      }
    },
  );

  const copyLogs = () => {
    const text = filteredLogs()
      .map(
        (e) =>
          `${formatTime(e.timestamp)} [${e.serverId}] [${e.level.toUpperCase()}] ${e.message}`,
      )
      .join("\n");
    void navigator.clipboard?.writeText(text).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1200);
    });
  };

  return (
    <div
      class="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="LSP Logs"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) props.onClose();
      }}
    >
      <div class="lsp-log-window">
        <div class="lsp-log-header">
          <div class="lsp-log-title-group">
            <h2 class="settings-heading">LSP Output</h2>
            <select
              class="lsp-log-select"
              aria-label="Filter by language server"
              value={filterServer()}
              onChange={(e) => setFilterServer(e.currentTarget.value)}
            >
              <option value="all">All servers</option>
              <For each={servers()}>
                {(srv) => <option value={srv.id}>{srv.name}</option>}
              </For>
            </select>
            <Show when={selectedServerStatus()}>
              {(st) => (
                <span class="lsp-log-status-pill" title={st().message ?? ""}>
                  <span
                    class={{
                      "lsp-status-dot": true,
                      "is-ready": st().state === "ready",
                      "is-starting": st().state === "starting",
                      "is-unavailable": st().state === "unavailable",
                      "is-error": st().state === "error",
                    }}
                  />
                  <span>{st().state}</span>
                </span>
              )}
            </Show>
          </div>

          <div class="lsp-log-actions">
            <label class="lsp-log-checkbox">
              <input
                type="checkbox"
                checked={showRpc()}
                onChange={(e) => setShowRpc(e.currentTarget.checked)}
              />
              <span>RPC trace</span>
            </label>

            <Show when={filterServer() !== "all"}>
              <button
                type="button"
                class="lsp-mini-btn"
                onClick={() => void lspClient.restartServer(filterServer())}
              >
                Restart
              </button>
            </Show>

            <button
              type="button"
              class="lsp-mini-btn"
              onClick={() => {
                props.onClose();
                props.onOpenSettings();
              }}
            >
              Configure
            </button>

            <button type="button" class="lsp-mini-btn" onClick={copyLogs}>
              {copied() ? "Copied" : "Copy"}
            </button>

            <button
              type="button"
              class="lsp-mini-btn"
              onClick={() =>
                void lspClient.clearLogs(
                  filterServer() === "all" ? undefined : filterServer(),
                )
              }
            >
              Clear
            </button>

            <button
              type="button"
              class="icon-btn"
              aria-label="Close LSP logs"
              onClick={() => props.onClose()}
            >
              <CloseIcon size={13} />
            </button>
          </div>
        </div>

        <div
          ref={(el) => {
            scrollEl = el;
          }}
          class="lsp-log-body"
        >
          <Show
            when={filteredLogs().length > 0}
            fallback={
              <div class="lsp-log-empty">
                No LSP log entries yet. Open a supported file or click Restart
                to inspect startup, direnv, stderr, and RPC traffic.
              </div>
            }
          >
            <For each={filteredLogs()}>
              {(entry) => (
                <div
                  class={{
                    "lsp-log-line": true,
                    [`is-${entry.level}`]: true,
                  }}
                >
                  <span class="lsp-log-time">
                    {formatTime(entry.timestamp)}
                  </span>
                  <span class="lsp-log-srv">{entry.serverId}</span>
                  <span class="lsp-log-lvl">{entry.level}</span>
                  <span class="lsp-log-msg">{entry.message}</span>
                </div>
              )}
            </For>
          </Show>
        </div>
      </div>
    </div>
  );
}
