import { createMemo, createSignal, For, onSettled, Show } from "solid-js";
import { Portal } from "@solidjs/web";
import type { ActiveEditorSnapshot } from "@shared/orca";
import type { WorkspaceState } from "../store/workspace";
import { EditorHost } from "./EditorHost";
import {
  computeLayoutGeometry,
  MIN_PANE_HEIGHT,
  MIN_PANE_WIDTH,
  type RootDropPosition,
  type SashRect,
} from "./editorLayout";
import { TabBar } from "./TabBar";
import type { TabManager } from "./tabs";

interface EditorGridProps {
  tabs: TabManager;
  workspace: WorkspaceState;
  onRequestCloseTabs: (tabIds: string[], afterClose: () => void) => void;
  onOpenReferencesView?: () => void;
  onAskBot?: (snapshot: ActiveEditorSnapshot) => void;
  onRequestConnectRemote?: () => void;
}

const ROOT_DROP_POSITIONS: readonly RootDropPosition[] = [
  "left",
  "right",
  "top",
  "bottom",
];

/**
 * Flat-mounted multi-pane editor grid.
 * All panes live in a single top-level `<For>` list positioned by exact integer
 * rects projected from the layout tree so splitting or collapsing never unmounts
 * unaffected CodeMirror / PDF / Video editor instances.
 */
