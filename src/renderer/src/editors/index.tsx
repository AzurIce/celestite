import { getFileExtension } from "../store/workspace";
import type { EditorProviderDefinition } from "../workbench/types";
import { CsvEditor } from "./CsvEditor";
import { EmlViewer } from "./EmlViewer";
import { ImageViewer } from "./ImageViewer";
import { MarkdownEditor } from "./MarkdownEditor";
import { NotistEditor } from "./NotistEditor";
import { PdfViewer } from "./PdfViewer";
import { PlainTextEditor } from "./PlainTextEditor";
import { VideoViewer } from "./VideoViewer";

const IMAGE_EXTENSIONS = [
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

const VIDEO_EXTENSIONS = ["mp4", "m4v", "webm", "ogv", "mov", "mkv"] as const;

const PDF_EXTENSIONS = ["pdf"] as const;

const EML_EXTENSIONS = ["eml"] as const;

const CSV_EXTENSIONS = ["csv", "tsv"] as const;

/**
 * Binary media extensions excluded from the plain-text fallback.
 * Note: `.svg` is intentionally NOT listed here so SVG files support
 * switching between Image preview and Plain text XML source!
 */
const BINARY_MEDIA_EXTENSIONS = new Set<string>([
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
]);

/**
 * Central registry of tab content editors.
 * Resolution policy lives in `workbench/resolver.ts` and is decoupled from
 * these editor implementations.
 */
export const EDITOR_PROVIDERS: readonly EditorProviderDefinition[] = [
  {
    id: "notist",
    label: "Notist",
    role: "default",
    extensions: ["md", "markdown"],
    render: (ctx) => <NotistEditor ctx={ctx} />,
  },
  {
    id: "markdown",
    label: "Markdown",
    role: "option",
    extensions: ["md", "markdown"],
    render: (ctx) => <MarkdownEditor ctx={ctx} />,
  },
  {
    id: "image",
    label: "Image",
    role: "default",
    loadsText: false,
    extensions: IMAGE_EXTENSIONS,
    render: (ctx) => <ImageViewer ctx={ctx} />,
  },
  {
    id: "video",
    label: "Video",
    role: "default",
    loadsText: false,
    extensions: VIDEO_EXTENSIONS,
    render: (ctx) => <VideoViewer ctx={ctx} />,
  },
  {
    id: "pdf",
    label: "PDF",
    role: "default",
    loadsText: false,
    extensions: PDF_EXTENSIONS,
    render: (ctx) => <PdfViewer ctx={ctx} />,
  },
  {
    id: "eml",
    label: "Email",
    role: "default",
    loadsText: false,
    extensions: EML_EXTENSIONS,
    render: (ctx) => <EmlViewer ctx={ctx} />,
  },
  {
    id: "csv",
    label: "Table",
    role: "default",
    extensions: CSV_EXTENSIONS,
    render: (ctx) => <CsvEditor ctx={ctx} />,
  },
  {
    id: "plain-text",
    label: "Plain text",
    role: "fallback",
    canOpen: (doc) => !BINARY_MEDIA_EXTENSIONS.has(getFileExtension(doc.name)),
    render: (ctx) => <PlainTextEditor ctx={ctx} />,
  },
];
