import type { JSX } from "@solidjs/web";
import { getFileExtension } from "../../../shared/languages";
import { FileIcon, FolderIcon } from "./Icons";

interface FileIconProps {
  size?: number;
}

const defaultSize = 14;

export function FolderOpenIcon(props: FileIconProps) {
  return (
    <svg
      width={props.size ?? defaultSize}
      height={props.size ?? defaultSize}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.35"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <path d="M2 5a1 1 0 0 1 1-1h2.7l1.2 1.35h4.85a1 1 0 0 1 1 1v.9H4.15a1 1 0 0 0-.96.72L2 12V5Z" />
      <path d="M2.2 12.25 3.65 7.7a.75.75 0 0 1 .72-.52h9.38a.65.65 0 0 1 .62.84l-1.3 4.23a1 1 0 0 1-.95.7H3.15a.95.95 0 0 1-.95-.7Z" />
    </svg>
  );
}

export function FileMarkdownIcon(props: FileIconProps) {
  return (
    <svg
      width={props.size ?? defaultSize}
      height={props.size ?? defaultSize}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.35"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <path d="M3.75 2.25h5.5L12.5 5.5v8.25a1 1 0 0 1-1 1h-7.75a1 1 0 0 1-1-1v-10.5a1 1 0 0 1 1-1Z" />
      <path d="M9 2.25V5.75h3.5" />
      <path d="M5.25 11.75V8.5l1.65 1.85L8.55 8.5v3.25" />
      <path d="M10.5 8.5v3.25" />
    </svg>
  );
}

export function FileTextIcon(props: FileIconProps) {
  return (
    <svg
      width={props.size ?? defaultSize}
      height={props.size ?? defaultSize}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.35"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <path d="M3.75 2.25h5.5L12.5 5.5v8.25a1 1 0 0 1-1 1h-7.75a1 1 0 0 1-1-1v-10.5a1 1 0 0 1 1-1Z" />
      <path d="M9 2.25V5.75h3.5" />
      <path d="M5.25 8.75h5.5M5.25 11.25h3.75" />
    </svg>
  );
}

export function FileCodeIcon(props: FileIconProps) {
  return (
    <svg
      width={props.size ?? defaultSize}
      height={props.size ?? defaultSize}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.35"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <path d="M3.75 2.25h5.5L12.5 5.5v8.25a1 1 0 0 1-1 1h-7.75a1 1 0 0 1-1-1v-10.5a1 1 0 0 1 1-1Z" />
      <path d="M9 2.25V5.75h3.5" />
      <path d="M6.5 8.5 5 10l1.5 1.5M9.5 8.5 11 10l-1.5 1.5" />
    </svg>
  );
}

export function FileBracesIcon(props: FileIconProps) {
  return (
    <svg
      width={props.size ?? defaultSize}
      height={props.size ?? defaultSize}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.35"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <path d="M3.75 2.25h5.5L12.5 5.5v8.25a1 1 0 0 1-1 1h-7.75a1 1 0 0 1-1-1v-10.5a1 1 0 0 1 1-1Z" />
      <path d="M9 2.25V5.75h3.5" />
      <path d="M6.4 8.25c-.55 0-.75.25-.75.7v.55c0 .3-.2.5-.55.5.35 0 .55.2.55.5v.55c0 .45.2.7.75.7" />
      <path d="M9.6 8.25c.55 0 .75.25.75.7v.55c0 .3.2.5.55.5-.35 0-.55.2-.55.5v.55c0 .45-.2.7-.75.7" />
    </svg>
  );
}

export function FileImageIcon(props: FileIconProps) {
  return (
    <svg
      width={props.size ?? defaultSize}
      height={props.size ?? defaultSize}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.35"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <rect x="2.25" y="2.75" width="11.5" height="10.5" rx="1.5" />
      <circle cx="6" cy="6.25" r="1" />
      <path d="m2.75 11.25 3.1-3.1 2.4 2.4 1.9-1.9 3.1 3.1" />
    </svg>
  );
}

export function FileVideoIcon(props: FileIconProps) {
  return (
    <svg
      width={props.size ?? defaultSize}
      height={props.size ?? defaultSize}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.35"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <rect x="2.25" y="2.75" width="11.5" height="10.5" rx="1.5" />
      <path d="m6.75 5.75 4 2.25-4 2.25v-4.5Z" />
    </svg>
  );
}

export function FilePdfIcon(props: FileIconProps) {
  return (
    <svg
      width={props.size ?? defaultSize}
      height={props.size ?? defaultSize}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.35"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <path d="M3.75 2.25h5.5L12.5 5.5v8.25a1 1 0 0 1-1 1h-7.75a1 1 0 0 1-1-1v-10.5a1 1 0 0 1 1-1Z" />
      <path d="M9 2.25V5.75h3.5" />
      <path d="M5.5 12V8.5h1.6a1.15 1.15 0 0 1 0 2.3H5.5" />
      <path d="M9.6 8.5v3.5M9.6 8.5h1.4M9.6 10.25h1.15" />
    </svg>
  );
}

export function FileMailIcon(props: FileIconProps) {
  return (
    <svg
      width={props.size ?? defaultSize}
      height={props.size ?? defaultSize}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.35"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <rect x="2.25" y="3.25" width="11.5" height="9.5" rx="1.5" />
      <path d="m2.75 4.25 5.25 4.25 5.25-4.25" />
    </svg>
  );
}

