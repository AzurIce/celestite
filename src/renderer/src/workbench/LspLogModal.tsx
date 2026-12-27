import {
  createEffect,
  createMemo,
  createSignal,
  For,
  onSettled,
  Show,
} from "solid-js";
import type {
  LspLogEntry,
  LspServerCapabilities,
  LspServerConfig,
  LspServerStatus,
} from "@shared/lsp";
import { CloseIcon } from "../components/Icons";
import { getLspClient } from "../lsp/client";
import type { WorkspaceState } from "../store/workspace";

interface LspLogModalProps {
  workspace: WorkspaceState;
  initialServerId?: string | null;
  onOpenSettings: () => void;
  onClose: () => void;
}

interface CapabilityBadge {
  key: string;
  label: string;
  detail?: string;
  tooltip: string;
  enabled: boolean;
  /** True when required/expected by Celestite but not advertised by the server */
  missing?: boolean;
  /** True when Celestite's editor actively consumes this capability */
  activeInClient?: boolean;
}

const EXPECTED_NOTIST_CAPABILITIES: readonly {
  key:
    | "editorDecor"
    | "evalWidgets"
    | "evaluateDocument"
    | "inspectDocument"
    | "readPackageAsset"
    | "readVirtualDocument";
  label: string;
  purpose: string;
}[] = [
  {
    key: "editorDecor",
    label: "notist/editorDecor",
    purpose: "Live Preview syntax decorations & widget slot ranges",
  },
  {
    key: "evalWidgets",
    label: "notist/evalWidgets",
    purpose:
      "Live evaluation & rendering of #... Notist widgets (diagrams, math, components)",
  },
  {
    key: "evaluateDocument",
    label: "notist/evaluateDocument",
    purpose:
      "Full-document lossless Wire IR evaluation, headings, and component asset planning",
  },
  {
    key: "inspectDocument",
    label: "notist/inspectDocument",
    purpose: "On-demand AST, lowered IR, and evaluated Content IR inspection",
  },
  {
    key: "readPackageAsset",
    label: "notist/readPackageAsset",
    purpose:
      "PublishPlan-authorized serving of package Web Components, WASM, and assets",
  },
  {
    key: "readVirtualDocument",
    label: "notist/readVirtualDocument",
    purpose:
      "Read-only source lookup for notist-builtin:/// and notist-git:/// definitions",
  },
];

function formatTime(ts: number): string {
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  const ss = String(d.getSeconds()).padStart(2, "0");
  const ms = String(d.getMilliseconds()).padStart(3, "0");
  return `${hh}:${mm}:${ss}.${ms}`;
}

function formatTextSync(caps?: LspServerCapabilities): string {
  const sync = caps?.textDocumentSync;
  if (sync === undefined) return "Not advertised";
  if (typeof sync === "number") {
    return sync === 2
      ? "Incremental (2)"
      : sync === 1
        ? "Full (1)"
        : "None (0)";
  }
  const change = sync.change ?? 0;
  const base =
    change === 2 ? "Incremental (2)" : change === 1 ? "Full (1)" : "None (0)";
  const flags: string[] = [];
  if (sync.openClose) flags.push("openClose");
  if (sync.save) {
    const includeText =
      typeof sync.save === "object" && Boolean(sync.save.includeText);
    flags.push(includeText ? "save(text)" : "save");
  }
  return flags.length > 0 ? `${base} · ${flags.join(", ")}` : base;
}

const KNOWN_STANDARD_CAP_KEYS = new Set<string>([
  "positionEncoding",
  "textDocumentSync",
  "hoverProvider",
  "completionProvider",
  "signatureHelpProvider",
  "declarationProvider",
  "definitionProvider",
  "typeDefinitionProvider",
  "implementationProvider",
  "referencesProvider",
  "documentHighlightProvider",
  "documentSymbolProvider",
  "codeActionProvider",
  "codeLensProvider",
  "documentLinkProvider",
  "documentFormattingProvider",
  "documentRangeFormattingProvider",
  "renameProvider",
  "foldingRangeProvider",
  "selectionRangeProvider",
  "semanticTokensProvider",
  "inlayHintProvider",
  "diagnosticProvider",
  "workspaceSymbolProvider",
  "workspace",
  "experimental",
]);

