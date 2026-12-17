import { getFileExtension } from "../../../shared/languages";
import { OFFICE_EXTENSIONS } from "./office/officeModel";

export const IMAGE_EXTENSIONS = [
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "svg",
  "bmp",
  "ico",
  "avif",
] as const;

export const VIDEO_EXTENSIONS = [
  "mp4",
  "m4v",
  "webm",
  "ogv",
  "mov",
  "mkv",
] as const;

export const PDF_EXTENSIONS = ["pdf"] as const;

export const EML_EXTENSIONS = ["eml"] as const;

export const CSV_EXTENSIONS = ["csv", "tsv"] as const;

export { OFFICE_EXTENSIONS };

/**
 * Binary extensions excluded from the plain-text fallback.
 * Note: `.svg` is intentionally NOT listed here so SVG files support
 * switching between Image preview and Plain text XML source.
 */
export const BINARY_MEDIA_EXTENSIONS = new Set<string>([
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "bmp",
  "ico",
  "avif",
  ...VIDEO_EXTENSIONS,
  ...PDF_EXTENSIONS,
  ...OFFICE_EXTENSIONS,
]);

export function isBinaryMediaFile(fileName: string): boolean {
  return BINARY_MEDIA_EXTENSIONS.has(getFileExtension(fileName));
}
