import {
  createEffect,
  createMemo,
  createSignal,
  onSettled,
  Show,
} from "solid-js";
import { getNotistClient } from "../notist/client";
import {
  createCelestiteViewHost,
  type CelestiteViewHostController,
  type CelestiteViewInstance,
  type DiscoveredPackageView,
} from "../notist/packageViews";
import { getNotistHtmlWasm } from "../notist/wasmRenderer";
import { getTransport, isAuthStatusError } from "../transport";

export interface MobilePackageViewHostProps {
  relPath: string;
  vaultRoot: string;
  editorId: string;
  refreshTick: number;
  sourceText?: string | null;
  onOpenLocation: (relPath: string, line?: number) => void;
  onSwitchToReader: () => void;
  onViewMissingAuthoritatively?: () => void;
  onAuthRequired: () => void;
}

function formatErrorMessage(err: unknown): string {
  if (err instanceof Error) return err.message || err.name;
  if (typeof err === "string") return err;
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}

/**
 * Lightweight mobile host for Notist dynamic package views (`@!View`).
 * Zero dependency on desktop Workbench, TabManager, CodeMirror 6, or xterm.
 */
export function MobilePackageViewHost(props: MobilePackageViewHostProps) {
  const notistClient = getNotistClient();

  const [mountError, setMountError] = createSignal<string | null>(null);
  const [probing, setProbing] = createSignal(false);
  const [hasProbedOnce, setHasProbedOnce] = createSignal(false);
  const [mountNonce, setMountNonce] = createSignal(0);
  const [rawText, setRawText] = createSignal<string>(props.sourceText ?? "");
  const [containerEl, setContainerEl] = createSignal<
    HTMLDivElement | undefined
  >(undefined);

  let mountSeq = 0;
  let activeInstance: CelestiteViewInstance | null = null;
  let activeHostController: CelestiteViewHostController | null = null;
  const docChangeListeners = new Set<(text: string) => void>();

  const resolvedView = createMemo<DiscoveredPackageView | undefined>(() =>
    notistClient.getPackageViewByEditorId(props.editorId, props.relPath),
  );

  const disposeMountedView = () => {
    const instance = activeInstance;
    activeInstance = null;
    if (instance) {
      try {
        instance.dispose();
      } catch (err) {
        console.warn("[MobilePackageView] dispose() threw:", err);
      }
    }
    const controller = activeHostController;
    activeHostController = null;
    if (controller) {
      controller.dispose();
    }
    containerEl()?.replaceChildren();
  };

  onSettled(() => {
    return () => {
      mountSeq += 1;
      docChangeListeners.clear();
      disposeMountedView();
    };
  });

  // Sync source text from parent or transport so `host.getDocumentText()` stays fresh.
  createEffect(
    () => ({
      relPath: props.relPath,
      parentText: props.sourceText,
      tick: props.refreshTick,
    }),
    ({ relPath, parentText }) => {
      if (typeof parentText === "string") {
        setRawText(parentText);
        for (const fn of docChangeListeners) fn(parentText);
        return;
      }
      let cancelled = false;
      void getTransport()
        .readFile(relPath)
        .then((text) => {
          if (cancelled) return;
          setRawText(text);
          for (const fn of docChangeListeners) fn(text);
        })
        .catch((err) => {
          if (cancelled) return;
          if (isAuthStatusError(err)) {
            props.onAuthRequired();
          }
        });
      return () => {
        cancelled = true;
      };
    },
  );

  // Reset initial-probe state when switching files or views.
  createEffect(
    () => ({ path: props.relPath, editorId: props.editorId }),
    () => {
      setHasProbedOnce(false);
    },
  );

  // Ensure the declared view definition is loaded when entering directly,
  // and silently fall back to reader if an authoritative evaluation confirms
  // the document no longer declares this view.
  createEffect(
    () => ({
      root: props.vaultRoot,
      path: props.relPath,
      editorId: props.editorId,
      hasView: Boolean(resolvedView()),
      tick: props.refreshTick,
    }),
    ({ root, path, editorId, hasView }) => {
      if (!root || !path) return;
      if (hasView) {
        setHasProbedOnce(true);
        return;
      }
      setProbing(true);
      let cancelled = false;
      void notistClient
        .probeDocumentViews(root, path)
        .then((result) => {
          if (cancelled) return;
          const stillDeclared =
            result.views.some((v) => v.editorId === editorId) ||
            result.declaredEditorIds.includes(editorId);
          if (result.authoritative && !stillDeclared) {
            props.onViewMissingAuthoritatively?.();
          }
        })
        .catch((err) => {
          if (isAuthStatusError(err)) {
            props.onAuthRequired();
          }
        })
        .finally(() => {
          if (!cancelled) {
            setProbing(false);
            setHasProbedOnce(true);
          }
        });
      return () => {
        cancelled = true;
      };
    },
  );

  const mountTarget = createMemo(
    () => ({
      relPath: props.relPath,
      vaultRoot: props.vaultRoot,
      view: resolvedView(),
      container: containerEl(),
      nonce: mountNonce(),
    }),
    {
      equals: (a, b) =>
        a.relPath === b.relPath &&
        a.vaultRoot === b.vaultRoot &&
        a.nonce === b.nonce &&
        a.container === b.container &&
        a.view?.viewKey === b.view?.viewKey &&
        a.view?.revision === b.view?.revision &&
        a.view?.definition === b.view?.definition,
    },
  );

  createEffect(
    () => mountTarget(),
    (target) => {
      const seq = ++mountSeq;
      disposeMountedView();
      setMountError(null);

      if (!target.relPath || !target.view || !target.container) {
        return;
      }

      const mountContainer = target.container;
      const view = target.view;

      void getNotistHtmlWasm()
        .catch(() => null)
        .then((wasmModule) => {
          if (seq !== mountSeq) return;

          const controller = createCelestiteViewHost({
            docId: `mobile:${target.relPath}`,
            getDocPath: () => target.relPath,
            getDocumentText: () => rawText(),
            componentModulePath: view.componentModulePath,
            wasmModule,
            evaluateDocument: () =>
              notistClient
                .evaluateDocument(target.vaultRoot, target.relPath)
                .catch((err) => {
                  if (isAuthStatusError(err)) {
                    props.onAuthRequired();
                  }
                  return null;
                }),
            ensureComponents: (components) =>
              notistClient.ensureComponentsRegistered(components),
            readPackageAsset: (assetPath) =>
              notistClient.readPackageAsset(assetPath),
            openLocation: (relPath, line) => {
              props.onOpenLocation(relPath, line + 1);
            },
            setHoverHighlight: () => {
              // No-op on mobile touch reader
            },
            subscribeDocumentChange: (listener) => {
              docChangeListeners.add(listener);
              return () => {
                docChangeListeners.delete(listener);
              };
            },
          });
          activeHostController = controller;

          return Promise.resolve()
            .then(() => view.definition.mount(mountContainer, controller.host))
            .then((instance) => {
              if (seq !== mountSeq) {
                try {
                  instance?.dispose();
                } catch {
                  // Ignore cleanup errors for stale async mount
                }
                return;
              }
              if (!instance || typeof instance.dispose !== "function") {
                throw new Error(
                  `View "${view.definition.id}" mount() must return an object with dispose()`,
                );
              }
              activeInstance = instance;
            });
        })
        .catch((err) => {
          if (seq !== mountSeq) return;
          disposeMountedView();
          setMountError(formatErrorMessage(err));
        });
    },
  );

  const handleRetry = () => {
    setMountError(null);
    setMountNonce((n) => n + 1);
  };

  const waitingForProbe = () =>
    !resolvedView() &&
    (probing() || (notistClient.supportsViewDiscovery() && !hasProbedOnce()));

  return (
    <div class="mobile-pkg-view-shell">
      <div
        ref={setContainerEl}
        class="mobile-pkg-view-host"
        style={{
          display: mountError() || !resolvedView() ? "none" : undefined,
        }}
      />

      <Show when={mountError()}>
        {(msg) => (
          <div class="mobile-reader-error" role="alert">
            <p class="mobile-reader-error-title">
              视图加载失败
              {resolvedView() ? `：${resolvedView()!.definition.title}` : ""}
            </p>
            <p class="mobile-reader-error-detail">{msg()}</p>
            <div class="mobile-pkg-view-actions">
              <button
                type="button"
                class="mobile-retry-btn"
                onClick={handleRetry}
              >
                重试
              </button>
              <button
                type="button"
                class="mobile-chip-btn"
                onClick={props.onSwitchToReader}
              >
                返回阅读
              </button>
            </div>
          </div>
        )}
      </Show>

      <Show when={!mountError() && !resolvedView() && waitingForProbe()}>
        <div class="mobile-reader-status">正在加载交互视图…</div>
      </Show>

      <Show when={!mountError() && !resolvedView() && !waitingForProbe()}>
        <div class="mobile-reader-error">
          <p class="mobile-reader-error-title">交互视图暂不可用</p>
          <p class="mobile-reader-error-detail">
            当前文档未声明该视图或模块未能加载。
          </p>
          <button
            type="button"
            class="mobile-chip-btn"
            onClick={props.onSwitchToReader}
          >
            返回阅读
          </button>
        </div>
      </Show>
    </div>
  );
}