function extractStandardCapabilities(
  caps?: LspServerCapabilities,
): CapabilityBadge[] {
  if (!caps) return [];
  const list: CapabilityBadge[] = [];

  const push = (
    key: string,
    label: string,
    method: string,
    activeInClient: boolean,
    detail?: string,
  ) => {
    list.push({
      key,
      label,
      detail,
      tooltip: `${method}${detail ? ` (${detail})` : ""}${activeInClient ? " · integrated in editor" : " · advertised by server"}`,
      enabled: true,
      activeInClient,
    });
  };

  if (caps.hoverProvider) {
    push("hover", "hover", "textDocument/hover", true);
  }
  if (caps.completionProvider) {
    const triggers = caps.completionProvider.triggerCharacters;
    const parts: string[] = [];
    if (triggers?.length) parts.push(triggers.join(" "));
    if (caps.completionProvider.resolveProvider) parts.push("resolve");
    push(
      "completion",
      "completion",
      "textDocument/completion",
      true,
      parts.length > 0 ? parts.join(" · ") : undefined,
    );
  }
  if (caps.definitionProvider) {
    push("definition", "definition", "textDocument/definition", true);
  }
  if (caps.documentSymbolProvider) {
    push(
      "documentSymbol",
      "documentSymbol",
      "textDocument/documentSymbol",
      true,
    );
  }
  if (caps.diagnosticProvider) {
    push("diagnostic", "diagnostic", "textDocument/diagnostic", false, "pull");
  }
  if (caps.signatureHelpProvider) {
    const triggers = Array.isArray(
      (caps.signatureHelpProvider as { triggerCharacters?: unknown })
        .triggerCharacters,
    )
      ? (
          caps.signatureHelpProvider as { triggerCharacters: string[] }
        ).triggerCharacters.join(" ")
      : undefined;
    push(
      "signatureHelp",
      "signatureHelp",
      "textDocument/signatureHelp",
      true,
      triggers || undefined,
    );
  }
  if (caps.declarationProvider) {
    push("declaration", "declaration", "textDocument/declaration", false);
  }
  if (caps.typeDefinitionProvider) {
    push(
      "typeDefinition",
      "typeDefinition",
      "textDocument/typeDefinition",
      false,
    );
  }
  if (caps.implementationProvider) {
    push(
      "implementation",
      "implementation",
      "textDocument/implementation",
      false,
    );
  }
  if (caps.referencesProvider) {
    push("references", "references", "textDocument/references", true);
  }
  if (caps.documentHighlightProvider) {
    push(
      "documentHighlight",
      "documentHighlight",
      "textDocument/documentHighlight",
      false,
    );
  }
  if (caps.codeActionProvider) {
    push("codeAction", "codeAction", "textDocument/codeAction", true);
  }
  if (caps.codeLensProvider) {
    push("codeLens", "codeLens", "textDocument/codeLens", false);
  }
  if (caps.documentLinkProvider) {
    push("documentLink", "documentLink", "textDocument/documentLink", false);
  }
  if (caps.documentFormattingProvider) {
    push("formatting", "formatting", "textDocument/formatting", false);
  }
  if (caps.documentRangeFormattingProvider) {
    push(
      "rangeFormatting",
      "rangeFormatting",
      "textDocument/rangeFormatting",
      false,
    );
  }
  if (caps.renameProvider) {
    const prepare =
      typeof caps.renameProvider === "object" &&
      Boolean(caps.renameProvider.prepareProvider);
    push(
      "rename",
      "rename",
      "textDocument/rename",
      true,
      prepare ? "prepare" : undefined,
    );
  }
  if (caps.foldingRangeProvider) {
    push("foldingRange", "foldingRange", "textDocument/foldingRange", false);
  }
  if (caps.selectionRangeProvider) {
    push(
      "selectionRange",
      "selectionRange",
      "textDocument/selectionRange",
      false,
    );
  }
  if (caps.inlayHintProvider) {
    push("inlayHint", "inlayHint", "textDocument/inlayHint", false);
  }
  if (caps.semanticTokensProvider) {
    const modes: string[] = [];
    if (caps.semanticTokensProvider.full) modes.push("full");
    if (caps.semanticTokensProvider.range) modes.push("range");
    push(
      "semanticTokens",
      "semanticTokens",
      "textDocument/semanticTokens",
      Boolean(caps.semanticTokensProvider.full),
      modes.length > 0 ? modes.join("/") : undefined,
    );
  }
  if (caps.workspaceSymbolProvider) {
    push("workspaceSymbol", "workspaceSymbol", "workspace/symbol", true);
  }
  if (caps.workspace && typeof caps.workspace === "object") {
    const wf = (
      caps.workspace as { workspaceFolders?: { supported?: boolean } }
    ).workspaceFolders;
    if (wf && wf.supported !== false) {
      push(
        "workspaceFolders",
        "workspaceFolders",
        "workspace/workspaceFolders",
        true,
      );
    }
  }

  // Catch any additional advertised `*Provider` capabilities dynamically
  for (const [k, v] of Object.entries(caps)) {
    if (KNOWN_STANDARD_CAP_KEYS.has(k) || !v) continue;
    if (k.endsWith("Provider")) {
      const short = k.slice(0, -"Provider".length);
      push(k, short, k, false);
    }
  }

  // Surface any client-integrated core LSP capabilities missing from the server
  const missingCore: readonly {
    key: string;
    label: string;
    method: string;
    present: boolean;
  }[] = [
    {
      key: "hover",
      label: "hover",
      method: "textDocument/hover",
      present: Boolean(caps.hoverProvider),
    },
    {
      key: "completion",
      label: "completion",
      method: "textDocument/completion",
      present: Boolean(caps.completionProvider),
    },
    {
      key: "definition",
      label: "definition",
      method: "textDocument/definition",
      present: Boolean(caps.definitionProvider),
    },
    {
      key: "documentSymbol",
      label: "documentSymbol",
      method: "textDocument/documentSymbol",
      present: Boolean(caps.documentSymbolProvider),
    },
  ];
  for (const item of missingCore) {
    if (!item.present) {
      list.push({
        key: `missing:${item.key}`,
        label: item.label,
        detail: "missing",
        tooltip: `${item.method} — not advertised by this server`,
        enabled: false,
        missing: true,
        activeInClient: false,
      });
    }
  }

  return list;
}

