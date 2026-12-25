import { createEffect, createSignal, For, onSettled, Show } from "solid-js";
import { getTransport, isAuthStatusError } from "../transport";
import {
  applyQuickSymbolAction,
  applyTextEditToTextarea,
  performMobileFileSave,
  performMobileForceOverwrite,
  QUICK_SYMBOL_ITEMS,
  type EditorConflictState,
  type EditorFileBaseline,
  type QuickSymbolAction,
} from "./mobileEditorOps";
import { getFileBaseName } from "./mode";

export interface MobileTextEditorProps {
  relPath: string;
  onSaved: (content: string) => void;
  onDone: (savedContent?: string) => void;
  onCancel: () => void;
  onDirtyChange?: (dirty: boolean) => void;
  onAuthRequired: () => void;
}

function BackArrowIcon() {
  return (
    <svg
      width="17"
      height="17"
      viewBox="0 0 18 18"
      fill="none"
      stroke="currentColor"
      stroke-width="1.5"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <path d="M10.75 4.25 6 9l4.75 4.75" />
    </svg>
  );
}

export function MobileTextEditor(props: MobileTextEditorProps) {
  const transport = getTransport();
  const [draft, setDraft] = createSignal("");
  const [savedContent, setSavedContent] = createSignal("");
  const [baseline, setBaseline] = createSignal<EditorFileBaseline>({});
  const [loading, setLoading] = createSignal(true);
  const [loadError, setLoadError] = createSignal<string | null>(null);
  const [saving, setSaving] = createSignal(false);
  const [saveError, setSaveError] = createSignal<string | null>(null);
  const [conflict, setConflict] = createSignal<EditorConflictState | null>(
    null,
  );
  const [justSaved, setJustSaved] = createSignal(false);
  const [confirmDiscardOpen, setConfirmDiscardOpen] = createSignal(false);

  // Track visualViewport geometry so the quick-symbol bar floats cleanly above
  // mobile soft keyboards without clipping or horizontal overflow.
  const [viewportStyle, setViewportStyle] = createSignal<{
    height?: string;
    top?: string;
    keyboardOpen: boolean;
  }>({ keyboardOpen: false });

  let textareaEl: HTMLTextAreaElement | undefined;
  let loadSeq = 0;
  let savedToastTimer: ReturnType<typeof setTimeout> | null = null;

  const isDirty = () =>
    !loading() && !loadError() && draft() !== savedContent();

  const flashSavedBadge = () => {
    setJustSaved(true);
    if (savedToastTimer !== null) {
      clearTimeout(savedToastTimer);
    }
    savedToastTimer = setTimeout(() => {
      setJustSaved(false);
      savedToastTimer = null;
    }, 1800);
  };

  // Notify parent about unsaved state
  createEffect(
    () => isDirty(),
    (dirty) => {
      props.onDirtyChange?.(dirty);
    },
  );

  // Guard accidental tab refresh / close when there are unsaved changes
  createEffect(
    () => isDirty(),
    (dirty) => {
      if (!dirty) return;
      const onBeforeUnload = (e: BeforeUnloadEvent) => {
        e.preventDefault();
        e.returnValue = "";
      };
      window.addEventListener("beforeunload", onBeforeUnload);
      return () => window.removeEventListener("beforeunload", onBeforeUnload);
    },
  );

  // Load latest file content + optimistic-lock baseline on mount / path change
  const loadFile = async (relPath: string) => {
    const seq = ++loadSeq;
    setLoading(true);
    setLoadError(null);
    setSaveError(null);
    setConflict(null);
    setJustSaved(false);
    try {
      const content = await transport.readFile(relPath);
      if (seq !== loadSeq) return;
      const cachedMeta = transport.getCachedFileMeta?.(relPath);
      setDraft(content);
      setSavedContent(content);
      setBaseline(
        cachedMeta
          ? { mtimeMs: cachedMeta.mtimeMs, sha256: cachedMeta.sha256 }
          : {},
      );
      setLoading(false);
      requestAnimationFrame(() => {
        textareaEl?.focus();
      });
    } catch (err) {
      if (seq !== loadSeq) return;
      if (isAuthStatusError(err)) {
        props.onAuthRequired();
        return;
      }
      setLoadError(err instanceof Error ? err.message : "无法读取文件内容");
      setLoading(false);
    }
  };

  createEffect(
    () => props.relPath,
    (relPath) => {
      void loadFile(relPath);
    },
  );

  // visualViewport tracking for soft-keyboard floating toolbar
  onSettled(() => {
    const syncViewport = () => {
      const vv = window.visualViewport;
      if (!vv) {
        setViewportStyle({ keyboardOpen: false });
        return;
      }
      const height = Math.max(240, Math.round(vv.height));
      const top = Math.max(0, Math.round(vv.offsetTop));
      const keyboardOpen = window.innerHeight - vv.height > 110;
      setViewportStyle({
        height: `${height}px`,
        top: `${top}px`,
        keyboardOpen,
      });
    };

    syncViewport();
    const vv = window.visualViewport;
    vv?.addEventListener("resize", syncViewport);
    vv?.addEventListener("scroll", syncViewport);
    window.addEventListener("resize", syncViewport);

    return () => {
      if (savedToastTimer !== null) {
        clearTimeout(savedToastTimer);
        savedToastTimer = null;
      }
      vv?.removeEventListener("resize", syncViewport);
      vv?.removeEventListener("scroll", syncViewport);
      window.removeEventListener("resize", syncViewport);
      props.onDirtyChange?.(false);
    };
  });

  const handleSave = async (): Promise<boolean> => {
    if (saving() || loading() || loadError()) return false;
    const contentToSave = draft();
    setSaving(true);
    setSaveError(null);
    const result = await performMobileFileSave(
      transport,
      props.relPath,
      contentToSave,
      baseline(),
    );
    setSaving(false);

    if (result.status === "saved") {
      setSavedContent(contentToSave);
      setBaseline(result.baseline);
      setConflict(null);
      flashSavedBadge();
      props.onSaved(contentToSave);
      return true;
    }

    if (result.status === "conflict") {
      setConflict(result.conflict);
      return false;
    }

    if (result.status === "auth-required") {
      props.onAuthRequired();
      return false;
    }

    setSaveError(result.message);
    return false;
  };

  const handleDone = async () => {
    if (loading() || loadError()) {
      props.onCancel();
      return;
    }
    if (!isDirty() && !conflict()) {
      props.onDone();
      return;
    }
    const ok = await handleSave();
    if (ok) {
      props.onDone(draft());
    }
  };

  const handleRequestCancel = () => {
    if (isDirty()) {
      setConfirmDiscardOpen(true);
      return;
    }
    props.onCancel();
  };

  const handleLoadRemoteConflict = () => {
    const cur = conflict();
    if (!cur) return;
    transport.acceptConflictBaseline?.(props.relPath);
    setDraft(cur.currentContent);
    setSavedContent(cur.currentContent);
    setBaseline({
      mtimeMs: cur.currentMtimeMs,
      sha256: cur.currentSha256,
    });
    setConflict(null);
    setSaveError(null);
    props.onSaved(cur.currentContent);
    requestAnimationFrame(() => {
      if (textareaEl) {
        textareaEl.value = cur.currentContent;
      }
    });
  };

  const handleForceOverwriteConflict = async () => {
    const cur = conflict();
    if (!cur || saving()) return;
    const contentToSave = draft();
    setSaving(true);
    setSaveError(null);
    const result = await performMobileForceOverwrite(
      transport,
      props.relPath,
      contentToSave,
      cur,
    );
    setSaving(false);

    if (result.status === "saved") {
      setSavedContent(contentToSave);
      setBaseline(result.baseline);
      setConflict(null);
      flashSavedBadge();
      props.onSaved(contentToSave);
      return;
    }

    if (result.status === "conflict") {
      setConflict(result.conflict);
      return;
    }

    if (result.status === "auth-required") {
      props.onAuthRequired();
      return;
    }

    setSaveError(result.message);
  };

  const runSymbolAction = (action: QuickSymbolAction) => {
    const el = textareaEl;
    if (!el || loading() || loadError()) return;
    const next = applyQuickSymbolAction(
      {
        text: el.value,
        selectionStart: el.selectionStart ?? el.value.length,
        selectionEnd: el.selectionEnd ?? el.value.length,
      },
      action,
    );
    if (!next.changed) {
      el.focus();
      return;
    }
    applyTextEditToTextarea(el, next);
    setDraft(el.value);
    setJustSaved(false);
  };

  const handleTextareaKeyDown = (e: KeyboardEvent) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
      e.preventDefault();
      void handleSave();
      return;
    }
    if (e.key === "Tab" && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      runSymbolAction(e.shiftKey ? "outdent" : "indent");
    }
  };

  const fileName = () => getFileBaseName(props.relPath);

  return (
    <section
      class={{
        "mobile-editor-shell": true,
        "is-keyboard-open": viewportStyle().keyboardOpen,
      }}
      style={{
        ...(viewportStyle().height ? { height: viewportStyle().height } : {}),
        ...(viewportStyle().top ? { top: viewportStyle().top } : {}),
      }}
      aria-label={`编辑 ${fileName()}`}
      data-mobile-editor="true"
    >
      <header class="mobile-editor-topbar">
        <button
          type="button"
          class="mobile-editor-back-btn"
          aria-label="取消并返回阅读"
          data-editor-cancel="true"
          onClick={handleRequestCancel}
        >
          <BackArrowIcon />
          <span>取消</span>
        </button>

        <div class="mobile-editor-title-wrap" title={props.relPath}>
          <span class="mobile-editor-title">{fileName()}</span>
          <Show when={isDirty()}>
            <span
              class="mobile-editor-dirty-dot"
              aria-label="有未保存改动"
              title="有未保存改动"
            />
          </Show>
          <Show when={!isDirty() && justSaved()}>
            <span class="mobile-editor-saved-hint">已保存</span>
          </Show>
        </div>

        <div class="mobile-editor-actions">
          <button
            type="button"
            class="mobile-editor-action-btn"
            disabled={
              saving() || loading() || Boolean(loadError()) || !isDirty()
            }
            data-editor-save="true"
            onClick={() => void handleSave()}
          >
            {saving() ? "保存中…" : "保存"}
          </button>
          <button
            type="button"
            class="mobile-editor-action-btn is-primary"
            disabled={saving() || loading()}
            data-editor-done="true"
            onClick={() => void handleDone()}
          >
            完成
          </button>
        </div>
      </header>

      <Show when={conflict()}>
        <div
          class="mobile-editor-conflict-bar"
          role="alert"
          data-editor-conflict="true"
        >
          <div class="mobile-editor-conflict-text">
            <span class="mobile-editor-conflict-dot" aria-hidden="true" />
            <span>文件已在其他端修改</span>
          </div>
          <div class="mobile-editor-conflict-actions">
            <button
              type="button"
              class="mobile-editor-conflict-btn"
              data-conflict-load-remote="true"
              onClick={handleLoadRemoteConflict}
            >
              加载远端
            </button>
            <button
              type="button"
              class="mobile-editor-conflict-btn is-danger"
              disabled={saving()}
              data-conflict-force-overwrite="true"
              onClick={() => void handleForceOverwriteConflict()}
            >
              强制覆盖
            </button>
          </div>
        </div>
      </Show>

      <Show when={saveError()}>
        {(msg) => (
          <div class="mobile-editor-error-bar" role="alert">
            <span class="mobile-editor-error-msg">{msg()}</span>
            <button
              type="button"
              class="mobile-editor-error-dismiss"
              onClick={() => setSaveError(null)}
            >
              关闭
            </button>
          </div>
        )}
      </Show>

      <div class="mobile-editor-body">
        <Show when={loading()}>
          <div class="mobile-reader-status">正在加载原文…</div>
        </Show>

        <Show when={!loading() && loadError()}>
          {(err) => (
            <div class="mobile-reader-error">
              <p class="mobile-reader-error-title">无法打开编辑器</p>
              <p class="mobile-reader-error-detail">{err()}</p>
              <button
                type="button"
                class="mobile-retry-btn"
                onClick={() => void loadFile(props.relPath)}
              >
                重试
              </button>
            </div>
          )}
        </Show>

        <Show when={!loading() && !loadError()}>
          <textarea
            ref={(el) => {
              textareaEl = el;
            }}
            class="mobile-editor-textarea"
            aria-label={`编辑内容：${fileName()}`}
            data-mobile-editor-textarea="true"
            value={draft()}
            spellcheck={false}
            autocapitalize="off"
            autocomplete="off"
            autocorrect="off"
            onInput={(e) => {
              setDraft(e.currentTarget.value);
              setJustSaved(false);
            }}
            onKeyDown={handleTextareaKeyDown}
          />
        </Show>
      </div>

      <Show when={!loading() && !loadError()}>
        <div
          class="mobile-editor-toolbar"
          role="toolbar"
          aria-label="快捷符号栏"
          data-mobile-editor-toolbar="true"
        >
          <For each={QUICK_SYMBOL_ITEMS}>
            {(item, index) => (
              <>
                <Show
                  when={
                    index() > 0 &&
                    QUICK_SYMBOL_ITEMS[index() - 1]?.group !== item.group
                  }
                >
                  <span class="mobile-editor-toolbar-sep" aria-hidden="true" />
                </Show>
                <button
                  type="button"
                  tabindex={-1}
                  class={{
                    "mobile-editor-key": true,
                    "is-indent": item.group === "indent",
                  }}
                  aria-label={item.ariaLabel}
                  data-editor-op={item.action}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => runSymbolAction(item.action)}
                >
                  {item.label}
                </button>
              </>
            )}
          </For>
        </div>
      </Show>

      <Show when={confirmDiscardOpen()}>
        <div
          class="mobile-dialog-overlay"
          role="dialog"
          aria-modal="true"
          aria-label="未保存改动确认"
        >
          <div
            class="mobile-backdrop"
            onClick={() => setConfirmDiscardOpen(false)}
          />
          <div class="mobile-dialog-card">
            <h2 class="mobile-dialog-title">有未保存的改动</h2>
            <p class="mobile-dialog-desc">
              返回阅读前，是否保存对「{fileName()}」的修改？
            </p>
            <div class="mobile-dialog-actions is-stacked">
              <button
                type="button"
                class="mobile-dialog-btn is-primary"
                disabled={saving()}
                onClick={async () => {
                  setConfirmDiscardOpen(false);
                  const ok = await handleSave();
                  if (ok) props.onDone(draft());
                }}
              >
                保存并返回
              </button>
              <button
                type="button"
                class="mobile-dialog-btn is-danger"
                onClick={() => {
                  setConfirmDiscardOpen(false);
                  props.onCancel();
                }}
              >
                放弃改动
              </button>
              <button
                type="button"
                class="mobile-dialog-btn"
                onClick={() => setConfirmDiscardOpen(false)}
              >
                继续编辑
              </button>
            </div>
          </div>
        </div>
      </Show>
    </section>
  );
}
