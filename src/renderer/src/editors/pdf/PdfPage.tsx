import { TextLayer, type PDFDocumentProxy, type RenderTask } from "pdfjs-dist";
import { createEffect, createSignal, For, onSettled } from "solid-js";
import { extractPageLinks, type PdfLinkHotspot } from "./pdfjs";

export interface PdfPageProps {
  doc: PDFDocumentProxy;
  pageNumber: number;
  scale: number;
  rotation: number;
  baseWidth: number;
  baseHeight: number;
  visible: boolean;
  searchQuery: string;
  activeMatchInPage: number | null;
  invertColors: boolean;
  onMetrics: (pageNumber: number, width: number, height: number) => void;
  onNavigateDest: (dest: string | unknown[]) => void;
  onMountPage: (pageNumber: number, el: HTMLDivElement) => void;
  onUnmountPage: (pageNumber: number) => void;
}

interface TextSpanEntry {
  el: HTMLElement;
  originalText: string;
  start: number;
  end: number;
}

function applyHighlightsToSpans(
  entries: TextSpanEntry[],
  combinedLower: string,
  query: string,
  activeMatchInPage: number | null,
): HTMLElement | null {
  for (const entry of entries) {
    if (entry.el.firstElementChild) {
      entry.el.textContent = entry.originalText;
    }
  }

  const trimmed = query.trim();
  if (!trimmed || entries.length === 0) return null;

  const needle = trimmed.toLowerCase();
  const matches: Array<{ start: number; end: number; matchIndex: number }> = [];
  let cursor = 0;
  let matchIndex = 0;
  while (cursor <= combinedLower.length - needle.length) {
    const idx = combinedLower.indexOf(needle, cursor);
    if (idx === -1) break;
    matches.push({ start: idx, end: idx + needle.length, matchIndex });
    cursor = idx + needle.length;
    matchIndex++;
  }

  if (matches.length === 0) return null;

  let firstActiveMark: HTMLElement | null = null;
  let matchCursor = 0;

  for (const entry of entries) {
    if (entry.originalText.length === 0) continue;

    while (
      matchCursor < matches.length &&
      matches[matchCursor]!.end <= entry.start
    ) {
      matchCursor++;
    }

    if (
      matchCursor >= matches.length ||
      matches[matchCursor]!.start >= entry.end
    ) {
      continue;
    }

    const frag = document.createDocumentFragment();
    let localPos = 0;
    let mIdx = matchCursor;

    while (mIdx < matches.length && matches[mIdx]!.start < entry.end) {
      const m = matches[mIdx]!;
      const localStart = Math.max(0, m.start - entry.start);
      const localEnd = Math.min(entry.originalText.length, m.end - entry.start);

      if (localStart > localPos) {
        frag.appendChild(
          document.createTextNode(
            entry.originalText.slice(localPos, localStart),
          ),
        );
      }
      if (localEnd > localStart) {
        const mark = document.createElement("mark");
        const isCurrent =
          activeMatchInPage !== null && m.matchIndex === activeMatchInPage;
        mark.className = isCurrent
          ? "pdf-search-hit is-current"
          : "pdf-search-hit";
        mark.textContent = entry.originalText.slice(localStart, localEnd);
        if (isCurrent && !firstActiveMark) {
          firstActiveMark = mark;
        }
        frag.appendChild(mark);
        localPos = localEnd;
      }

      if (m.end <= entry.end) {
        mIdx++;
      } else {
        break;
      }
    }

    if (localPos < entry.originalText.length) {
      frag.appendChild(
        document.createTextNode(entry.originalText.slice(localPos)),
      );
    }

    entry.el.replaceChildren(frag);
  }

  return firstActiveMark;
}