function summarizeCompactValue(val: unknown): string {
  if (typeof val === "string") return val;
  if (typeof val === "number" || typeof val === "boolean") return String(val);
  if (Array.isArray(val)) return `[${val.length}]`;
  if (val && typeof val === "object") {
    return `{${Object.keys(val as Record<string, unknown>).length}}`;
  }
  return "";
}

function extractCustomCapabilities(
  serverId: string,
  caps?: LspServerCapabilities,
): CapabilityBadge[] {
  const exp =
    caps?.experimental && typeof caps.experimental === "object"
      ? caps.experimental
      : undefined;
  const list: CapabilityBadge[] = [];
  const handledNotistKeys = new Set<string>();

  const rawNotist = exp?.notist;
  const notistRec =
    rawNotist && typeof rawNotist === "object" && !Array.isArray(rawNotist)
      ? (rawNotist as Record<string, unknown>)
      : undefined;

  // Always show expected Notist Live Preview capabilities for the `notist` server
  // so missing `notist/*` support on older binaries is immediately visible.
  if (serverId === "notist" || notistRec) {
    for (const expected of EXPECTED_NOTIST_CAPABILITIES) {
      handledNotistKeys.add(expected.key);
      const supported = Boolean(notistRec?.[expected.key]);
      list.push({
        key: `exp:notist:${expected.key}`,
        label: expected.label,
        detail: supported ? undefined : "missing",
        tooltip: supported
          ? `${expected.label} — ${expected.purpose} (supported)`
          : `${expected.label} — missing. Needed for: ${expected.purpose}`,
        enabled: supported,
        missing: !supported,
        activeInClient: supported,
      });
    }

    if (typeof notistRec?.protocolVersion === "number") {
      handledNotistKeys.add("protocolVersion");
      list.push({
        key: "exp:notist:protocolVersion",
        label: "notist/protocol",
        detail: `v${notistRec.protocolVersion}`,
        tooltip: `experimental.notist.protocolVersion = ${notistRec.protocolVersion}`,
        enabled: true,
        activeInClient: true,
      });
    }

    if (notistRec) {
      for (const [k, subVal] of Object.entries(notistRec)) {
        if (
          handledNotistKeys.has(k) ||
          subVal === null ||
          subVal === undefined
        ) {
          continue;
        }
        if (typeof subVal === "boolean") {
          list.push({
            key: `exp:notist:${k}`,
            label: `notist/${k}`,
            detail: subVal ? undefined : "off",
            tooltip: `notist/${k} (${subVal ? "supported" : "disabled"})`,
            enabled: subVal,
            activeInClient: subVal,
          });
        } else {
          const summary = summarizeCompactValue(subVal);
          list.push({
            key: `exp:notist:${k}`,
            label: `notist/${k}`,
            detail: summary || undefined,
            tooltip: `experimental.notist.${k} = ${JSON.stringify(subVal)}`,
            enabled: true,
            activeInClient: true,
          });
        }
      }
    }
  }

  if (!exp) return list;

  for (const [ns, val] of Object.entries(exp)) {
    if (ns === "notist" || val === null || val === undefined) continue;
    if (typeof val === "boolean") {
      list.push({
        key: `exp:${ns}`,
        label: ns,
        detail: val ? undefined : "off",
        tooltip: `experimental.${ns} = ${String(val)}`,
        enabled: val,
      });
      continue;
    }

    if (typeof val === "object" && !Array.isArray(val)) {
      const rec = val as Record<string, unknown>;
      const entries = Object.entries(rec);
      if (entries.length === 0) {
        list.push({
          key: `exp:${ns}`,
          label: ns,
          tooltip: `experimental.${ns} = {}`,
          enabled: true,
        });
        continue;
      }

      for (const [k, subVal] of entries) {
        if (k === "protocolVersion" && typeof subVal === "number") {
          list.push({
            key: `exp:${ns}:${k}`,
            label: `${ns}/protocol`,
            detail: `v${subVal}`,
            tooltip: `experimental.${ns}.protocolVersion = ${subVal}`,
            enabled: true,
          });
          continue;
        }
        if (typeof subVal === "boolean") {
          list.push({
            key: `exp:${ns}:${k}`,
            label: `${ns}/${k}`,
            detail: subVal ? undefined : "off",
            tooltip: `${ns}/${k} (${subVal ? "supported" : "disabled"})`,
            enabled: subVal,
          });
        } else if (subVal !== null && subVal !== undefined) {
          const summary = summarizeCompactValue(subVal);
          list.push({
            key: `exp:${ns}:${k}`,
            label: `${ns}/${k}`,
            detail: summary || undefined,
            tooltip: `experimental.${ns}.${k} = ${JSON.stringify(subVal)}`,
            enabled: true,
          });
        }
      }
      continue;
    }

    const summary = summarizeCompactValue(val);
    list.push({
      key: `exp:${ns}`,
      label: ns,
      detail: summary || undefined,
      tooltip: `experimental.${ns} = ${JSON.stringify(val)}`,
      enabled: true,
    });
  }

  return list;
}

