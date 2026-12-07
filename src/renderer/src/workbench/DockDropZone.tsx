import { Show } from "solid-js";
import { VIEW_DRAG_MIME, type WorkbenchLayout } from "./layout";
import type { DockSide } from "./types";

interface DockDropZoneProps {
  side: DockSide;
  layout: WorkbenchLayout;
}

/**
 * Appears along an empty dock edge only while dragging a view icon,
 * allowing any view to be docked onto the left or right side without
 * permanently reserving empty chrome.
 */
export function DockDropZone(props: DockDropZoneProps) {
  const shouldShow = () => {
    const draggingId = props.layout.draggingViewId();
    if (!draggingId) return false;
    return props.layout.docks[props.side].viewIds.length === 0;
  };

  const isHover = () => props.layout.dropSide() === props.side;

  return (
    <Show when={shouldShow()}>
      <div
        class={{
          "dock-drop-zone": true,
          [`is-${props.side}`]: true,
          "is-hover": isHover(),
        }}
        onDragOver={(e) => {
          if (!props.layout.draggingViewId()) return;
          e.preventDefault();
          if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
          props.layout.setDropSide(props.side);
        }}
        onDragLeave={(e) => {
          const related = e.relatedTarget as Node | null;
          if (related && (e.currentTarget as HTMLElement).contains(related)) {
            return;
          }
          if (props.layout.dropSide() === props.side) {
            props.layout.setDropSide(null);
          }
        }}
        onDrop={(e) => {
          const viewId =
            props.layout.draggingViewId() ||
            e.dataTransfer?.getData(VIEW_DRAG_MIME) ||
            null;
          if (!viewId) return;
          e.preventDefault();
          e.stopPropagation();
          props.layout.moveView(viewId, props.side);
          props.layout.endDragView();
        }}
      >
        <div class="dock-drop-zone-pill" />
      </div>
    </Show>
  );
}
