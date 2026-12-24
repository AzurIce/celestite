import { createSignal, Show } from "solid-js";
import { getTransport } from "../transport";
import type { AuthStatusInfo } from "../transport/types";

export interface MobileLoginViewProps {
  authStatus?: AuthStatusInfo | null;
  onAuthenticated: () => void;
}

export function MobileLoginView(props: MobileLoginViewProps) {
  const [token, setToken] = createSignal("");
  const [submitting, setSubmitting] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);

  const authMode = () => props.authStatus?.mode ?? "token";
  const portalUrl = () => props.authStatus?.authPortalUrl ?? "";

  const placeholder = () =>
    authMode() === "jwks" ? "粘贴 JWT 访问令牌" : "输入访问口令";

  const handleSubmit = async (e: Event) => {
    e.preventDefault();
    const raw = token().trim();
    if (!raw || submitting()) return;
    setError(null);
    setSubmitting(true);
    try {
      const auth = getTransport().auth;
      if (!auth) {
        setError("当前传输模式不支持口令登录");
        return;
      }
      const res = await auth.loginWithToken(raw);
      if (res.ok) {
        setToken("");
        props.onAuthenticated();
        return;
      }
      setError(res.error || "口令无效，请重试");
    } catch {
      setError("网络连接失败，请检查服务是否在线");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div class="mobile-login-screen">
      <div class="mobile-login-card">
        <div class="mobile-login-mark" aria-hidden="true">
          C
        </div>
        <h1 class="mobile-login-title">Celestite</h1>
        <p class="mobile-login-subtitle">输入访问口令以阅读当前 Vault</p>

        <form class="mobile-login-form" onSubmit={handleSubmit}>
          <label class="mobile-sr-only" for="mobile-login-token">
            访问口令
          </label>
          <input
            id="mobile-login-token"
            class="mobile-login-input"
            type="password"
            autocomplete="current-password"
            placeholder={placeholder()}
            value={token()}
            onInput={(e) => setToken(e.currentTarget.value)}
            required
            autofocus
          />
          <button
            type="submit"
            class="mobile-login-submit"
            disabled={submitting() || !token().trim()}
          >
            {submitting() ? "验证中…" : "进入阅读器"}
          </button>
          <Show when={error()}>
            {(msg) => (
              <p class="mobile-login-error" role="alert">
                {msg()}
              </p>
            )}
          </Show>
        </form>

        <Show when={portalUrl()}>
          {(url) => (
            <a class="mobile-login-portal" href={url()} rel="noopener">
              前往统一认证页登录
            </a>
          )}
        </Show>
      </div>
    </div>
  );
}
