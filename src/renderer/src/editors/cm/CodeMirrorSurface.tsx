import {
  Compartment,
  EditorState,
  Transaction,
  type Extension,
} from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { createEffect, createSignal, onSettled, Show } from "solid-js";
import type { ActiveEditorSnapshot } from "@shared/orca";
import {
  ContextMenu,
  type ContextMenuItem,
} from "../../components/ContextMenu";
import {
  buildActiveEditorSnapshot,
  clearActiveEditorSnapshotIfDoc,
  syncActiveEditorSnapshotMeta,
  updateActiveEditorSnapshot,
  type EditorSnapshotMeta,
} from "../../orca/editorSnapshot";
import type { ExternalReloadGuard } from "../../store/externalSync";
import type { DocChangeBroadcast } from "../../store/workspace";
import { hasEmbeddedSelectionEffect } from "./embeddedSelection";
import {
  inspectHoverHighlight,
  setInspectFlashEffect,
  setInspectHoverEffect,
} from "./inspectHighlight";
import {
  computeTextMetrics,
  createCoreTextExtensions,
  createExternalReloadTransactionSpec,
  isProgrammaticDocSync,
  RemoteSyncAnnotation,
  type TextChangeEvent,
  type TextMetrics,
} from "./extensions";

export interface SurfaceLocationTarget {
  line: number;
  character: number;
  endLine?: number;
  endCharacter?: number;
  highlightFlash?: boolean;
  seq: number;
}

interface CodeMirrorSurfaceProps {
  tabId?: string;
  docId: string;
  content: string;
  extensions?: Extension[];
  class?: string;
  targetLocation?: SurfaceLocationTarget | null;
  onLocationConsumed?: (seq: number) => void;
  onChange: (event: TextChangeEvent) => void;
  onMetrics?: (metrics: TextMetrics) => void;
  subscribeRemoteChanges?: (
    listener: (event: DocChangeBroadcast) => void,
  ) => () => void;
  isDirty?: () => boolean;
  registerExternalReloadGuard?: (
    docId: string,
    guard: ExternalReloadGuard,
  ) => () => void;
  onAutomaticReloadBlocked?: (
    docId: string,
    diskContent: string,
    localContent: string,
  ) => void;
  getViewState?: <T>() => T | undefined;
  setViewState?: <T>(state: T) => void;
  snapshotMeta?: () => Omit<EditorSnapshotMeta, "docId">;
  onAskBot?: (snapshot: ActiveEditorSnapshot) => void;
  askBotShortcut?: string;
}

interface CmViewSnapshot {
  kind: "codemirror";
  docId: string;
  state: EditorState;
  featureCompartment: Compartment;
  listenerCompartment: Compartment;
  scrollTop: number;
  scrollLeft: number;
}

