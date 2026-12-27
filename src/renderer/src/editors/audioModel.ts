import { getFileExtension } from "../../../shared/languages";
import type { StatusItem } from "../workbench/types";
import { formatDuration, formatFileSize } from "./media";

export interface AudioViewerMeta {
  format: string;
  duration: number | null;
  fileSize: number | null;
}

export interface AudioPlaybackRestoreState {
  wasPlaying: boolean;
  currentTime: number;
  volume: number;
  muted: boolean;
  playbackRate: number;
}

export function getAudioFormatLabel(fileNameOrPath: string): string {
  const ext = getFileExtension(fileNameOrPath);
  return ext ? ext.toUpperCase() : "AUDIO";
}

export function buildAudioStatusItems(meta: AudioViewerMeta): StatusItem[] {
  const items: StatusItem[] = [];
  if (meta.format) {
    items.push({ id: "format", label: meta.format });
  }
  if (meta.duration !== null) {
    items.push({ id: "duration", label: formatDuration(meta.duration) });
  }
  if (meta.fileSize !== null) {
    items.push({ id: "size", label: formatFileSize(meta.fileSize) });
  }
  return items;
}

export function buildAudioMetaSummary(meta: AudioViewerMeta): string {
  return buildAudioStatusItems(meta)
    .map((item) => item.label)
    .join(" · ");
}

export function computeClampedAudioRestoreTime(
  prevTime: number,
  nextDuration: number,
): number | null {
  if (
    !Number.isFinite(prevTime) ||
    prevTime <= 0 ||
    !Number.isFinite(nextDuration) ||
    nextDuration <= 0
  ) {
    return null;
  }
  return Math.min(prevTime, Math.max(0, nextDuration - 0.05));
}
