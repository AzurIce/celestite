import { Show } from "solid-js";
import { hitTestPaneDropZone, type DropPosition } from "./editorLayout";
import type { TabManager } from "./tabs";

interface PaneDropShieldProps {
  paneId: string;
  tabs: TabManager;
}

/**
 * Childless transparent drop shield mounted over a pane's editor body ONLY while
 * a tab or sidebar file is being dragged. Isolates CodeMirror / Notist Shadow DOM /
 * PDF canvases from spurious `dragleave` flicker and text-drop insertion.
 */
export function PaneDropShield(props: PaneDropShieldProps) {
  const activePosition = (): DropPosition | null => {
    const target = props.tabs.dropTarget();
    if (target?.kind === "pane" && target.paneId === props.paneId) {
      return target.position;
    }
    return null;
  };

  const resolvePosition = (e: DragEvent): DropPosition => {
    const el = e.currentTarget as HTMLElement;
    const rect = el.getBoundingClientRect();
    return hitTestPaneDropZone(
      e.clientX - rect.left,
      e.clientY - rect.top,
      rect.width,
      rect.height,
    );
  };

  const handleDragOver = (e: DragEvent) => {
    if (!props.tabs.isDraggingAnything()) return;
    const pos = resolvePosition(e);
    if (!props.tabs.canDropOnPane(props.paneId, pos)) {
      if (e.dataTransfer) e.dataTransfer.dropEffect = "none";
      const current = props.tabs.dropTarget();
      if (current?.kind === "pane" && current.paneId === props.paneId) {
        props.tabs.setDropTarget(null);
      }
      return;
    }

    e.preventDefault();
    e.stopPropagation();
    if (e.dataTransfer) e.dataTransfer.dropEffect = "move";

    const current = props.tabs.dropTarget();
    if (
      current?.kind !== "pane" ||
      current.paneId !== props.paneId ||
      current.position !== pos
    ) {
      props.tabs.setDropTarget({
        kind: "pane",
        paneId: props.paneId,
        position: pos,
      });
    }
  };

  const handleDragLeave = () => {
    const current = props.tabs.dropTarget();
    if (current?.kind === "pane" && current.paneId === props.paneId) {
      props.tabs.setDropTarget(null);
    }
  };

  const handleDrop = (e: DragEvent) => {
    if (!props.tabs.isDraggingAnything()) return;
    const pos = resolvePosition(e);
    if (!props.tabs.canDropOnPane(props.paneId, pos)) {
      props.tabs.endAllDrags();
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    props.tabs.commitDrop({
      kind: "pane",
      paneId: props.paneId,
      position: pos,
    });
  };

  return (
    <Show when={props.tabs.isDraggingAnything()}>
      <div
        class="pane-drop-shield"
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
      />
      <Show when={activePosition()}>
        {(pos) => (
          <div
            class={{
              "pane-drop-preview": true,
              [`is-${pos()}`]: true,
            }}
          />
        )}
      </Show>
    </Show>
  );
}
