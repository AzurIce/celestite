import { createEffect, createSignal, onSettled, Show } from "solid-js";
import { getAssetHotReload, withAssetVersion } from "../store/assetHotReload";
import { getDocPath } from "../store/workspace";
import { getTransport } from "../transport";
import type { EditorContext, StatusItem } from "../workbench/types";
import { buildWorkspaceFileUrl, formatFileSize } from "./media";

interface ImageViewerProps {
  ctx: EditorContext;
}

const MIN_ZOOM = 0.25;
const MAX_ZOOM = 4;

export function ImageViewer(props: ImageViewerProps) {
  const [dimensions, setDimensions] = createSignal<{
    width: number;
    height: number;
  } | null>(null);
  const [fileSize, setFileSize] = createSignal<number | null>(null);
  /** `null` means fit-to-canvas; a number means explicit zoom multiplier */
  const [zoom, setZoom] = createSignal<number | null>(null);
  const [failed, setFailed] = createSignal(false);
  const [displayedUrl, setDisplayedUrl] = createSignal("");
  let displayedPath = "";

  const filePath = () => {
    const doc = props.ctx.doc();
    return doc ? getDocPath(doc) : "";
  };

  const diskRevision = () => props.ctx.doc()?.diskRevision ?? 0;
  const assetVersion = () => {
    const path = filePath();
    return path ? getAssetHotReload().getAssetVersion(path) : "";
  };

  const effectiveVersion = () => {
    const av = assetVersion();
    const dr = diskRevision();
    if (av && dr > 0) return `${av}-${dr}`;
    if (av) return av;
    return dr > 0 ? String(dr) : "";
  };

  const targetFileUrl = () => {
    const path = filePath();
    if (!path) return "";
    const base = buildWorkspaceFileUrl(path);
    const ver = effectiveVersion();
    return ver ? withAssetVersion(base, ver) : base;
  };

  createEffect(
    () => filePath(),
    (path) => {
      if (!path) return;
      return getAssetHotReload().watchAssetPath(path);
    },
  );

  // Double-buffer image reloads for the same file path so in-place overwrites
  // swap cleanly without flashing white or collapsing layout.
  createEffect(
    () => ({ path: filePath(), url: targetFileUrl() }),
    ({ path, url }) => {
      if (!path || !url) {
        displayedPath = "";
        setDisplayedUrl("");
        return;
      }
      const isSameFileReload =
        displayedPath === path && Boolean(displayedUrl()) && !failed();
      if (!isSameFileReload || typeof Image !== "function") {
        displayedPath = path;
        setDisplayedUrl(url);
        return;
      }
      let cancelled = false;
      const probe = new Image();
      const apply = () => {
        if (cancelled) return;
        displayedPath = path;
        setDisplayedUrl(url);
      };
      probe.onload = apply;
      probe.onerror = () => {
        if (!cancelled) setFailed(true);
      };
      probe.src = url;
      if (typeof probe.decode === "function") {
        void probe.decode().then(apply, () => undefined);
      }
      return () => {
        cancelled = true;
        probe.onload = null;
        probe.onerror = null;
      };
    },
  );

  const fileUrl = () => displayedUrl();

  const toggleFitZoom = () => {
    setZoom((z) => (z === null ? 1 : null));
  };

  const stepZoom = (factor: number) => {
    setZoom((prev) => {
      const base = prev ?? 1;
      const next = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, base * factor));
      return Math.round(next * 100) / 100;
    });
  };

  createEffect(
    () => ({ path: filePath(), ver: effectiveVersion() }),
    ({ path }) => {
      if (displayedPath !== path) {
        setDimensions(null);
      }
      setFileSize(null);
      setFailed(false);
      if (!path) return;
      let cancelled = false;
      void getTransport()
        .statFile(path)
        .then((info) => {
          if (!cancelled) setFileSize(info.size);
        })
        .catch(() => undefined);
      return () => {
        cancelled = true;
      };
    },
  );

  createEffect(
    () => ({
      dim: dimensions(),
      size: fileSize(),
      z: zoom(),
    }),
    ({ dim, size, z }) => {
      const items: StatusItem[] = [];
      if (dim) {
        items.push({ id: "dim", label: `${dim.width} × ${dim.height}` });
      }
      if (size !== null) {
        items.push({ id: "size", label: formatFileSize(size) });
      }
      items.push({
        id: "zoom",
        label: z === null ? "Fit" : `${Math.round(z * 100)}%`,
        title: "Toggle Fit / 100% (Ctrl/Cmd + scroll to zoom)",
        onClick: toggleFitZoom,
      });
      props.ctx.setStatusItems(items);
      return () => {
        props.ctx.setStatusItems([]);
      };
    },
  );

  onSettled(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (!props.ctx.isActivePane()) return;
      if (!(e.metaKey || e.ctrlKey)) return;
      if (e.key === "=" || e.key === "+") {
        e.preventDefault();
        stepZoom(1.25);
      } else if (e.key === "-") {
        e.preventDefault();
        stepZoom(0.8);
      } else if (e.key === "0") {
        e.preventDefault();
        setZoom(null);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      props.ctx.setStatusItems([]);
    };
  });

  const handleWheel = (e: WheelEvent) => {
    if (!(e.metaKey || e.ctrlKey)) return;
    e.preventDefault();
    stepZoom(e.deltaY < 0 ? 1.15 : 0.87);
  };

  const imgStyle = () => {
    const z = zoom();
    const dim = dimensions();
    if (z === null || !dim) return undefined;
    return {
      width: `${Math.round(dim.width * z)}px`,
      height: `${Math.round(dim.height * z)}px`,
      "max-width": "none",
      "max-height": "none",
    };
  };

  return (
    <div
      class={{ "media-stage": true, "is-zoomed": zoom() !== null }}
      onWheel={handleWheel}
      onDblClick={toggleFitZoom}
    >
      <Show
        when={!failed() && fileUrl()}
        fallback={
          <div class="media-fallback">
            <p class="media-fallback-title">Unable to display image</p>
            <p class="media-fallback-hint">{filePath()}</p>
          </div>
        }
      >
        <div class="image-frame">
          <img
            class="image-preview"
            src={fileUrl()}
            alt={props.ctx.doc()?.name ?? ""}
            style={imgStyle()}
            draggable="false"
            onLoad={(e) => {
              const el = e.currentTarget;
              setDimensions({
                width: el.naturalWidth,
                height: el.naturalHeight,
              });
            }}
            onError={() => setFailed(true)}
          />
        </div>
      </Show>
    </div>
  );
}