function buildCommandLine(
  status: LspServerStatus | null,
  config: LspServerConfig | null,
): string {
  const bin = status?.resolvedCommand || status?.command || config?.command;
  if (!bin) return "";
  const args = status?.args ?? config?.args ?? [];
  return args.length > 0 ? `${bin} ${args.join(" ")}` : bin;
}

export function LspLogModal(props: LspLogModalProps) {
  const lspClient = getLspClient();
  const [filterServer, setFilterServer] = createSignal<string>(
    props.initialServerId ?? "all",
  );
  const [showRpc, setShowRpc] = createSignal(true);
  const [inspectorOpen, setInspectorOpen] = createSignal(true);
  const [showRawJson, setShowRawJson] = createSignal(false);
  const [copied, setCopied] = createSignal(false);
  const [copiedJson, setCopiedJson] = createSignal(false);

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

  const selectedServerConfig = createMemo<LspServerConfig | null>(() => {
    const id = filterServer();
    if (id === "all") return null;
    return servers().find((s) => s.id === id) ?? null;
  });

  const selectedServerStatus = createMemo<LspServerStatus | null>(() => {
    const id = filterServer();
    if (id === "all") return null;
    return lspClient.statuses()[id] ?? null;
  });

  const standardCaps = createMemo(() =>
    extractStandardCapabilities(selectedServerStatus()?.capabilities),
  );

  const supportedStandardCount = createMemo(
    () => standardCaps().filter((c) => c.enabled).length,
  );

  const customCaps = createMemo(() =>
    extractCustomCapabilities(
      filterServer(),
      selectedServerStatus()?.capabilities,
    ),
  );

  const missingNotistCaps = createMemo(() =>
    customCaps().filter((c) => c.missing && c.label.startsWith("notist/")),
  );

  const supportedCustomCount = createMemo(
    () => customCaps().filter((c) => c.enabled).length,
  );

  const rawHandshakeJson = createMemo(() => {
    const st = selectedServerStatus();
    if (!st?.capabilities) return "";
    return JSON.stringify(
      {
        ...(st.serverInfo ? { serverInfo: st.serverInfo } : {}),
        positionEncoding: st.positionEncoding ?? "utf-16",
        capabilities: st.capabilities,
      },
      null,
      2,
    );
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

  const copyRawJson = () => {
    const text = rawHandshakeJson();
    if (!text) return;
    void navigator.clipboard?.writeText(text).then(() => {
      setCopiedJson(true);
      window.setTimeout(() => setCopiedJson(false), 1200);
    });
  };

  const serverIdentity = () => {
    const st = selectedServerStatus();
    const cfg = selectedServerConfig();
    if (st?.serverInfo?.name) {
      return st.serverInfo.version
        ? `${st.serverInfo.name} v${st.serverInfo.version}`
        : st.serverInfo.name;
    }
    return st?.name ?? cfg?.name ?? filterServer();
  };

  const encodingMismatch = () => {
    const enc = selectedServerStatus()?.positionEncoding;
    return Boolean(enc && enc.toLowerCase() !== "utf-16");
  };

  return (
    <div
      class="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="LSP Inspector & Logs"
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
              onChange={(e) => {
                setFilterServer(e.currentTarget.value);
                setShowRawJson(false);
              }}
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

        {/* All-servers overview strip */}
        <Show when={filterServer() === "all" && servers().length > 0}>
          <div class="lsp-server-strip">
            <For each={servers()}>
              {(srv) => {
                const st = () => lspClient.statuses()[srv.id];
                const state = () => st()?.state ?? "idle";
                return (
                  <button
                    type="button"
                    class={{
                      "lsp-server-chip": true,
                      "is-disabled": !srv.enabled,
                    }}
                    title={`Inspect ${srv.name} (${state()})`}
                    onClick={() => {
                      setFilterServer(srv.id);
                      setInspectorOpen(true);
                      setShowRawJson(false);
                    }}
                  >
                    <span
                      class={{
                        "lsp-status-dot": true,
                        "is-ready": state() === "ready",
                        "is-starting": state() === "starting",
                        "is-unavailable": state() === "unavailable",
                        "is-error": state() === "error",
                      }}
                    />
                    <span class="lsp-server-chip-name">{srv.name}</span>
                    <Show when={state() === "ready" && st()?.positionEncoding}>
                      <span class="lsp-server-chip-meta">
                        {st()?.positionEncoding}
                      </span>
                    </Show>
                  </button>
                );
              }}
            </For>
          </div>
        </Show>

        {/* Per-server negotiated session & capabilities inspector */}
        <Show when={filterServer() !== "all"}>
          <div class="lsp-inspector">
            <div class="lsp-inspector-bar">
              <button
                type="button"
                class="lsp-inspector-toggle"
                aria-expanded={inspectorOpen() ? "true" : "false"}
                onClick={() => setInspectorOpen((v) => !v)}
              >
                <span class="lsp-inspector-chevron" aria-hidden="true">
                  {inspectorOpen() ? "▾" : "▸"}
                </span>
                <span class="lsp-inspector-heading">
                  Session & Capabilities
                </span>
                <Show when={selectedServerStatus()?.state === "ready"}>
                  <span class="lsp-inspector-summary">
                    {selectedServerStatus()?.positionEncoding ?? "utf-16"} ·{" "}
                    {supportedStandardCount()} LSP
                    <Show when={supportedCustomCount() > 0}>
                      {" "}
                      · {supportedCustomCount()} custom
                    </Show>
                    <Show when={missingNotistCaps().length > 0}>
                      {" "}
                      ·{" "}
                      <span class="lsp-inspector-summary-warn">
                        {missingNotistCaps().length} notist missing
                      </span>
                    </Show>
                  </span>
                </Show>
              </button>

              <Show when={inspectorOpen() && rawHandshakeJson()}>
                <div class="lsp-inspector-bar-actions">
                  <Show when={showRawJson()}>
                    <button
                      type="button"
                      class="lsp-mini-btn"
                      onClick={copyRawJson}
                    >
                      {copiedJson() ? "Copied JSON" : "Copy JSON"}
                    </button>
                  </Show>
                  <button
                    type="button"
                    class={{
                      "lsp-mini-btn": true,
                      "is-active": showRawJson(),
                    }}
                    onClick={() => setShowRawJson((v) => !v)}
                  >
                    Raw JSON
                  </button>
                </div>
              </Show>
            </div>

            <Show when={inspectorOpen()}>
              <div class="lsp-inspector-body">
                <div class="lsp-meta-grid">
                  <div class="lsp-meta-item">
                    <span class="lsp-meta-key">Server</span>
                    <span class="lsp-meta-val">
                      <span>{serverIdentity()}</span>
                      <Show when={selectedServerStatus()?.pid !== undefined}>
                        <span class="lsp-meta-sub">
                          PID {selectedServerStatus()?.pid}
                        </span>
                      </Show>
                      <Show
                        when={
                          selectedServerStatus()?.initDurationMs !== undefined
                        }
                      >
                        <span class="lsp-meta-sub">
                          {selectedServerStatus()?.initDurationMs}ms
                        </span>
                      </Show>
                    </span>
                  </div>

                  <Show when={selectedServerStatus()?.state === "ready"}>
                    <div class="lsp-meta-item">
                      <span class="lsp-meta-key">Encoding</span>
                      <span class="lsp-meta-val">
                        <span
                          class={{
                            "lsp-mono-val": true,
                            "is-warn": encodingMismatch(),
                          }}
                        >
                          {selectedServerStatus()?.positionEncoding ?? "utf-16"}
                        </span>
                        <span class="lsp-meta-sub">
                          {selectedServerStatus()?.positionEncodingExplicit
                            ? "negotiated"
                            : "default"}
                        </span>
                        <Show when={encodingMismatch()}>
                          <span
                            class="lsp-meta-warn"
                            title="Celestite sends and interprets UTF-16 code unit offsets"
                          >
                            client uses utf-16
                          </span>
                        </Show>
                      </span>
                    </div>

                    <div class="lsp-meta-item">
                      <span class="lsp-meta-key">Text Sync</span>
                      <span class="lsp-meta-val lsp-mono-val">
                        {formatTextSync(selectedServerStatus()?.capabilities)}
                      </span>
                    </div>
                  </Show>

                  <Show when={selectedServerConfig()}>
                    {(cfg) => (
                      <div class="lsp-meta-item">
                        <span class="lsp-meta-key">Scope</span>
                        <span class="lsp-meta-val lsp-mono-val">
                          {cfg()
                            .extensions.map((e) => `.${e}`)
                            .join(" ")}{" "}
                          <span class="lsp-meta-sub">({cfg().languageId})</span>
                        </span>
                      </div>
                    )}
                  </Show>

                  <Show
                    when={buildCommandLine(
                      selectedServerStatus(),
                      selectedServerConfig(),
                    )}
                  >
                    {(cmd) => (
                      <div class="lsp-meta-item is-wide">
                        <span class="lsp-meta-key">Command</span>
                        <span
                          class="lsp-meta-val lsp-mono-val is-truncate"
                          title={cmd()}
                        >
                          {cmd()}
                        </span>
                      </div>
                    )}
                  </Show>
                </div>

                <Show when={selectedServerStatus()?.message}>
                  {(msg) => (
                    <div
                      class={{
                        "lsp-inspector-notice": true,
                        "is-error": selectedServerStatus()?.state === "error",
                        "is-warn":
                          selectedServerStatus()?.state === "unavailable",
                      }}
                    >
                      {msg()}
                    </div>
                  )}
                </Show>

                <Show
                  when={selectedServerStatus()?.state === "ready"}
                  fallback={
                    <Show when={!selectedServerStatus()?.message}>
                      <div class="lsp-inspector-hint">
                        {selectedServerStatus()?.state === "starting"
                          ? "Initializing language server handshake…"
                          : "Server starts on demand when opening a matching file, or click Restart to inspect negotiated capabilities."}
                      </div>
                    </Show>
                  }
                >
                  <div class="lsp-caps-section">
                    <span class="lsp-meta-key">LSP Features</span>
                    <div class="lsp-caps-list">
                      <Show
                        when={standardCaps().length > 0}
                        fallback={
                          <span class="lsp-meta-sub">None advertised</span>
                        }
                      >
                        <For each={standardCaps()}>
                          {(cap) => (
                            <span
                              class={{
                                "lsp-cap-badge": true,
                                "is-integrated": Boolean(cap.activeInClient),
                                "is-missing-muted": Boolean(cap.missing),
                              }}
                              title={cap.tooltip}
                            >
                              <span>{cap.label}</span>
                              <Show when={cap.detail}>
                                <span class="lsp-cap-detail">{cap.detail}</span>
                              </Show>
                            </span>
                          )}
                        </For>
                      </Show>
                    </div>
                  </div>

                  <Show when={customCaps().length > 0}>
                    <div class="lsp-caps-section">
                      <span class="lsp-meta-key">
                        {filterServer() === "notist" ? "Notist" : "Extensions"}
                      </span>
                      <div class="lsp-caps-list">
                        <For each={customCaps()}>
                          {(cap) => (
                            <span
                              class={{
                                "lsp-cap-badge": true,
                                "is-custom": true,
                                "is-integrated": Boolean(cap.activeInClient),
                                "is-missing": Boolean(cap.missing),
                                "is-off": !cap.enabled && !cap.missing,
                              }}
                              title={cap.tooltip}
                            >
                              <span class="lsp-cap-mark" aria-hidden="true">
                                {cap.missing ? "✕" : cap.enabled ? "✓" : "–"}
                              </span>
                              <span>{cap.label}</span>
                              <Show when={cap.detail}>
                                <span class="lsp-cap-detail">{cap.detail}</span>
                              </Show>
                            </span>
                          )}
                        </For>
                      </div>
                    </div>
                  </Show>

                  <Show when={missingNotistCaps().length > 0}>
                    <div class="lsp-inspector-notice is-warn">
                      Notist Live Preview unavailable — this server binary does
                      not advertise{" "}
                      <code>
                        {missingNotistCaps()
                          .map((c) => c.label)
                          .join(", ")}
                      </code>
                      . Update <code>notist</code> CLI / flake input to enable
                      Notist Live Preview, or switch to the Markdown view.
                    </div>
                  </Show>

                  <Show when={showRawJson() && rawHandshakeJson()}>
                    <pre class="lsp-raw-json">{rawHandshakeJson()}</pre>
                  </Show>
                </Show>
              </div>
            </Show>
          </div>
        </Show>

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
