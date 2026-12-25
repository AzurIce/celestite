import { createEffect, createMemo, createSignal, For, Show } from "solid-js";
import { languageForFile } from "../../../shared/languages";
import { CheckIcon, CopyIcon } from "../components/Icons";
import { getTransport, isAuthStatusError } from "../transport";

export interface MobileCodeViewerProps {
  relPath: string;
  refreshTick: number;
  targetLine?: number | null;
  onAuthRequired: () => void;
  onHostRef?: (el: HTMLDivElement) => void;
  onContentRendered?: () => void;
}

const MAX_DISPLAY_CHARS = 512_000;

export function MobileCodeViewer(props: MobileCodeViewerProps) {
  let scrollEl: HTMLDivElement | undefined;
  const [content, setContent] = createSignal<string | null>(null);
  const [loading, setLoading] = createSignal(true);
  const [error, setError] = createSignal<string | null>(null);
  const [wrap, setWrap] = createSignal(false);
  const [copied, setCopied] = createSignal(false);
  const [truncated, setTruncated] = createSignal(false);

  let reqSeq = 0;

  createEffect(
    () => ({ relPath: props.relPath, tick: props.refreshTick }),
    ({ relPath }) => {
      const seq = ++reqSeq;
      setLoading(true);
      setError(null);
      setTruncated(false);

      void getTransport()
        .readFile(relPath)
        .then((text) => {
          if (seq !== reqSeq) return;
          if (text.length > MAX_DISPLAY_CHARS) {
            setContent(text.slice(0, MAX_DISPLAY_CHARS));
            setTruncated(true);
          } else {
            setContent(text);
          }
          setLoading(false);
          queueMicrotask(() => props.onContentRendered?.());
        })
        .catch((err) => {
          if (seq !== reqSeq) return;
          if (isAuthStatusError(err)) {
            props.onAuthRequired();
            return;
          }
          setError(err instanceof Error ? err.message : "无法读取文件内容");
          setLoading(false);
          queueMicrotask(() => props.onContentRendered?.());
        });
    },
  );

  const lines = createMemo(() => {
    const raw = content();
    if (raw === null) return [];
    return raw.split(/\r?\n/);
  });

  const languageLabel = createMemo(() => {
    const lang = languageForFile(props.relPath, content() ?? "");
    return lang ? lang.replace(/_/g, " ") : "plain text";
  });

  createEffect(
    () => ({ line: props.targetLine, ready: !loading() }),
    ({ line, ready }) => {
      if (!ready || !line || line < 1 || !scrollEl) return;
      const row = scrollEl.querySelector<HTMLElement>(
        `[data-code-line="${line}"]`,
      );
      row?.scrollIntoView({ behavior: "smooth", block: "center" });
    },
  );

  const handleCopy = () => {
    const text = content();
    if (text === null) return;
    void navigator.clipboard?.writeText(text).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1_600);
    });
  };

  return (
    <div class="mobile-code-viewer">
      <div class="mobile-code-toolbar">
        <div class="mobile-code-meta">
          <span class="mobile-code-lang">{languageLabel()}</span>
          <Show when={!loading() && content() !== null}>
            <span class="mobile-code-lines">{lines().length} 行</span>
          </Show>
        </div>
        <div class="mobile-code-actions">
          <button
            type="button"
            class={{ "mobile-chip-btn": true, "is-active": wrap() }}
            onClick={() => setWrap((prev) => !prev)}
          >
            折行
          </button>
          <button
            type="button"
            class={{ "mobile-chip-btn": true, "is-copied": copied() }}
            disabled={content() === null}
            onClick={handleCopy}
          >
            <Show when={copied()} fallback={<CopyIcon size={12} />}>
              <CheckIcon size={12} />
            </Show>
            <span>{copied() ? "已复制" : "复制"}</span>
          </button>
        </div>
      </div>

      <Show when={loading()}>
        <div class="mobile-reader-status">正在读取文件…</div>
      </Show>

      <Show when={!loading() && error()}>
        {(msg) => (
          <div class="mobile-reader-error">
            <p class="mobile-reader-error-title">无法显示文件</p>
            <p class="mobile-reader-error-detail">{msg()}</p>
          </div>
        )}
      </Show>

      <Show when={!loading() && !error() && content() !== null}>
        <div
          ref={(el) => {
            scrollEl = el;
            props.onHostRef?.(el);
          }}
          class={{ "mobile-code-body": true, "is-wrap": wrap() }}
        >
          <table class="mobile-code-table">
            <tbody>
              <For each={lines()}>
                {(line, idx) => {
                  const lineNo = () => idx() + 1;
                  return (
                    <tr
                      class={{
                        "mobile-code-row": true,
                        "is-highlighted": props.targetLine === lineNo(),
                      }}
                      data-code-line={lineNo()}
                    >
                      <td class="mobile-code-ln" aria-hidden="true">
                        {lineNo()}
                      </td>
                      <td class="mobile-code-text">{line || " "}</td>
                    </tr>
                  );
                }}
              </For>
            </tbody>
          </table>
          <Show when={truncated()}>
            <div class="mobile-code-truncated">
              文件过大，已仅显示前 {Math.round(MAX_DISPLAY_CHARS / 1024)} KB。
            </div>
          </Show>
        </div>
      </Show>
    </div>
  );
}
