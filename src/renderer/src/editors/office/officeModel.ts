import type { FileStatInfo } from "@shared/ipc";
import { getFileExtension } from "../../../../shared/languages";
import { getTransport } from "../../transport";

export type OfficeFormat = "docx" | "pptx" | "xlsx";

export const OFFICE_EXTENSIONS = ["docx", "pptx", "xlsx"] as const;

export const MIN_OFFICE_ZOOM = 0.25;
export const MAX_OFFICE_ZOOM = 4;
export const OFFICE_ZOOM_STEP_FACTOR = 1.2;
export const OFFICE_ZOOM_PRESETS = [0.5, 0.75, 1, 1.25, 1.5, 2, 3] as const;

export type OfficeZoomMode = "fit-width" | "fit-page" | "custom";

export interface OfficeErrorDisplay {
  title: string;
  detail: string;
}

export function getOfficeFormatFromName(fileName: string): OfficeFormat | null {
  const ext = getFileExtension(fileName);
  if (ext === "docx" || ext === "pptx" || ext === "xlsx") {
    return ext;
  }
  return null;
}

export function getOfficeFormatLabel(format: OfficeFormat): string {
  switch (format) {
    case "docx":
      return "DOCX";
    case "pptx":
      return "PPTX";
    case "xlsx":
      return "XLSX";
  }
}

export function getOfficeFormatNoun(format: OfficeFormat): string {
  switch (format) {
    case "docx":
      return "Word document";
    case "pptx":
      return "presentation";
    case "xlsx":
      return "spreadsheet";
  }
}

export function getOfficeWasmUrl(format: OfficeFormat): string {
  return getTransport().assets.ooxmlWasmUrl(format);
}

export function clampOfficeZoom(scale: number): number {
  if (!Number.isFinite(scale) || scale <= 0) return 1;
  const clamped = Math.max(MIN_OFFICE_ZOOM, Math.min(MAX_OFFICE_ZOOM, scale));
  return Math.round(clamped * 100) / 100;
}

export function stepOfficeZoom(
  currentScale: number,
  direction: "in" | "out",
  factor = OFFICE_ZOOM_STEP_FACTOR,
): number {
  const base =
    Number.isFinite(currentScale) && currentScale > 0 ? currentScale : 1;
  const next = direction === "in" ? base * factor : base / factor;
  return clampOfficeZoom(next);
}

export function formatOfficeZoomPercent(scale: number): string {
  const safe = Number.isFinite(scale) && scale > 0 ? scale : 1;
  return `${Math.round(safe * 100)}%`;
}

export function getOfficeZoomSelectValue(
  mode: OfficeZoomMode,
  scale: number,
): string {
  if (mode !== "custom") return mode;
  const rounded = Math.round(scale * 100) / 100;
  const preset = OFFICE_ZOOM_PRESETS.find((p) => Math.abs(p - rounded) < 0.005);
  return preset ? String(preset) : "custom";
}

export function clampZeroBasedIndex(index: number, total: number): number {
  if (!Number.isFinite(total) || total <= 0) return 0;
  const max = Math.floor(total) - 1;
  if (!Number.isFinite(index)) return 0;
  return Math.max(0, Math.min(max, Math.round(index)));
}

export function parseOneBasedIndexInput(
  raw: string,
  total: number,
): number | null {
  if (total <= 0) return null;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number.parseInt(trimmed, 10);
  if (Number.isNaN(parsed)) return null;
  return clampZeroBasedIndex(parsed - 1, total);
}

export function stepSearchMatchIndex(
  currentIndex: number,
  totalMatches: number,
  delta: number,
): number {
  if (totalMatches <= 0) return 0;
  const safeCurrent = Math.max(0, Math.min(totalMatches - 1, currentIndex));
  return (((safeCurrent + delta) % totalMatches) + totalMatches) % totalMatches;
}

export function shouldReloadForStatChange(
  prev: FileStatInfo | null,
  next: FileStatInfo,
): boolean {
  if (!prev) return false;
  return prev.mtimeMs !== next.mtimeMs || prev.size !== next.size;
}

export function formatOfficeError(
  err: unknown,
  format: OfficeFormat,
): OfficeErrorDisplay {
  const noun = getOfficeFormatNoun(format);
  const code =
    err && typeof err === "object" && "code" in err
      ? String((err as { code?: unknown }).code ?? "")
      : "";
  const rawMessage =
    err instanceof Error ? err.message : typeof err === "string" ? err : "";

  switch (code) {
    case "encrypted":
    case "invalid-password":
    case "unsupported-encryption":
      return {
        title: `Encrypted ${noun}`,
        detail:
          "Password-protected Office files cannot be previewed directly. Open this file in an external Office app instead.",
      };
    case "legacy-binary-format":
      return {
        title: `Legacy binary ${noun}`,
        detail:
          "This file uses a legacy binary Office format rather than OOXML. Open it externally to view or convert it.",
      };
    case "not-ooxml":
      return {
        title: `Invalid ${getOfficeFormatLabel(format)} file`,
        detail:
          "This file is corrupted or is not a valid Office Open XML document.",
      };
    case "unsupported-content":
      return {
        title: `Unsupported ${noun}`,
        detail:
          rawMessage ||
          "This document uses features that cannot be previewed here. Try opening it externally.",
      };
    default:
      return {
        title: `Unable to preview ${noun}`,
        detail:
          rawMessage ||
          `Failed to parse or render this ${getOfficeFormatLabel(format)} file.`,
      };
  }
}

export interface DisposableHandle {
  destroy(): void;
}

export interface OfficeLoadTicket {
  readonly id: number;
  readonly signal: AbortSignal;
  isCurrent(): boolean;
  commit(handle: DisposableHandle): boolean;
}

/**
 * Coordinates async document loads so rapid tab switches or external file
 * reloads abort in-flight requests and immediately destroy stale viewers.
 */
export function createOfficeLoadController() {
  let seq = 0;
  let activeAbort: AbortController | null = null;
  let activeHandle: DisposableHandle | null = null;

  const disposeActive = () => {
    if (activeHandle) {
      const toDestroy = activeHandle;
      activeHandle = null;
      try {
        toDestroy.destroy();
      } catch {
        // Ignore teardown errors from partially initialized viewers
      }
    }
  };

  const begin = (): OfficeLoadTicket => {
    seq += 1;
    const id = seq;
    activeAbort?.abort();
    const controller = new AbortController();
    activeAbort = controller;

    return {
      id,
      signal: controller.signal,
      isCurrent: () => id === seq && !controller.signal.aborted,
      commit: (handle: DisposableHandle) => {
        if (id !== seq || controller.signal.aborted) {
          try {
            handle.destroy();
          } catch {
            // Ignore teardown errors for superseded handle
          }
          return false;
        }
        disposeActive();
        activeHandle = handle;
        return true;
      },
    };
  };

  const cancel = () => {
    seq += 1;
    activeAbort?.abort();
    activeAbort = null;
    disposeActive();
  };

  return {
    begin,
    cancel,
    getActive: () => activeHandle,
  };
}
