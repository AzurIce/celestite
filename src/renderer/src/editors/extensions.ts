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

export const AUDIO_EXTENSIONS = [
  "wav",
  "mp3",
  "flac",
  "ogg",
  "oga",
  "opus",
  "m4a",
  "aac",
  "weba",
] as const;

const VIDEO_EXTENSION_SET = new Set<string>(VIDEO_EXTENSIONS);
const AUDIO_EXTENSION_SET = new Set<string>(AUDIO_EXTENSIONS);

function extractNormalizedPathExtension(rawSrc: string): string {
  const trimmed = rawSrc.trim();
  if (!trimmed) return "";
  const unwrapped =
    trimmed.startsWith("<") && trimmed.endsWith(">")
      ? trimmed.slice(1, -1).trim()
      : trimmed;
  if (!unwrapped) return "";
  const clean = unwrapped.split(/[?#]/, 1)[0] ?? "";
  if (!clean) return "";

  let pathPart = clean;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(clean)) {
    const schemeEnd = clean.indexOf("://") + 3;
    const slashIdx = clean.indexOf("/", schemeEnd);
    if (slashIdx === -1) return "";
    pathPart = clean.slice(slashIdx);
  }

  return getFileExtension(pathPart);
}

/**
 * Returns true if `rawSrc` (a workspace path or URL, optionally wrapped in
 * angle brackets or containing `?query` / `#fragment`) has a supported video
 * file extension (case-insensitive).
 */
export function isVideoPath(rawSrc: string): boolean {
  const ext = extractNormalizedPathExtension(rawSrc);
  return ext.length > 0 && VIDEO_EXTENSION_SET.has(ext);
}

/**
 * Returns true if `rawSrc` (a workspace path or URL, optionally wrapped in
 * angle brackets or containing `?query` / `#fragment`) has a supported audio
 * file extension (case-insensitive).
 */
export function isAudioPath(rawSrc: string): boolean {
  const ext = extractNormalizedPathExtension(rawSrc);
  return ext.length > 0 && AUDIO_EXTENSION_SET.has(ext);
}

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
  ...AUDIO_EXTENSIONS,
  ...PDF_EXTENSIONS,
  ...OFFICE_EXTENSIONS,
]);

export function isBinaryMediaFile(fileName: string): boolean {
  return BINARY_MEDIA_EXTENSIONS.has(getFileExtension(fileName));
}
