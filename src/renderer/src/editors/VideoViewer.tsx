import { createEffect, createSignal, onSettled, Show } from "solid-js";
import { getDocPath } from "../store/workspace";
import { getTransport } from "../transport";
import type { EditorContext, StatusItem } from "../workbench/types";
import { buildWorkspaceFileUrl, formatDuration, formatFileSize } from "./media";

interface VideoViewerProps {
  ctx: EditorContext;
}

export function VideoViewer(props: VideoViewerProps) {
  const [dimensions, setDimensions] = createSignal<{
    width: number;
    height: number;
  } | null>(null);
  const [duration, setDuration] = createSignal<number | null>(null);
  const [fileSize, setFileSize] = createSignal<number | null>(null);
  const [failed, setFailed] = createSignal(false);

  const filePath = () => {
    const doc = props.ctx.doc();
    return doc ? getDocPath(doc) : "";
  };

  const diskRevision = () => props.ctx.doc()?.diskRevision ?? 0;

  const fileUrl = () => {
    const path = filePath();
    if (!path) return "";
    const base = buildWorkspaceFileUrl(path);
    const rev = diskRevision();
    return rev > 0 ? `${base}?v=${rev}` : base;
  };

  createEffect(
    () => ({ path: filePath(), rev: diskRevision() }),
    ({ path }) => {
      setDimensions(null);
      setDuration(null);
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
      dur: duration(),
      size: fileSize(),
    }),
    ({ dim, dur, size }) => {
      const items: StatusItem[] = [];
      if (dim && dim.width > 0 && dim.height > 0) {
        items.push({ id: "dim", label: `${dim.width} × ${dim.height}` });
      }
      if (dur !== null) {
        items.push({ id: "duration", label: formatDuration(dur) });
      }
      if (size !== null) {
        items.push({ id: "size", label: formatFileSize(size) });
      }
      props.ctx.setStatusItems(items);
      return () => {
        props.ctx.setStatusItems([]);
      };
    },
  );

  onSettled(() => {
    return () => {
      props.ctx.setStatusItems([]);
    };
  });

  return (
    <div class="media-stage">
      <Show
        when={!failed() && fileUrl()}
        fallback={
          <div class="media-fallback">
            <p class="media-fallback-title">Unable to play video</p>
            <p class="media-fallback-hint">
              This file format or codec may not be supported by Chromium
            </p>
          </div>
        }
      >
        <div class="video-frame">
          <video
            class="video-player"
            src={fileUrl()}
            controls
            preload="metadata"
            onLoadedMetadata={(e) => {
              const el = e.currentTarget;
              setDimensions({
                width: el.videoWidth,
                height: el.videoHeight,
              });
              if (Number.isFinite(el.duration)) {
                setDuration(el.duration);
              }
            }}
            onError={() => setFailed(true)}
          />
        </div>
      </Show>
    </div>
  );
}