function sameExtensionList(
  a: readonly Extension[] | undefined,
  b: readonly Extension[] | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * Unified CodeMirror 6 surface shared by all text-based editors.
 * Keeps a clean incremental change stream & Compartment extension slot so
 * future LSP clients (diagnostics, completion, hover) plug in uniformly,
 * and supports multi-pane incremental sync + view state preservation across moves.
 */
export function CodeMirrorSurface(props: CodeMirrorSurfaceProps) {
  let hostEl: HTMLDivElement | undefined;
  let view: EditorView | undefined;
  let featureCompartment = new Compartment();
  let listenerCompartment = new Compartment();
  let appliedExtensions: Extension[] | undefined;
  let version = 1;
  let flashTimer: number | null = null;
  let hadHoverHighlight = false;
  const [contextMenu, setContextMenu] = createSignal<{
    x: number;
    y: number;
    items: ContextMenuItem[];
  } | null>(null);

  const publishEditorSnapshot = (state: EditorState, docId: string) => {
    const meta = props.snapshotMeta?.();
    if (!meta) return;
    updateActiveEditorSnapshot(
      buildActiveEditorSnapshot(state, { ...meta, docId }),
    );
  };

  const applyLocationTarget = (
    target: SurfaceLocationTarget | null | undefined,
  ) => {
    if (!view || !target) return;
    const doc = view.state.doc;
    const lineNum = Math.max(1, Math.min(target.line + 1, doc.lines));
    const line = doc.line(lineNum);
    const offset = Math.min(line.to, line.from + Math.max(0, target.character));

    let endOffset = offset;
    if (target.endLine !== undefined) {
      const endLineNum = Math.max(1, Math.min(target.endLine + 1, doc.lines));
      const endLineObj = doc.line(endLineNum);
      endOffset =
        target.endCharacter !== undefined
          ? Math.min(
              endLineObj.to,
              endLineObj.from + Math.max(0, target.endCharacter),
            )
          : endLineObj.to;
      if (endOffset < offset) endOffset = offset;
    }

    const effects: Array<
      | ReturnType<typeof EditorView.scrollIntoView>
      | ReturnType<typeof setInspectFlashEffect.of>
    > = [EditorView.scrollIntoView(offset, { y: "center" })];

    if (target.highlightFlash) {
      if (flashTimer !== null) {
        window.clearTimeout(flashTimer);
        flashTimer = null;
      }
      effects.push(setInspectFlashEffect.of({ from: offset, to: endOffset }));
      const targetView = view;
      flashTimer = window.setTimeout(() => {
        flashTimer = null;
        if (view === targetView && view) {
          view.dispatch({ effects: setInspectFlashEffect.of(null) });
        }
      }, 1200);
    }

    view.dispatch({
      selection: { anchor: offset },
      effects,
    });
    view.focus();
    props.onLocationConsumed?.(target.seq);
  };

  const applyExternalContent = (
    nextContent: string,
    options?: {
      force?: boolean;
      expectedPrevContent?: string;
      docId?: string;
    },
  ) => {
    if (!view) return;
    const current = view.state.doc.toString();
    const reloadSpec = createExternalReloadTransactionSpec(
      view.state,
      nextContent,
    );
    if (!reloadSpec) return;

    if (!options?.force) {
      const blockedByCompose = view.composing;
      const blockedByDirty = Boolean(props.isDirty?.());
      const blockedByDivergedDoc =
        options?.expectedPrevContent !== undefined &&
        current !== options.expectedPrevContent;
      if (blockedByCompose || blockedByDirty || blockedByDivergedDoc) {
        props.onAutomaticReloadBlocked?.(
          options?.docId ?? props.docId,
          nextContent,
          current,
        );
        return;
      }
    }

    const prevScrollTop = view.scrollDOM.scrollTop;
    const prevScrollLeft = view.scrollDOM.scrollLeft;

    view.dispatch(reloadSpec);

    requestAnimationFrame(() => {
      if (!view) return;
      if (Math.abs(view.scrollDOM.scrollTop - prevScrollTop) >= 1) {
        view.scrollDOM.scrollTop = prevScrollTop;
      }
      if (Math.abs(view.scrollDOM.scrollLeft - prevScrollLeft) >= 1) {
        view.scrollDOM.scrollLeft = prevScrollLeft;
      }
    });
  };

  onSettled(() => {
    if (!hostEl) return;
    // Capture docId on mount so async callbacks and unmount cleanup never read a
    // stale <Show> accessor when the backing document is removed (e.g. vault switch or delete).
    const mountedDocId = props.docId;

    const updateListenerExt = EditorView.updateListener.of((update) => {
      if (update.docChanged) {
        if (!isProgrammaticDocSync(update.transactions)) {
          version += 1;
          props.onChange({
            docId: mountedDocId,
            version,
            content: update.state.doc.toString(),
            changes: update.changes,
          });
        }
      }
      const embeddedSelectionChanged = hasEmbeddedSelectionEffect(
        update.transactions,
      );
      if (
        update.docChanged ||
        update.selectionSet ||
        update.focusChanged ||
        embeddedSelectionChanged
      ) {
        if (
          update.docChanged ||
          update.selectionSet ||
          embeddedSelectionChanged
        ) {
          props.onMetrics?.(computeTextMetrics(update.state));
        }
        if (
          update.view.hasFocus ||
          update.docChanged ||
          update.selectionSet ||
          embeddedSelectionChanged
        ) {
          publishEditorSnapshot(update.state, mountedDocId);
        }
      }
    });

    const cached = props.getViewState?.<CmViewSnapshot>();
    const hasMatchingCachedDoc = Boolean(
      cached && cached.kind === "codemirror" && cached.docId === mountedDocId,
    );

    if (hasMatchingCachedDoc && cached) {
      featureCompartment = cached.featureCompartment;
      listenerCompartment = cached.listenerCompartment;
    }

    const initialExtensions = props.extensions ?? [];
    appliedExtensions = initialExtensions;

    const initialState =
      hasMatchingCachedDoc && cached
        ? cached.state
        : EditorState.create({
            doc: props.content,
            extensions: [
              ...createCoreTextExtensions(),
              featureCompartment.of(initialExtensions),
              listenerCompartment.of(updateListenerExt),
            ],
          });

    view = new EditorView({
      state: initialState,
      parent: hostEl,
    });

    if (hasMatchingCachedDoc && cached) {
      // Always restore cached state (preserving full undo/redo history). Rebind
      // dynamic compartments first so listeners/LSP point to this mounted surface,
      // then dispatch an isolated external-reload diff if content changed while inactive.
      view.dispatch({
        effects: [
          featureCompartment.reconfigure(initialExtensions),
          listenerCompartment.reconfigure(updateListenerExt),
        ],
      });
      const catchUpSpec = createExternalReloadTransactionSpec(
        view.state,
        props.content,
      );
      if (catchUpSpec) {
        view.dispatch(catchUpSpec);
      }
      requestAnimationFrame(() => {
        if (!view) return;
        view.scrollDOM.scrollTop = cached.scrollTop;
        view.scrollDOM.scrollLeft = cached.scrollLeft;
      });
    }

    props.onMetrics?.(computeTextMetrics(view.state));
    publishEditorSnapshot(view.state, mountedDocId);
    applyLocationTarget(props.targetLocation);

    const unregisterReloadGuard = props.registerExternalReloadGuard?.(
      mountedDocId,
      () => ({
        composing: Boolean(view?.composing),
        docText: view?.state.doc.toString() ?? "",
      }),
    );

    // Apply incremental edits from sibling split panes or external disk reloads
    const unsubscribeRemote = props.subscribeRemoteChanges?.((event) => {
      if (!view) return;
      if (event.docId !== mountedDocId) return;
      if (event.externalReload) {
        applyExternalContent(event.content, {
          force: Boolean(event.force),
          expectedPrevContent: event.expectedPrevContent,
          docId: mountedDocId,
        });
        return;
      }
      if (props.tabId && event.sourceTabId === props.tabId) return;

      const currentDoc = view.state.doc;
      if (currentDoc.toString() === event.content) return;

      if (event.changes && event.changes.length === currentDoc.length) {
        view.dispatch({
          changes: event.changes,
          annotations: [
            RemoteSyncAnnotation.of(true),
            Transaction.addToHistory.of(false),
          ],
        });
      } else {
        const clampedAnchor = Math.min(
          view.state.selection.main.anchor,
          event.content.length,
        );
        const clampedHead = Math.min(
          view.state.selection.main.head,
          event.content.length,
        );
        view.dispatch({
          changes: { from: 0, to: currentDoc.length, insert: event.content },
          selection: { anchor: clampedAnchor, head: clampedHead },
          annotations: [
            RemoteSyncAnnotation.of(true),
            Transaction.addToHistory.of(false),
          ],
        });
      }
    });

    return () => {
      if (flashTimer !== null) {
        window.clearTimeout(flashTimer);
        flashTimer = null;
      }
      unregisterReloadGuard?.();
      unsubscribeRemote?.();
      if (view && props.setViewState) {
        props.setViewState<CmViewSnapshot>({
          kind: "codemirror",
          docId: mountedDocId,
          state: view.state,
          featureCompartment,
          listenerCompartment,
          scrollTop: view.scrollDOM.scrollTop,
          scrollLeft: view.scrollDOM.scrollLeft,
        });
      }
      view?.destroy();
      view = undefined;
      clearActiveEditorSnapshotIfDoc(mountedDocId);
    };
  });

  createEffect(
    () => props.targetLocation,
    (target) => {
      applyLocationTarget(target);
    },
    { defer: true },
  );

  // Apply non-focus-stealing hover preview highlight from IR Inspector
  createEffect(
    () => inspectHoverHighlight(),
    (hover) => {
      if (!view) return;
      if (hover && hover.docId === props.docId) {
        hadHoverHighlight = true;
        view.dispatch({
          effects: setInspectHoverEffect.of({
            from: hover.from,
            to: hover.to,
          }),
        });
      } else if (hadHoverHighlight) {
        hadHoverHighlight = false;
        view.dispatch({
          effects: setInspectHoverEffect.of(null),
        });
      }
    },
  );

  // Sync external document updates (e.g. disk refresh / discard) as isolated undoable reloads
  createEffect(
    () => props.content,
    (nextContent) => {
      if (!view || view.composing) return;
      applyExternalContent(nextContent, { force: true });
    },
  );

  // Keep activeEditorSnapshot metadata (dirty, relPath, virtualUri, readOnly, language)
  // in sync when document state changes outside CodeMirror transactions (e.g. Ctrl+S,
  // auto-save, external disk reconcile, rename).
  createEffect(
    () => {
      const meta = props.snapshotMeta?.();
      if (!meta) return null;
      return {
        docId: props.docId,
        relPath: meta.relPath,
        virtualUri: meta.virtualUri ?? null,
        language: meta.language,
        dirty: meta.dirty,
        readOnly: meta.readOnly,
      };
    },
    (meta) => {
      if (!meta) return;
      syncActiveEditorSnapshotMeta(meta);
    },
  );

  // Dynamically reconfigure feature/LSP extensions if they change
  createEffect(
    () => props.extensions,
    (nextExtensions) => {
      if (!view) return;
      const resolved = nextExtensions ?? [];
      if (sameExtensionList(appliedExtensions, resolved)) return;
      appliedExtensions = resolved;
      view.dispatch({
        effects: featureCompartment.reconfigure(resolved),
      });
    },
    { defer: true },
  );

  const handleContextMenu = (e: MouseEvent) => {
    if (!view || !props.onAskBot || !props.snapshotMeta) return;
    e.preventDefault();
    const currentView = view;
    const meta = props.snapshotMeta();
    const snap = buildActiveEditorSnapshot(currentView.state, {
      ...meta,
      docId: props.docId,
    });
    updateActiveEditorSnapshot(snap);
    const hasSelection = snap.selections.some(
      (s) => !s.isEmpty && s.text.length > 0,
    );
    const selectedText =
      currentView.state.selection.ranges
        .filter((r) => !r.empty)
        .map((r) => currentView.state.sliceDoc(r.from, r.to))
        .join("\n") ||
      snap.selections
        .filter((s) => !s.isEmpty && s.text.length > 0)
        .map((s) => s.text)
        .join("\n");

    const items: ContextMenuItem[] = [
      {
        id: "copy",
        label: "Copy",
        disabled: !hasSelection,
        onSelect: () => {
          if (selectedText) {
            void navigator.clipboard.writeText(selectedText);
          }
        },
      },
      {
        id: "cut",
        label: "Cut",
        disabled: !hasSelection || meta.readOnly,
        onSelect: () => {
          if (selectedText && !meta.readOnly) {
            void navigator.clipboard.writeText(selectedText);
            currentView.dispatch(currentView.state.replaceSelection(""));
          }
        },
      },
      {
        id: "paste",
        label: "Paste",
        disabled: meta.readOnly,
        onSelect: () => {
          if (meta.readOnly) return;
          void navigator.clipboard.readText().then((text) => {
            if (text && view) {
              view.dispatch(view.state.replaceSelection(text));
            }
          });
        },
      },
      {
        id: "select-all",
        label: "Select All",
        onSelect: () => {
          currentView.dispatch({
            selection: { anchor: 0, head: currentView.state.doc.length },
          });
          currentView.focus();
        },
      },
      {
        id: "ask-life",
        label: hasSelection
          ? "Ask Life about selection"
          : "Ask Life about file",
        shortcut: props.askBotShortcut,
        separatorBefore: true,
        onSelect: () => {
          props.onAskBot?.(snap);
        },
      },
    ];

    setContextMenu({ x: e.clientX, y: e.clientY, items });
  };

  return (
    <>
      <div
        ref={(el) => {
          hostEl = el;
        }}
        class={props.class ?? "cm-surface"}
        onContextMenu={handleContextMenu}
      />
      <Show when={contextMenu()}>
        {(menu) => (
          <ContextMenu
            x={menu().x}
            y={menu().y}
            items={menu().items}
            onClose={() => setContextMenu(null)}
          />
        )}
      </Show>
    </>
  );
}
