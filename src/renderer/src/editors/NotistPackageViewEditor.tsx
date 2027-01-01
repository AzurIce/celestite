import {
  createEffect,
  createMemo,
  createSignal,
  onSettled,
  Show,
} from "solid-js";
import {
  clearInspectHoverHighlightIfDoc,
  setInspectHoverHighlight,
} from "./cm/inspectHighlight";
import { getLspClient } from "../lsp/client";
import { getNotistClient } from "../notist/client";
import {
  createCelestiteViewHost,
  type CelestiteViewHostController,
  type CelestiteViewInstance,
  type DiscoveredPackageView,
} from "../notist/packageViews";
import { getNotistHtmlWasm } from "../notist/wasmRenderer";
import { activeEditorSnapshot } from "../orca/editorSnapshot";
import { getDocPath } from "../store/workspace";
import type { EditorContext } from "../workbench/types";

export interface NotistPackageViewEditorProps {
  ctx: EditorContext;
  editorId: string;
}

interface MountTarget {
  docId: string;
  loaded: boolean;
  view: DiscoveredPackageView | undefined;
  container: HTMLDivElement | undefined;
  nonce: number;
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

export function NotistPackageViewEditor(props: NotistPackageViewEditorProps) {
  const notistClient = getNotistClient();

  const [mountError, setMountError] = createSignal<string | null>(null);
  const [probing, setProbing] = createSignal(false);
  const [hasProbedOnce, setHasProbedOnce] = createSignal(false);
  const [mountNonce, setMountNonce] = createSignal(0);
  const [hotReloadTick, setHotReloadTick] = createSignal(0);
  const [containerEl, setContainerEl] = createSignal<
    HTMLDivElement | undefined
  >(undefined);

  let mountSeq = 0;
  let activeInstance: CelestiteViewInstance | null = null;
  let activeHostController: CelestiteViewHostController | null = null;
  let activeDocIdForCleanup: string | null = null;

  const doc = createMemo(() => props.ctx.doc());
  const docId = createMemo(() => doc()?.id ?? null);
  const docLoaded = createMemo(() => Boolean(doc()?.loaded));
  const docPath = createMemo(() => {
    const current = doc();
    return current ? getDocPath(current) : "";
  });
  const rootPath = createMemo(() => props.ctx.workspace.rootPath());

  const resolvedView = createMemo<DiscoveredPackageView | undefined>(() => {
    const path = docPath();
    if (!path) return undefined;
    return notistClient.getPackageViewByEditorId(props.editorId, path);
  });

  const isNotistLspEnabled = createMemo(() => {
    const server = getLspClient()
      .getAllServers(props.ctx.workspace.settings())
      .find((s) => s.id === "notist");
    return Boolean(server?.enabled);
  });

  const discoveryPending = createMemo(() =>
    notistClient.isViewDiscoveryPending(isNotistLspEnabled()),
  );

  // Reset probe tracking when switching to a different document or editorId.
  createEffect(
    () => ({ path: docPath(), editorId: props.editorId }),
    () => {
      setHasProbedOnce(false);
    },
  );

  // Ensure the Notist LSP server is started when a package view tab opens while
  // LSP is still idle.
  createEffect(
    () => ({
      pending: discoveryPending(),
      enabled: isNotistLspEnabled(),
      statusState: getLspClient().statuses().notist?.state,
    }),
    ({ pending, enabled, statusState }) => {
      if (pending && enabled && statusState === "idle") {
        void getLspClient().ensureStarted("notist");
      }
    },
  );

  const disposeMountedView = () => {
    const instance = activeInstance;
    activeInstance = null;
    if (instance) {
      try {
        instance.dispose();
      } catch (err) {
        console.warn("[NotistPackageView] dispose() threw:", err);
      }
    }

    const controller = activeHostController;
    activeHostController = null;
    if (controller) {
      controller.dispose();
    }

    if (activeDocIdForCleanup) {
      clearInspectHoverHighlightIfDoc(activeDocIdForCleanup);
      activeDocIdForCleanup = null;
    }

    containerEl()?.replaceChildren();
  };

  onSettled(() => {
    let depTimer: number | null = null;
    const unsubHotReload = notistClient.onHotReload(() => {
      setHotReloadTick((n) => n + 1);
    });
    const unsubDepChanged = notistClient.onDependencyChanged(() => {
      if (depTimer !== null) window.clearTimeout(depTimer);
      depTimer = window.setTimeout(() => {
        depTimer = null;
        setHotReloadTick((n) => n + 1);
      }, 200);
    });

    return () => {
      mountSeq += 1;
      if (depTimer !== null) window.clearTimeout(depTimer);
      unsubHotReload();
      unsubDepChanged();
      disposeMountedView();
      props.ctx.setStatusItems([]);
    };
  });

  // Trigger discovery/reload when hot-reload fires or when an already-open tab
  // has not yet discovered its package view definition (e.g. after session restore).
  createEffect(
    () => ({
      root: rootPath(),
      path: docPath(),
      editorId: props.editorId,
      canDiscover: notistClient.supportsViewDiscovery(),
      hasView: Boolean(resolvedView()),
      hotReload: hotReloadTick(),
      loaded: docLoaded(),
    }),
    ({ root, path, editorId, canDiscover, hasView, hotReload }) => {
      if (!root || !path || !canDiscover) return;
      if (hasView && hotReload === 0) {
        setHasProbedOnce(true);
        return;
      }
      const currentDoc = doc();
      const text = currentDoc?.loaded ? currentDoc.content : undefined;
      if (!hasView) {
        setProbing(true);
      }
      let cancelled = false;
      void notistClient
        .probeDocumentViews(root, path, text)
        .then((result) => {
          if (cancelled) return;
          const stillDeclared =
            result.views.some((v) => v.editorId === editorId) ||
            result.declaredEditorIds.includes(editorId);
          if (result.authoritative && !stillDeclared) {
            props.ctx.switchEditor?.("notist");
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

  // Update status bar items for the mounted dynamic view.
  // StatusBar already renders the active provider's `label`, so show a concise
  // package-view indicator (with hot-reload revision when reloaded) without duplication.
  createEffect(
    () => resolvedView(),
    (view) => {
      if (!view) {
        props.ctx.setStatusItems([]);
        return;
      }
      const revSuffix = view.revision > 0 ? ` · r${view.revision}` : "";
      props.ctx.setStatusItems([
        {
          id: "notist-pkg-view",
          label: `Package view${revSuffix}`,
          title: [
            view.definition.title,
            view.definition.description,
            view.componentModulePath
              ? `Component: ${view.componentModulePath}`
              : undefined,
            view.entryPath ? `Entry: ${view.entryPath}` : undefined,
            `View ID: ${view.definition.id}`,
          ]
            .filter(Boolean)
            .join("\n"),
        },
      ]);
    },
  );

  // Forward live editor cursor updates (with UTF-8 offset) to the mounted view.
  createEffect(
    () => ({
      snap: activeEditorSnapshot(),
      currentDocId: docId(),
    }),
    ({ snap, currentDocId }) => {
      if (
        !snap ||
        !currentDocId ||
        snap.docId !== currentDocId ||
        !snap.cursor
      ) {
        return;
      }
      activeHostController?.emitCursor(snap.cursor.line, snap.cursor.column);
    },
  );

  const mountTarget = createMemo<MountTarget>(
    () => ({
      docId: docId() ?? "",
      loaded: docLoaded(),
      view: resolvedView(),
      container: containerEl(),
      nonce: mountNonce(),
    }),
    {
      equals: (a, b) =>
        a.docId === b.docId &&
        a.loaded === b.loaded &&
        a.nonce === b.nonce &&
        a.container === b.container &&
        a.view?.viewKey === b.view?.viewKey &&
        a.view?.revision === b.view?.revision &&
        a.view?.definition === b.view?.definition,
    },
  );

  // Mount & smoothly hot-reload (`prev.dispose()` -> `next.mount(container, host)`).
  createEffect(
    () => mountTarget(),
    (target) => {
      const seq = ++mountSeq;
      disposeMountedView();
      setMountError(null);

      if (
        !target.docId ||
        !target.loaded ||
        !target.view ||
        !target.container
      ) {
        return;
      }

      const mountContainer = target.container;
      const view = target.view;
      const targetDocId = target.docId;
      activeDocIdForCleanup = targetDocId;

      void getNotistHtmlWasm()
        .catch(() => null)
        .then((wasmModule) => {
          if (seq !== mountSeq) return;
          const controller = createCelestiteViewHost({
            docId: targetDocId,
            getDocPath: () => {
              const current = props.ctx.workspace.getDocument(targetDocId);
              return current ? getDocPath(current) : docPath();
            },
            getDocumentText: () => {
              const current = props.ctx.workspace.getDocument(targetDocId);
              return current?.loaded ? current.content : "";
            },
            componentModulePath: view.componentModulePath,
            wasmModule,
            evaluateDocument: () => {
              const currentRoot = props.ctx.workspace.rootPath();
              const currentDoc = props.ctx.workspace.getDocument(targetDocId);
              if (!currentRoot || !currentDoc) return Promise.resolve(null);
              return notistClient
                .evaluateDocument(
                  currentRoot,
                  getDocPath(currentDoc),
                  currentDoc.loaded ? { text: currentDoc.content } : {},
                )
                .catch(() => null);
            },
            ensureComponents: (components) =>
              notistClient.ensureComponentsRegistered(components),
            readPackageAsset: (assetPath) =>
              notistClient.readPackageAsset(assetPath),
            openLocation: (relPath, line, character, opts) => {
              props.ctx.openLocation(relPath, line, character, opts);
            },
            setHoverHighlight: (hoverTarget) => {
              if (!hoverTarget) {
                clearInspectHoverHighlightIfDoc(targetDocId);
              } else {
                setInspectHoverHighlight(hoverTarget);
              }
            },
            subscribeDocumentChange: (listener) =>
              props.ctx.workspace.onDocContentChanged((ev) => {
                if (ev.docId === targetDocId) {
                  listener(ev.content);
                }
              }),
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

  const handleSwitchToDefault = () => {
    props.ctx.switchEditor?.("notist");
  };

  const handleRetry = () => {
    setMountError(null);
    setMountNonce((n) => n + 1);
  };

  const handleReloadModule = () => {
    const root = rootPath();
    const path = docPath();
    if (root && path) {
      const currentDoc = doc();
      const text = currentDoc?.loaded ? currentDoc.content : undefined;
      setMountError(null);
      setProbing(true);
      void notistClient
        .discoverDocumentViews(root, path, text, { forceReload: true })
        .finally(() => {
          setProbing(false);
          setMountNonce((n) => n + 1);
        });
    } else {
      handleRetry();
    }
  };

  const waitingForProbe = () =>
    !resolvedView() &&
    (discoveryPending() ||
      probing() ||
      (notistClient.supportsViewDiscovery() && !hasProbedOnce()));

  const showUnavailable = () =>
    docLoaded() && !resolvedView() && !waitingForProbe() && !mountError();

  return (
    <div class="notist-pkg-view-shell">
      <div
        ref={setContainerEl}
        class="notist-pkg-view-host"
        style={{
          display: mountError() || !resolvedView() ? "none" : undefined,
        }}
      />

      <Show when={mountError()}>
        {(message) => (
          <div class="notist-pkg-view-state is-error" role="alert">
            <div class="notist-pkg-view-state-card">
              <p class="notist-pkg-view-state-title">
                Failed to render view
                {resolvedView() ? `: ${resolvedView()!.definition.title}` : ""}
              </p>
              <p class="notist-pkg-view-state-detail">{message()}</p>
              <div class="notist-pkg-view-state-actions">
                <button type="button" class="subtle-btn" onClick={handleRetry}>
                  Retry
                </button>
                <button
                  type="button"
                  class="subtle-btn"
                  onClick={handleReloadModule}
                >
                  Reload package
                </button>
                <Show when={props.ctx.switchEditor}>
                  <button
                    type="button"
                    class="subtle-btn"
                    onClick={handleSwitchToDefault}
                  >
                    Switch to Notist
                  </button>
                </Show>
              </div>
            </div>
          </div>
        )}
      </Show>

      <Show
        when={
          !mountError() &&
          !resolvedView() &&
          (!docLoaded() || waitingForProbe())
        }
      >
        <div class="notist-pkg-view-state" role="status">
          <p class="notist-pkg-view-state-detail">Loading package view…</p>
        </div>
      </Show>

      <Show when={showUnavailable()}>
        <div class="notist-pkg-view-state" role="status">
          <div class="notist-pkg-view-state-card">
            <p class="notist-pkg-view-state-title">Package view unavailable</p>
            <p class="notist-pkg-view-state-detail">
              This document does not currently declare this interactive view, or
              the Notist language server is not ready.
            </p>
            <div class="notist-pkg-view-state-actions">
              <button
                type="button"
                class="subtle-btn"
                onClick={handleReloadModule}
              >
                Retry discovery
              </button>
              <Show when={props.ctx.switchEditor}>
                <button
                  type="button"
                  class="subtle-btn"
                  onClick={handleSwitchToDefault}
                >
                  Switch to Notist
                </button>
              </Show>
            </div>
          </div>
        </div>
      </Show>
    </div>
  );
}
