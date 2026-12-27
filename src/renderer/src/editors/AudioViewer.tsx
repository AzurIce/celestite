import { createEffect, createSignal, onSettled, Show } from "solid-js";
import { FileAudioIcon } from "../components/FileIcons";
import { getAssetHotReload, withAssetVersion } from "../store/assetHotReload";
import { getDocPath } from "../store/workspace";
import { getTransport } from "../transport";
import type { EditorContext } from "../workbench/types";
import {
  buildAudioMetaSummary,
  buildAudioStatusItems,
  computeClampedAudioRestoreTime,
  getAudioFormatLabel,
  type AudioPlaybackRestoreState,
} from "./audioModel";
import { buildWorkspaceFileUrl } from "./media";

interface AudioViewerProps {
  ctx: EditorContext;
}

export function AudioViewer(props: AudioViewerProps) {
  const [duration, setDuration] = createSignal<number | null>(null);
  const [fileSize, setFileSize] = createSignal<number | null>(null);
  const [failed, setFailed] = createSignal(false);
  let audioEl: HTMLAudioElement | undefined;
  let lastLoadedPath = "";
  let pendingRestore: AudioPlaybackRestoreState | null = null;

  const filePath = () => {
    const doc = props.ctx.doc();
    return doc ? getDocPath(doc) : "";
  };

  const fileName = () => props.ctx.doc()?.name ?? "";

  const formatLabel = () => getAudioFormatLabel(fileName() || filePath());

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
      const isSameFileReload = lastLoadedPath === path && Boolean(audioEl);
      if (isSameFileReload && audioEl) {
        pendingRestore = {
          wasPlaying: !audioEl.paused && !audioEl.ended,
          currentTime: Number.isFinite(audioEl.currentTime)
            ? audioEl.currentTime
            : 0,
          volume: audioEl.volume,
          muted: audioEl.muted,
          playbackRate: audioEl.playbackRate,
        };
      } else {
        pendingRestore = null;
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
      format: formatLabel(),
      duration: duration(),
      fileSize: fileSize(),
    }),
    (meta) => {
      props.ctx.setStatusItems(buildAudioStatusItems(meta));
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

  const metaSummary = () =>
    buildAudioMetaSummary({
      format: formatLabel(),
      duration: duration(),
      fileSize: fileSize(),
    });

  return (
    <div class="media-stage">
      <Show
        when={!failed() && fileUrl()}
        fallback={
          <div class="media-fallback">
            <p class="media-fallback-title">Unable to play audio</p>
            <p class="media-fallback-hint">
              This file format or codec may not be supported by Chromium
            </p>
          </div>
        }
      >
        <div class="audio-card">
          <div class="audio-card-header">
            <span class="audio-card-icon" aria-hidden="true">
              <FileAudioIcon size={20} />
            </span>
            <div class="audio-card-info">
              <div class="audio-card-title" title={fileName()}>
                {fileName() || filePath()}
              </div>
              <Show when={metaSummary()}>
                <div class="audio-card-meta">{metaSummary()}</div>
              </Show>
            </div>
          </div>
          <audio
            ref={(el) => {
              audioEl = el;
            }}
            class="audio-player"
            src={fileUrl()}
            controls
            preload="metadata"
            onLoadedMetadata={(e) => {
              const el = e.currentTarget;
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
                  const clamped = computeClampedAudioRestoreTime(
                    restore.currentTime,
                    el.duration,
                  );
                  if (clamped !== null) {
                    el.currentTime = clamped;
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