export function PdfPage(props: PdfPageProps) {
  let wrapperEl: HTMLDivElement | undefined;
  let canvasEl: HTMLCanvasElement | undefined;
  let textLayerEl: HTMLDivElement | undefined;

  const [rendered, setRendered] = createSignal(false);
  const [links, setLinks] = createSignal<PdfLinkHotspot[]>([]);
  const [textVersion, setTextVersion] = createSignal(0);

  let activeRenderTask: RenderTask | null = null;
  let activeTextLayer: TextLayer | null = null;
  let spanEntries: TextSpanEntry[] = [];
  let combinedLower = "";
  let renderEpoch = 0;

  const displayDimensions = () => {
    const rot = ((props.rotation % 360) + 360) % 360;
    const swapped = rot === 90 || rot === 270;
    const rawW = swapped ? props.baseHeight : props.baseWidth;
    const rawH = swapped ? props.baseWidth : props.baseHeight;
    return {
      width: Math.max(1, Math.floor(rawW * props.scale)),
      height: Math.max(1, Math.floor(rawH * props.scale)),
    };
  };

  const cancelPending = () => {
    if (activeRenderTask) {
      try {
        activeRenderTask.cancel();
      } catch {
        // Ignore cancellation races
      }
      activeRenderTask = null;
    }
    if (activeTextLayer) {
      try {
        activeTextLayer.cancel();
      } catch {
        // Ignore cancellation races
      }
      activeTextLayer = null;
    }
  };

  const releaseBuffers = () => {
    cancelPending();
    if (canvasEl) {
      canvasEl.width = 0;
      canvasEl.height = 0;
    }
    if (textLayerEl) {
      textLayerEl.replaceChildren();
    }
    spanEntries = [];
    combinedLower = "";
    setLinks([]);
    setRendered(false);
  };

  onSettled(() => {
    const el = wrapperEl;
    const num = props.pageNumber;
    if (el) {
      props.onMountPage(num, el);
    }
    return () => {
      renderEpoch++;
      releaseBuffers();
      props.onUnmountPage(num);
    };
  });

  createEffect(
    () => ({
      doc: props.doc,
      pageNumber: props.pageNumber,
      scale: props.scale,
      rotation: props.rotation,
      visible: props.visible,
    }),
    ({ doc, pageNumber, scale, rotation, visible }) => {
      const epoch = ++renderEpoch;
      cancelPending();

      if (!visible) {
        releaseBuffers();
        return;
      }

      const canvas = canvasEl;
      const textDiv = textLayerEl;
      if (!canvas || !textDiv) return;

      void (async () => {
        try {
          const page = await doc.getPage(pageNumber);
          if (epoch !== renderEpoch) return;

          const baseViewport = page.getViewport({ scale: 1 });
          if (
            Math.abs(baseViewport.width - props.baseWidth) > 0.5 ||
            Math.abs(baseViewport.height - props.baseHeight) > 0.5
          ) {
            props.onMetrics(
              pageNumber,
              baseViewport.width,
              baseViewport.height,
            );
          }

          const effectiveRotation = (page.rotate + rotation) % 360;
          const viewport = page.getViewport({
            scale,
            rotation: effectiveRotation,
          });

          const dpr = Math.min(window.devicePixelRatio || 1, 2.5);
          const pixelWidth = Math.max(1, Math.floor(viewport.width * dpr));
          const pixelHeight = Math.max(1, Math.floor(viewport.height * dpr));

          canvas.width = pixelWidth;
          canvas.height = pixelHeight;
          canvas.style.width = `${Math.floor(viewport.width)}px`;
          canvas.style.height = `${Math.floor(viewport.height)}px`;

          const transform = dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : undefined;
          const renderTask = page.render({
            canvas,
            viewport,
            transform,
          });
          activeRenderTask = renderTask;

          await renderTask.promise;
          if (epoch !== renderEpoch) return;
          activeRenderTask = null;
          setRendered(true);

          // Render text selection layer
          textDiv.replaceChildren();
          const textContent = await page.getTextContent();
          if (epoch !== renderEpoch) return;

          const textLayer = new TextLayer({
            textContentSource: textContent,
            container: textDiv,
            viewport,
          });
          activeTextLayer = textLayer;
          await textLayer.render();
          if (epoch !== renderEpoch) return;
          activeTextLayer = null;

          // Index spans for fast search highlighting without re-rendering page
          const entries: TextSpanEntry[] = [];
          const parts: string[] = [];
          let offset = 0;
          for (const el of textLayer.textDivs) {
            const text = el.textContent ?? "";
            entries.push({
              el,
              originalText: text,
              start: offset,
              end: offset + text.length,
            });
            parts.push(text.toLowerCase());
            offset += text.length;
          }
          spanEntries = entries;
          combinedLower = parts.join("");
          setTextVersion((v) => v + 1);

          // Extract clickable link annotations
          const pageLinks = await extractPageLinks(page, viewport);
          if (epoch !== renderEpoch) return;
          setLinks(pageLinks);
        } catch (err) {
          if (epoch !== renderEpoch) return;
          if (
            err &&
            typeof err === "object" &&
            (err as { name?: string }).name === "RenderingCancelledException"
          ) {
            return;
          }
        }
      })();
    },
  );

  // Re-apply search highlights reactively without re-rendering canvas/TextLayer
  createEffect(
    () => ({
      query: props.searchQuery,
      active: props.activeMatchInPage,
      version: textVersion(),
    }),
    ({ query, active }) => {
      const currentMark = applyHighlightsToSpans(
        spanEntries,
        combinedLower,
        query,
        active,
      );
      if (currentMark) {
        currentMark.scrollIntoView({
          behavior: "smooth",
          block: "center",
          inline: "nearest",
        });
      }
    },
  );

  return (
    <div
      ref={(el) => {
        wrapperEl = el;
      }}
      class="pdf-page-slot"
      data-page-number={props.pageNumber}
    >
      <div
        class={{
          "pdf-page-sheet": true,
          "is-rendered": rendered(),
          "is-inverted": props.invertColors,
        }}
        style={{
          width: `${displayDimensions().width}px`,
          height: `${displayDimensions().height}px`,
          "--total-scale-factor": String(props.scale),
          "--scale-round-x": "1px",
          "--scale-round-y": "1px",
        }}
      >
        <canvas
          ref={(el) => {
            canvasEl = el;
          }}
          class="pdf-page-canvas"
        />
        <div
          ref={(el) => {
            textLayerEl = el;
          }}
          class="textLayer pdf-text-layer"
        />
        <div class="pdf-link-layer">
          <For each={links()}>
            {(link) => (
              <a
                class="pdf-link-hotspot"
                href={link.url ?? "#"}
                title={link.title}
                style={{
                  left: `${link.leftPct}%`,
                  top: `${link.topPct}%`,
                  width: `${link.widthPct}%`,
                  height: `${link.heightPct}%`,
                }}
                onClick={(e) => {
                  e.preventDefault();
                  if (link.url) {
                    window.open(link.url, "_blank", "noopener,noreferrer");
                  } else if (link.dest) {
                    props.onNavigateDest(link.dest);
                  }
                }}
              />
            )}
          </For>
        </div>
      </div>
    </div>
  );
}
