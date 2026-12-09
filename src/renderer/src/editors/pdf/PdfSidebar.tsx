import type { PDFDocumentProxy, RenderTask } from "pdfjs-dist";
import { createEffect, createSignal, For, onSettled, Show } from "solid-js";
import { ChevronDownIcon, ChevronRightIcon } from "../../components/Icons";
import { isSafeExternalUrl, type PdfOutlineNode } from "./pdfjs";

export type PdfSidebarTab = "outline" | "thumbnails";

interface PdfSidebarProps {
  doc: PDFDocumentProxy;
  numPages: number;
  currentPage: number;
  rotation: number;
  outline: PdfOutlineNode[];
  invertColors: boolean;
  onJumpToPage: (pageNumber: number) => void;
  onNavigateDest: (dest: string | unknown[]) => void;
}

interface OutlineTreeItemProps {
  node: PdfOutlineNode;
  depth: number;
  onNavigateDest: (dest: string | unknown[]) => void;
}

function OutlineTreeItem(props: OutlineTreeItemProps) {
  const [expanded, setExpanded] = createSignal(props.depth < 1);
  const hasChildren = () => props.node.items.length > 0;

  const handleClick = () => {
    if (props.node.dest) {
      props.onNavigateDest(props.node.dest);
    } else if (props.node.url && isSafeExternalUrl(props.node.url)) {
      window.open(props.node.url, "_blank", "noopener,noreferrer");
    }
  };

  return (
    <div class="pdf-outline-branch">
      <div
        class="pdf-outline-row"
        style={{ "padding-left": `${8 + props.depth * 14}px` }}
      >
        <Show
          when={hasChildren()}
          fallback={<span class="pdf-outline-spacer" />}
        >
          <button
            type="button"
            class="pdf-outline-toggle"
            aria-label={expanded() ? "Collapse section" : "Expand section"}
            onClick={(e) => {
              e.stopPropagation();
              setExpanded((v) => !v);
            }}
          >
            {expanded() ? (
              <ChevronDownIcon size={11} />
            ) : (
              <ChevronRightIcon size={11} />
            )}
          </button>
        </Show>

        <button
          type="button"
          class="pdf-outline-label"
          title={props.node.title}
          onClick={handleClick}
        >
          {props.node.title}
        </button>
      </div>

      <Show when={hasChildren() && expanded()}>
        <For each={props.node.items}>
          {(child) => (
            <OutlineTreeItem
              node={child}
              depth={props.depth + 1}
              onNavigateDest={props.onNavigateDest}
            />
          )}
        </For>
      </Show>
    </div>
  );
}

interface PdfThumbnailProps {
  doc: PDFDocumentProxy;
  pageNumber: number;
  rotation: number;
  active: boolean;
  visible: boolean;
  invertColors: boolean;
  onSelect: (pageNumber: number) => void;
  onMountThumb: (pageNumber: number, el: HTMLButtonElement) => void;
  onUnmountThumb: (pageNumber: number) => void;
}

const THUMB_WIDTH = 136;

function PdfThumbnail(props: PdfThumbnailProps) {
  let buttonEl: HTMLButtonElement | undefined;
  let canvasEl: HTMLCanvasElement | undefined;
  let activeTask: RenderTask | null = null;
  let renderEpoch = 0;

  const [thumbHeight, setThumbHeight] = createSignal(176);

  const cancelTask = () => {
    if (activeTask) {
      try {
        activeTask.cancel();
      } catch {
        // Ignore cancellation
      }
      activeTask = null;
    }
  };

  onSettled(() => {
    const el = buttonEl;
    const num = props.pageNumber;
    if (el) {
      props.onMountThumb(num, el);
    }
    return () => {
      renderEpoch++;
      cancelTask();
      if (canvasEl) {
        canvasEl.width = 0;
        canvasEl.height = 0;
      }
      props.onUnmountThumb(num);
    };
  });

  createEffect(
    () => ({
      doc: props.doc,
      pageNumber: props.pageNumber,
      rotation: props.rotation,
      visible: props.visible,
    }),
    ({ doc, pageNumber, rotation, visible }) => {
      const epoch = ++renderEpoch;
      cancelTask();
      const canvas = canvasEl;
      if (!canvas) return;

      if (!visible) {
        canvas.width = 0;
        canvas.height = 0;
        return;
      }

      void (async () => {
        try {
          const page = await doc.getPage(pageNumber);
          if (epoch !== renderEpoch) return;

          const effectiveRotation = (page.rotate + rotation) % 360;
          const baseVp = page.getViewport({
            scale: 1,
            rotation: effectiveRotation,
          });
          const scale = THUMB_WIDTH / Math.max(1, baseVp.width);
          const vp = page.getViewport({
            scale,
            rotation: effectiveRotation,
          });

          const dpr = Math.min(window.devicePixelRatio || 1, 2);
          setThumbHeight(Math.max(40, Math.round(vp.height)));
          canvas.width = Math.max(1, Math.floor(vp.width * dpr));
          canvas.height = Math.max(1, Math.floor(vp.height * dpr));
          canvas.style.width = `${Math.floor(vp.width)}px`;
          canvas.style.height = `${Math.floor(vp.height)}px`;

          const transform = dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : undefined;
          const task = page.render({ canvas, viewport: vp, transform });
          activeTask = task;
          await task.promise;
          if (epoch === renderEpoch) {
            activeTask = null;
          }
        } catch {
          // Ignore cancellation/errors for thumbnail
        }
      })();
    },
  );

  return (
    <button
      ref={(el) => {
        buttonEl = el;
      }}
      type="button"
      class={{ "pdf-thumb-item": true, "is-active": props.active }}
      data-thumb-page={props.pageNumber}
      onClick={() => props.onSelect(props.pageNumber)}
    >
      <div
        class={{
          "pdf-thumb-frame": true,
          "is-inverted": props.invertColors,
        }}
        style={{
          width: `${THUMB_WIDTH}px`,
          height: `${thumbHeight()}px`,
        }}
      >
        <canvas
          ref={(el) => {
            canvasEl = el;
          }}
          class="pdf-thumb-canvas"
        />
      </div>
      <span class="pdf-thumb-number">{props.pageNumber}</span>
    </button>
  );
}

