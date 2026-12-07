import { Compartment, EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { createEffect, onSettled } from "solid-js";
import {
  computeTextMetrics,
  createCoreTextExtensions,
  type TextChangeEvent,
  type TextMetrics,
} from "./extensions";

interface CodeMirrorSurfaceProps {
  docId: string;
  content: string;
  extensions?: Extension[];
  class?: string;
  onChange: (event: TextChangeEvent) => void;
  onMetrics?: (metrics: TextMetrics) => void;
}

/**
 * Unified CodeMirror 6 surface shared by all text-based editors.
 * Keeps a clean incremental change stream & Compartment extension slot so
 * future LSP clients (diagnostics, completion, hover) plug in uniformly.
 */
export function CodeMirrorSurface(props: CodeMirrorSurfaceProps) {
  let hostEl: HTMLDivElement | undefined;
  let view: EditorView | undefined;
  const featureCompartment = new Compartment();
  let version = 1;

  onSettled(() => {
    if (!hostEl) return;

    const initialState = EditorState.create({
      doc: props.content,
      extensions: [
        ...createCoreTextExtensions(),
        featureCompartment.of(props.extensions ?? []),
        EditorView.updateListener.of((update) => {
          if (update.docChanged) {
            version += 1;
            props.onChange({
              docId: props.docId,
              version,
              content: update.state.doc.toString(),
              changes: update.changes,
            });
          }
          if (update.docChanged || update.selectionSet) {
            props.onMetrics?.(computeTextMetrics(update.state));
          }
        }),
      ],
    });

    view = new EditorView({
      state: initialState,
      parent: hostEl,
    });

    props.onMetrics?.(computeTextMetrics(view.state));

    return () => {
      view?.destroy();
      view = undefined;
    };
  });

  // Sync external document updates without disturbing local editing
  createEffect(
    () => props.content,
    (nextContent) => {
      if (!view) return;
      const current = view.state.doc.toString();
      if (current === nextContent) return;
      view.dispatch({
        changes: { from: 0, to: current.length, insert: nextContent },
      });
    },
  );

  // Dynamically reconfigure feature/LSP extensions if they change
  createEffect(
    () => props.extensions,
    (nextExtensions) => {
      if (!view) return;
      view.dispatch({
        effects: featureCompartment.reconfigure(nextExtensions ?? []),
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