export function EditorGrid(props: EditorGridProps) {
  let gridEl: HTMLDivElement | undefined;

  const [gridSize, setGridSize] = createSignal({ width: 0, height: 0 });
  const [resizingSashId, setResizingSashId] = createSignal<string | null>(null);

  onSettled(() => {
    if (!gridEl) return;

    const measure = () => {
      if (!gridEl) return;
      const rect = gridEl.getBoundingClientRect();
      const width = Math.round(rect.width);
      const height = Math.round(rect.height);
      setGridSize((prev) =>
        prev.width === width && prev.height === height
          ? prev
          : { width, height },
      );
    };

    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(gridEl);

    // Global drag cleanup guards so Chromium's occasional missed `dragend` can never lock the UI
    const handleWindowDragEnd = () => {
      if (props.tabs.isDraggingAnything()) {
        props.tabs.endAllDrags();
      }
    };
    const handleWindowKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && props.tabs.isDraggingAnything()) {
        props.tabs.endAllDrags();
      }
    };
    const handleWindowBlur = () => {
      if (props.tabs.isDraggingAnything()) {
        props.tabs.endAllDrags();
      }
    };

    window.addEventListener("dragend", handleWindowDragEnd);
    window.addEventListener("blur", handleWindowBlur);
    window.addEventListener("keydown", handleWindowKeyDown, true);

    return () => {
      observer.disconnect();
      window.removeEventListener("dragend", handleWindowDragEnd);
      window.removeEventListener("blur", handleWindowBlur);
      window.removeEventListener("keydown", handleWindowKeyDown, true);
    };
  });

  const geometry = createMemo(() =>
    computeLayoutGeometry(
      props.tabs.rootNode(),
      gridSize().width,
      gridSize().height,
    ),
  );

  const showRootDropZones = () =>
    props.tabs.isDraggingAnything() &&
    props.tabs.isMultiPane() &&
    props.tabs.canDropOnRoot();

  const viewDragGhost = createMemo(() => {
    const payload = props.tabs.draggingView();
    const pos = props.tabs.viewDragPos();
    if (!payload || !pos) return null;
    const maxX =
      typeof window !== "undefined"
        ? Math.max(8, window.innerWidth - 220)
        : pos.x + 12;
    const maxY =
      typeof window !== "undefined"
        ? Math.max(8, window.innerHeight - 36)
        : pos.y + 12;
    return {
      payload,
      x: Math.min(pos.x + 12, maxX),
      y: Math.min(pos.y + 12, maxY),
    };
  });

  const activeRootDrop = (): RootDropPosition | null => {
    const target = props.tabs.dropTarget();
    return target?.kind === "root" ? target.position : null;
  };

  const startSashResize = (sash: SashRect, e: MouseEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();

    const isHorizontal = sash.direction === "horizontal";
    const splitLength = Math.max(1, sash.splitLength);
    const minPx = isHorizontal ? MIN_PANE_WIDTH : MIN_PANE_HEIGHT;
    const minRatio = Math.min(0.45, minPx / splitLength);

    let lastCoord = isHorizontal ? e.clientX : e.clientY;
    setResizingSashId(sash.id);

    const onMove = (moveEvent: MouseEvent) => {
      const nextCoord = isHorizontal ? moveEvent.clientX : moveEvent.clientY;
      const deltaPx = nextCoord - lastCoord;
      if (deltaPx === 0) return;
      lastCoord = nextCoord;
      props.tabs.resizeSplit(
        sash.splitId,
        sash.index,
        deltaPx / splitLength,
        minRatio,
        minRatio,
      );
    };

    const onUp = () => {
      setResizingSashId(null);
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };

    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  return (
    <div
      ref={(el) => {
        gridEl = el;
      }}
      class={{
        "editor-grid": true,
        "is-multi-pane": props.tabs.isMultiPane(),
        "is-tab-dragging": props.tabs.isDraggingAnything(),
        "is-sash-resizing": resizingSashId() !== null,
      }}
    >
      <For each={props.tabs.paneIds()}>
        {(paneId) => {
          const rect = () => geometry().paneRects[paneId];
          const isFocused = () => props.tabs.activePaneId() === paneId;

          const paneStyle = () => {
            const r = rect();
            if (!r) {
              return {
                left: "0px",
                top: "0px",
                width: "100%",
                height: "100%",
              };
            }
            if (gridSize().width === 0 || gridSize().height === 0) {
              return {
                left: "0px",
                top: "0px",
                width: "100%",
                height: "100%",
              };
            }
            return {
              left: `${r.left}px`,
              top: `${r.top}px`,
              width: `${r.width}px`,
              height: `${r.height}px`,
            };
          };

          return (
            <section
              class={{
                "editor-grid-pane": true,
                "is-focused": isFocused(),
              }}
              style={paneStyle()}
              onMouseDown={() => props.tabs.focusPane(paneId)}
              onFocusIn={() => props.tabs.focusPane(paneId)}
            >
              <TabBar
                paneId={paneId}
                isTopEdge={rect()?.isTopEdge ?? true}
                tabs={props.tabs}
                workspace={props.workspace}
                onRequestCloseTabs={props.onRequestCloseTabs}
              />
              <EditorHost
                paneId={paneId}
                tabs={props.tabs}
                workspace={props.workspace}
                onOpenReferencesView={props.onOpenReferencesView}
                onAskBot={props.onAskBot}
                onRequestConnectRemote={props.onRequestConnectRemote}
              />
            </section>
          );
        }}
      </For>

      <For each={geometry().sashes}>
        {(sash) => {
          const isHorizontal = sash.direction === "horizontal";
          return (
            <div
              class={{
                "editor-sash": true,
                "is-horizontal": isHorizontal,
                "is-vertical": !isHorizontal,
                "is-dragging": resizingSashId() === sash.id,
              }}
              style={
                isHorizontal
                  ? {
                      left: `${sash.left - 3}px`,
                      top: `${sash.top}px`,
                      width: "7px",
                      height: `${sash.height}px`,
                    }
                  : {
                      left: `${sash.left}px`,
                      top: `${sash.top - 3}px`,
                      width: `${sash.width}px`,
                      height: "7px",
                    }
              }
              role="separator"
              aria-orientation={isHorizontal ? "vertical" : "horizontal"}
              aria-label="Resize split pane (double-click to equalize)"
              onMouseDown={(e) => startSashResize(sash, e)}
              onDblClick={() => props.tabs.resetSplitSizes(sash.splitId)}
            />
          );
        }}
      </For>

      <Show when={showRootDropZones()}>
        <For each={ROOT_DROP_POSITIONS}>
          {(pos) => (
            <div
              class={{
                "root-drop-edge": true,
                [`is-${pos}`]: true,
              }}
              data-root-drop-position={pos}
              onDragOver={(e) => {
                if (!showRootDropZones()) return;
                e.preventDefault();
                e.stopPropagation();
                if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
                const current = props.tabs.dropTarget();
                if (current?.kind !== "root" || current.position !== pos) {
                  props.tabs.setDropTarget({ kind: "root", position: pos });
                }
              }}
              onDragLeave={() => {
                const current = props.tabs.dropTarget();
                if (current?.kind === "root" && current.position === pos) {
                  props.tabs.setDropTarget(null);
                }
              }}
              onDrop={(e) => {
                if (!showRootDropZones()) return;
                e.preventDefault();
                e.stopPropagation();
                props.tabs.commitDrop({ kind: "root", position: pos });
              }}
            />
          )}
        </For>
      </Show>

      <Show when={activeRootDrop()}>
        {(pos) => (
          <div
            class={{
              "root-drop-preview": true,
              [`is-${pos()}`]: true,
            }}
          />
        )}
      </Show>

      <Show when={viewDragGhost()}>
        {(ghost) => (
          <Portal>
            <div
              class="view-drag-ghost"
              style={{
                transform: `translate3d(${ghost().x}px, ${ghost().y}px, 0)`,
              }}
            >
              <span class="view-drag-ghost-doc">{ghost().payload.docName}</span>
              <span class="view-drag-ghost-sep" aria-hidden="true">
                ·
              </span>
              <span class="view-drag-ghost-view">
                {ghost().payload.editorLabel}
              </span>
            </div>
          </Portal>
        )}
      </Show>
    </div>
  );
}
