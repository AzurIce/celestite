import {
  Compartment,
  EditorState,
  Transaction,
  type Extension,
} from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { createEffect, onSettled } from "solid-js";
import type { DocChangeBroadcast } from "../../store/workspace";
import {
  computeMinimalTextChange,
  computeTextMetrics,
  createCoreTextExtensions,
  ExternalReloadAnnotation,
  isProgrammaticDocSync,
  RemoteSyncAnnotation,
  type TextChangeEvent,
  type TextMetrics,
} from "./extensions";

export interface SurfaceLocationTarget {
  line: number;
  character: number;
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
  getViewState?: <T>() => T | undefined;
  setViewState?: <T>(state: T) => void;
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

  const applyLocationTarget = (
    target: SurfaceLocationTarget | null | undefined,
  ) => {
    if (!view || !target) return;
    const lineNum = Math.max(
      1,
      Math.min(target.line + 1, view.state.doc.lines),
    );
    const line = view.state.doc.line(lineNum);
    const offset = Math.min(line.to, line.from + Math.max(0, target.character));
    view.dispatch({
      selection: { anchor: offset },
      effects: EditorView.scrollIntoView(offset, { y: "center" }),
    });
    view.focus();
    props.onLocationConsumed?.(target.seq);
  };

  const applyExternalContent = (nextContent: string) => {
    if (!view) return;
    const current = view.state.doc.toString();
    const diff = computeMinimalTextChange(current, nextContent);
    if (!diff) return;

    const prevScrollTop = view.scrollDOM.scrollTop;
    const prevScrollLeft = view.scrollDOM.scrollLeft;
    const changeSet = view.state.changes(diff);
    const prevMain = view.state.selection.main;
    const mappedAnchor = Math.max(
      0,
      Math.min(changeSet.mapPos(prevMain.anchor, 1), nextContent.length),
    );
    const mappedHead = Math.max(
      0,
      Math.min(changeSet.mapPos(prevMain.head, 1), nextContent.length),
    );

    view.dispatch({
      changes: diff,
      selection: { anchor: mappedAnchor, head: mappedHead },
      scrollIntoView: false,
      annotations: [
        ExternalReloadAnnotation.of(true),
        Transaction.addToHistory.of(false),
      ],
    });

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
      if (update.docChanged || update.selectionSet) {
        props.onMetrics?.(computeTextMetrics(update.state));
      }
    });

    const cached = props.getViewState?.<CmViewSnapshot>();
    const hasMatchingCachedDoc = Boolean(
      cached && cached.kind === "codemirror" && cached.docId === mountedDocId,
    );
    const canRestoreSnapshot =
      hasMatchingCachedDoc && cached!.state.doc.toString() === props.content;

    if (canRestoreSnapshot) {
      featureCompartment = cached!.featureCompartment;
      listenerCompartment = cached!.listenerCompartment;
    }

    const initialExtensions = props.extensions ?? [];
    appliedExtensions = initialExtensions;

    const initialSelection =
      !canRestoreSnapshot && hasMatchingCachedDoc && cached
        ? {
            anchor: Math.max(
              0,
              Math.min(
                cached.state.selection.main.anchor,
                props.content.length,
              ),
            ),
            head: Math.max(
              0,
              Math.min(cached.state.selection.main.head, props.content.length),
            ),
          }
        : undefined;

    const initialState = canRestoreSnapshot
      ? cached!.state
      : EditorState.create({
          doc: props.content,
          ...(initialSelection ? { selection: initialSelection } : {}),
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

    if (canRestoreSnapshot && cached) {
      // Rebind dynamic compartments on restored state so callbacks point to this mounted surface
      view.dispatch({
        effects: [
          featureCompartment.reconfigure(initialExtensions),
          listenerCompartment.reconfigure(updateListenerExt),
        ],
      });
      requestAnimationFrame(() => {
        if (!view) return;
        view.scrollDOM.scrollTop = cached.scrollTop;
        view.scrollDOM.scrollLeft = cached.scrollLeft;
      });
    } else if (hasMatchingCachedDoc && cached) {
      // Document changed externally while tab was inactive; preserve scroll viewport
      requestAnimationFrame(() => {
        if (!view) return;
        view.scrollDOM.scrollTop = cached.scrollTop;
        view.scrollDOM.scrollLeft = cached.scrollLeft;
      });
    }

    props.onMetrics?.(computeTextMetrics(view.state));
    applyLocationTarget(props.targetLocation);

    // Apply incremental edits from sibling split panes or external disk reloads
    const unsubscribeRemote = props.subscribeRemoteChanges?.((event) => {
      if (!view) return;
      if (event.docId !== mountedDocId) return;
      if (event.externalReload) {
        applyExternalContent(event.content);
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
    };
  });

  createEffect(
    () => props.targetLocation,
    (target) => {
      applyLocationTarget(target);
    },
    { defer: true },
  );

  // Sync external document updates (e.g. disk refresh / discard) without disturbing undo stack
  createEffect(
    () => props.content,
    (nextContent) => {
      applyExternalContent(nextContent);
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

  return (
    <div
      ref={(el) => {
        hostEl = el;
      }}
      class={props.class ?? "cm-surface"}
    />
  );
}