export function FileTableIcon(props: FileIconProps) {
  return (
    <svg
      width={props.size ?? defaultSize}
      height={props.size ?? defaultSize}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.35"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <rect x="2.25" y="2.75" width="11.5" height="10.5" rx="1.5" />
      <path d="M2.25 6.25h11.5M2.25 9.75h11.5M6.5 2.75v10.5" />
    </svg>
  );
}

export function FileDocxIcon(props: FileIconProps) {
  return (
    <svg
      width={props.size ?? defaultSize}
      height={props.size ?? defaultSize}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.35"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <path d="M3.75 2.25h5.5L12.5 5.5v8.25a1 1 0 0 1-1 1h-7.75a1 1 0 0 1-1-1v-10.5a1 1 0 0 1 1-1Z" />
      <path d="M9 2.25V5.75h3.5" />
      <path d="M5.25 8.5 6.1 12l1.15-2.45L8.4 12l.85-3.5" />
    </svg>
  );
}

export function FilePptxIcon(props: FileIconProps) {
  return (
    <svg
      width={props.size ?? defaultSize}
      height={props.size ?? defaultSize}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.35"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <rect x="2.25" y="2.75" width="11.5" height="8" rx="1.25" />
      <path d="M8 10.75v2.75M5.5 13.5h5" />
      <path d="M5.25 5.75h5.5M5.25 8h3.25" />
    </svg>
  );
}

export function FileXlsxIcon(props: FileIconProps) {
  return (
    <svg
      width={props.size ?? defaultSize}
      height={props.size ?? defaultSize}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.35"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <path d="M3.75 2.25h5.5L12.5 5.5v8.25a1 1 0 0 1-1 1h-7.75a1 1 0 0 1-1-1v-10.5a1 1 0 0 1 1-1Z" />
      <path d="M9 2.25V5.75h3.5" />
      <path d="M5.25 8.25h5.5v4h-5.5Z" />
      <path d="M5.25 10.25h5.5M7.75 8.25v4" />
    </svg>
  );
}

export function FileAudioIcon(props: FileIconProps) {
  return (
    <svg
      width={props.size ?? defaultSize}
      height={props.size ?? defaultSize}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.35"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <path d="M6.5 11.75V4.25l6-1.25v7.5" />
      <circle cx="4.75" cy="11.75" r="1.75" />
      <circle cx="10.75" cy="10.5" r="1.75" />
    </svg>
  );
}

type IconRenderer = () => JSX.Element;

const EXTENSION_ICONS: Record<string, IconRenderer> = {
  md: () => <FileMarkdownIcon />,
  markdown: () => <FileMarkdownIcon />,
  nmd: () => <FileMarkdownIcon />,
  notmd: () => <FileMarkdownIcon />,
  pdf: () => <FilePdfIcon />,
  docx: () => <FileDocxIcon />,
  pptx: () => <FilePptxIcon />,
  xlsx: () => <FileXlsxIcon />,
  eml: () => <FileMailIcon />,
  csv: () => <FileTableIcon />,
  tsv: () => <FileTableIcon />,
  txt: () => <FileTextIcon />,
  log: () => <FileTextIcon />,
  ts: () => <FileCodeIcon />,
  tsx: () => <FileCodeIcon />,
  js: () => <FileCodeIcon />,
  jsx: () => <FileCodeIcon />,
  mjs: () => <FileCodeIcon />,
  cjs: () => <FileCodeIcon />,
  rs: () => <FileCodeIcon />,
  py: () => <FileCodeIcon />,
  go: () => <FileCodeIcon />,
  sh: () => <FileCodeIcon />,
  nix: () => <FileCodeIcon />,
  not: () => <FileCodeIcon />,
  css: () => <FileCodeIcon />,
  html: () => <FileCodeIcon />,
  json: () => <FileBracesIcon />,
  toml: () => <FileBracesIcon />,
  yaml: () => <FileBracesIcon />,
  yml: () => <FileBracesIcon />,
  xml: () => <FileBracesIcon />,
  png: () => <FileImageIcon />,
  jpg: () => <FileImageIcon />,
  jpeg: () => <FileImageIcon />,
  webp: () => <FileImageIcon />,
  gif: () => <FileImageIcon />,
  svg: () => <FileImageIcon />,
  bmp: () => <FileImageIcon />,
  ico: () => <FileImageIcon />,
  avif: () => <FileImageIcon />,
  mp4: () => <FileVideoIcon />,
  m4v: () => <FileVideoIcon />,
  webm: () => <FileVideoIcon />,
  ogv: () => <FileVideoIcon />,
  mov: () => <FileVideoIcon />,
  mkv: () => <FileVideoIcon />,
  avi: () => <FileVideoIcon />,
  wav: () => <FileAudioIcon />,
  mp3: () => <FileAudioIcon />,
  flac: () => <FileAudioIcon />,
  ogg: () => <FileAudioIcon />,
  oga: () => <FileAudioIcon />,
  opus: () => <FileAudioIcon />,
  m4a: () => <FileAudioIcon />,
  aac: () => <FileAudioIcon />,
  weba: () => <FileAudioIcon />,
};

export function renderFileTypeIcon(fileName: string): JSX.Element {
  const ext = getFileExtension(fileName);
  const renderer = EXTENSION_ICONS[ext];
  return renderer ? renderer() : <FileIcon />;
}

export function renderFolderTypeIcon(expanded: boolean): JSX.Element {
  return expanded ? <FolderOpenIcon /> : <FolderIcon />;
}
