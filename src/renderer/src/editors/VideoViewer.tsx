import { createEffect, createSignal, onSettled, Show } from "solid-js";
import { getAssetHotReload, withAssetVersion } from "../store/assetHotReload";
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
  let videoEl: HTMLVideoElement | undefined;
  let lastLoadedPath = "";
  let pendingRestore: {
    wasPlaying: boolean;
    currentTime: number;
    volume: number;
    muted: boolean;
    playbackRate: number;
  } | null = null;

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

  const fileUrl = () => {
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

  createEffect(
    () => ({ path: filePath(), ver: effectiveVersion() }),
    ({ path }) => {
      const isSameFileReload = lastLoadedPath === path && Boolean(videoEl);
      if (isSameFileReload && videoEl) {
        pendingRestore = {
          wasPlaying: !videoEl.paused && !videoEl.ended,
          currentTime: Number.isFinite(videoEl.currentTime)
            ? videoEl.currentTime
            : 0,
          volume: videoEl.volume,
          muted: videoEl.muted,
          playbackRate: videoEl.playbackRate,
        };
      } else {
        pendingRestore = null;
        setDimensions(null);
        setDuration(null);
      }
      lastLoadedPath = path;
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
            ref={(el) => {
              videoEl = el;
            }}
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
              const restore = pendingRestore;
              pendingRestore = null;
              if (restore) {
                try {
                  el.volume = restore.volume;
                  el.muted = restore.muted;
                  el.playbackRate = restore.playbackRate;
                  if (
                    restore.currentTime > 0 &&
                    Number.isFinite(el.duration) &&
                    el.duration > 0
                  ) {
                    el.currentTime = Math.min(
                      restore.currentTime,
                      Math.max(0, el.duration - 0.05),
                    );
                  }
                  if (restore.wasPlaying) {
                    void el.play().catch(() => undefined);
                  }
                } catch {
                  // Ignore restore errors on partial/non-seekable streams
                }
              }
            }}
            onError={() => setFailed(true)}
          />
        </div>
      </Show>
    </div>
  );
}
