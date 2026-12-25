import { createSignal, onSettled, Show } from "solid-js";
import type {
  RemoteAuthMode,
  RemoteConnectionTestResult,
  RemoteVaultProfile,
  SaveRemoteVaultInput,
} from "@shared/ipc";
import { CloseIcon, RemoteServerIcon } from "../components/Icons";
import { getElectronHostApi } from "../transport";

export interface RemoteVaultModalProps {
  initialVault?: RemoteVaultProfile | null;
  onConnected: (vault: RemoteVaultProfile) => Promise<void> | void;
  onRemove?: (vaultId: string) => Promise<void> | void;
  onClose: () => void;
}

const AUTH_MODE_OPTIONS: ReadonlyArray<{
  value: RemoteAuthMode;
  label: string;
  hint: string;
}> = [
  {
    value: "token",
    label: "Token",
    hint: "Bearer access token stored in OS keychain (safeStorage)",
  },
  {
    value: "trusted-proxy",
    label: "Tailscale",
    hint: "Zero-login via Tailscale Serve / trusted proxy identity header",
  },
  {
    value: "none",
    label: "None",
    hint: "No authentication (only for loopback or private trusted tunnels)",
  },
];

export function RemoteVaultModal(props: RemoteVaultModalProps) {
  const existing = props.initialVault ?? null;
  const [serverUrl, setServerUrl] = createSignal(existing?.serverUrl ?? "");
  const [authMode, setAuthMode] = createSignal<RemoteAuthMode>(
    existing?.authMode ?? "token",
  );
  const [token, setToken] = createSignal("");
  const [displayName, setDisplayName] = createSignal(existing?.name ?? "");

  const [testing, setTesting] = createSignal(false);
  const [connecting, setConnecting] = createSignal(false);
  const [testResult, setTestResult] =
    createSignal<RemoteConnectionTestResult | null>(null);
  const [errorMessage, setErrorMessage] = createSignal<string | null>(null);

  onSettled(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        props.onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  });

  const currentAuthHint = () =>
    AUTH_MODE_OPTIONS.find((opt) => opt.value === authMode())?.hint ?? "";

  const handleTestConnection = async () => {
    const remoteApi = getElectronHostApi()?.remote;
    if (!remoteApi) {
      setErrorMessage("Remote vault API is only available in desktop mode.");
      return;
    }
    const rawUrl = serverUrl().trim();
    if (!rawUrl) {
      setErrorMessage("Enter a server URL (e.g. http://100.94.77.25:4711)");
      return;
    }
    setErrorMessage(null);
    setTesting(true);
    try {
      const res = await remoteApi.testConnection({
        serverUrl: rawUrl,
        authMode: authMode(),
        ...(token().trim() ? { token: token().trim() } : {}),
        ...(existing ? { vaultId: existing.id } : {}),
      });
      setTestResult(res);
      if (res.ok) {
        if (!displayName().trim() && res.vaultName) {
          setDisplayName(res.vaultName);
        }
      } else {
        setErrorMessage(res.error || "Could not reach remote server");
      }
    } catch (err) {
      setTestResult(null);
      setErrorMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setTesting(false);
    }
  };

  const handleSubmit = async (e: Event) => {
    e.preventDefault();
    if (connecting()) return;
    const remoteApi = getElectronHostApi()?.remote;
    if (!remoteApi) {
      setErrorMessage("Remote vault API is only available in desktop mode.");
      return;
    }
    const rawUrl = serverUrl().trim();
    if (!rawUrl) {
      setErrorMessage("Server URL is required");
      return;
    }
    if (authMode() === "token" && !token().trim() && !existing?.hasToken) {
      setErrorMessage("Enter an access token or switch auth mode");
      return;
    }

    setErrorMessage(null);
    setConnecting(true);
    try {
      const input: SaveRemoteVaultInput = {
        ...(existing ? { id: existing.id } : {}),
        serverUrl: rawUrl,
        authMode: authMode(),
        ...(displayName().trim() ? { name: displayName().trim() } : {}),
        ...(authMode() === "token" && token().trim()
          ? { token: token().trim() }
          : {}),
      };
      const saved = await remoteApi.saveVault(input);
      await props.onConnected(saved);
      props.onClose();
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setConnecting(false);
    }
  };

  const capabilityPills = () => {
    const caps = testResult()?.capabilities;
    if (!caps) return [];
    const pills: Array<{ label: string; tone?: "rw" | "ro" }> = [
      caps.write
        ? { label: "Read / Write", tone: "rw" }
        : { label: "Read-only", tone: "ro" },
    ];
    if (caps.notistRender || caps.lspFull) {
      pills.push({ label: caps.lspFull ? "Full LSP" : "Notist" });
    }
    if (caps.git) pills.push({ label: "Git" });
    if (caps.orca) pills.push({ label: "Orca" });
    if (caps.terminal) pills.push({ label: "Terminal" });
    return pills;
  };

  return (
    <div
      class="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={existing ? "Edit remote vault" : "Connect remote vault"}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) props.onClose();
      }}
    >
      <div class="remote-modal">
        <div class="remote-modal-header">
          <div class="remote-modal-title-group">
            <RemoteServerIcon size={15} />
            <h2 class="remote-modal-title">
              {existing ? "Edit Remote Vault" : "Connect Remote Vault"}
            </h2>
          </div>
          <button
            type="button"
            class="icon-btn"
            aria-label="Close"
            onClick={() => props.onClose()}
          >
            <CloseIcon size={14} />
          </button>
        </div>

        <form class="remote-modal-body" onSubmit={(e) => void handleSubmit(e)}>
          <div class="remote-field">
            <label class="remote-field-label" for="remote-vault-url">
              Server URL
            </label>
            <input
              id="remote-vault-url"
              type="text"
              class="remote-text-input is-mono"
              placeholder="http://100.94.77.25:4711 or https://notes.ts.net"
              value={serverUrl()}
              onInput={(e) => {
                setServerUrl(e.currentTarget.value);
                setTestResult(null);
              }}
              autofocus
              required
            />
          </div>

          <div class="remote-field">
            <span class="remote-field-label">Authentication</span>
            <div class="remote-auth-segmented" role="radiogroup">
              {AUTH_MODE_OPTIONS.map((opt) => (
                <button
                  type="button"
                  role="radio"
                  aria-checked={authMode() === opt.value ? "true" : "false"}
                  class={{
                    "remote-auth-option": true,
                    "is-active": authMode() === opt.value,
                  }}
                  onClick={() => {
                    setAuthMode(opt.value);
                    setErrorMessage(null);
                  }}
                >
                  {opt.label}
                </button>
              ))}
            </div>
            <p class="remote-field-hint">{currentAuthHint()}</p>
          </div>

          <Show when={authMode() === "token"}>
            <div class="remote-field">
              <label class="remote-field-label" for="remote-vault-token">
                Access Token
              </label>
              <input
                id="remote-vault-token"
                type="password"
                class="remote-text-input is-mono"
                autocomplete="off"
                placeholder={
                  existing?.hasToken
                    ? "Saved in keychain — leave blank to keep"
                    : "Paste server access token"
                }
                value={token()}
                onInput={(e) => setToken(e.currentTarget.value)}
              />
            </div>
          </Show>

          <div class="remote-field">
            <label class="remote-field-label" for="remote-vault-name">
              Display Name <span class="remote-field-optional">(optional)</span>
            </label>
            <input
              id="remote-vault-name"
              type="text"
              class="remote-text-input"
              placeholder="Auto-detected from remote vault"
              value={displayName()}
              onInput={(e) => setDisplayName(e.currentTarget.value)}
            />
          </div>

          <div class="remote-probe-row">
            <button
              type="button"
              class="subtle-btn remote-test-btn"
              disabled={testing() || !serverUrl().trim()}
              onClick={() => void handleTestConnection()}
            >
              {testing() ? "Testing…" : "Test connection"}
            </button>

            <Show when={testResult()?.ok}>
              <div class="remote-probe-summary">
                <span class="remote-probe-vault">
                  {testResult()!.vaultName}
                </span>
                <Show when={testResult()!.latencyMs !== undefined}>
                  <span class="remote-probe-latency">
                    {testResult()!.latencyMs} ms
                  </span>
                </Show>
              </div>
            </Show>
          </div>

          <Show when={testResult()?.ok && capabilityPills().length > 0}>
            <div class="remote-cap-pills" aria-label="Detected capabilities">
              {capabilityPills().map((pill) => (
                <span
                  class={{
                    "remote-cap-pill": true,
                    "is-rw": pill.tone === "rw",
                    "is-ro": pill.tone === "ro",
                  }}
                >
                  {pill.label}
                </span>
              ))}
            </div>
          </Show>

          <Show when={errorMessage()}>
            {(msg) => (
              <p class="remote-modal-error" role="alert">
                {msg()}
              </p>
            )}
          </Show>

          <div class="remote-modal-footer">
            <div>
              <Show when={existing && props.onRemove}>
                <button
                  type="button"
                  class="subtle-btn remote-remove-btn"
                  disabled={connecting()}
                  onClick={() => {
                    if (existing && props.onRemove) {
                      void Promise.resolve(props.onRemove(existing.id)).then(
                        () => props.onClose(),
                      );
                    }
                  }}
                >
                  Remove
                </button>
              </Show>
            </div>
            <div class="remote-modal-actions">
              <button
                type="button"
                class="subtle-btn"
                disabled={connecting()}
                onClick={() => props.onClose()}
              >
                Cancel
              </button>
              <button
                type="submit"
                class="subtle-btn remote-primary-btn"
                disabled={connecting() || !serverUrl().trim()}
              >
                {connecting() ? "Connecting…" : "Connect"}
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
}