export function PdfSidebar(props: PdfSidebarProps) {
  const [tab, setTab] = createSignal<PdfSidebarTab>(
    props.outline.length > 0 ? "outline" : "thumbnails",
  );
  const [visibleThumbs, setVisibleThumbs] = createSignal<Set<number>>(
    new Set([1, 2, 3, 4, 5, 6]),
  );

  const [thumbListEl, setThumbListEl] = createSignal<HTMLDivElement | null>(
    null,
  );
  let observer: IntersectionObserver | null = null;
  const thumbElements = new Map<number, HTMLButtonElement>();

  // Switch to outline automatically when a newly opened doc has an outline
  createEffect(
    () => props.outline.length,
    (len) => {
      if (len > 0 && tab() === "thumbnails" && props.currentPage === 1) {
        setTab("outline");
      }
    },
  );

  createEffect(
    () => ({ activeTab: tab(), root: thumbListEl() }),
    ({ activeTab, root }) => {
      if (observer) {
        observer.disconnect();
        observer = null;
      }
      if (activeTab !== "thumbnails" || !root) return;

      const io = new IntersectionObserver(
        (entries) => {
          setVisibleThumbs((prev) => {
            let changed = false;
            const next = new Set(prev);
            for (const entry of entries) {
              const raw = (entry.target as HTMLElement).dataset.thumbPage;
              if (!raw) continue;
              const num = Number.parseInt(raw, 10);
              if (entry.isIntersecting) {
                if (!next.has(num)) {
                  next.add(num);
                  changed = true;
                }
              } else if (next.has(num)) {
                next.delete(num);
                changed = true;
              }
            }
            return changed ? next : prev;
          });
        },
        { root, rootMargin: "240px 0px" },
      );

      observer = io;
      for (const el of thumbElements.values()) {
        io.observe(el);
      }

      return () => {
        io.disconnect();
        if (observer === io) observer = null;
      };
    },
  );

  const handleMountThumb = (pageNumber: number, el: HTMLButtonElement) => {
    thumbElements.set(pageNumber, el);
    observer?.observe(el);
  };

  const handleUnmountThumb = (pageNumber: number) => {
    const el = thumbElements.get(pageNumber);
    if (el) {
      observer?.unobserve(el);
      thumbElements.delete(pageNumber);
    }
  };

  const pageNumbers = () =>
    Array.from({ length: props.numPages }, (_, i) => i + 1);

  return (
    <aside class="pdf-sidebar" aria-label="Document navigation">
      <div class="pdf-sidebar-tabs" role="tablist">
        <button
          type="button"
          role="tab"
          aria-selected={tab() === "outline" ? "true" : "false"}
          class={{
            "pdf-sidebar-tab": true,
            "is-active": tab() === "outline",
          }}
          onClick={() => setTab("outline")}
        >
          Outline
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab() === "thumbnails" ? "true" : "false"}
          class={{
            "pdf-sidebar-tab": true,
            "is-active": tab() === "thumbnails",
          }}
          onClick={() => setTab("thumbnails")}
        >
          Pages
        </button>
      </div>

      <Show when={tab() === "outline"}>
        <div class="pdf-outline-list">
          <Show
            when={props.outline.length > 0}
            fallback={
              <div class="pdf-sidebar-empty">No outline in this document</div>
            }
          >
            <For each={props.outline}>
              {(node) => (
                <OutlineTreeItem
                  node={node}
                  depth={0}
                  onNavigateDest={props.onNavigateDest}
                />
              )}
            </For>
          </Show>
        </div>
      </Show>

      <Show when={tab() === "thumbnails"}>
        <div
          ref={(el) => {
            setThumbListEl(el);
          }}
          class="pdf-thumb-list"
        >
          <For each={pageNumbers()}>
            {(pageNum) => (
              <PdfThumbnail
                doc={props.doc}
                pageNumber={pageNum}
                rotation={props.rotation}
                active={props.currentPage === pageNum}
                visible={visibleThumbs().has(pageNum)}
                invertColors={props.invertColors}
                onSelect={props.onJumpToPage}
                onMountThumb={handleMountThumb}
                onUnmountThumb={handleUnmountThumb}
              />
            )}
          </For>
        </div>
      </Show>
    </aside>
  );
}
