import { noteExtensions } from "@shared/languages";
import { getNotistClient } from "../notist/client";
import { createNotistPackageViewProviderSource } from "../notist/packageViews";
import { IrInspectorView } from "../views/IrInspectorView";
import { isNotistInspectablePath } from "../views/irTreeModel";
import type {
  DynamicEditorProviderSource,
  EditorProviderDefinition,
} from "../workbench/types";
import { AudioViewer } from "./AudioViewer";
import { CsvEditor } from "./CsvEditor";
import { EmlViewer } from "./EmlViewer";
import {
  AUDIO_EXTENSIONS,
  CSV_EXTENSIONS,
  EML_EXTENSIONS,
  IMAGE_EXTENSIONS,
  isBinaryMediaFile,
  OFFICE_EXTENSIONS,
  PDF_EXTENSIONS,
  VIDEO_EXTENSIONS,
} from "./extensions";
import { ImageViewer } from "./ImageViewer";
import { MarkdownEditor } from "./MarkdownEditor";
import { NotistEditor } from "./NotistEditor";
import { NotistPackageViewEditor } from "./NotistPackageViewEditor";
import { OfficeViewer } from "./OfficeViewer";
import { PdfViewer } from "./PdfViewer";
import { PlainTextEditor } from "./PlainTextEditor";
import { VideoViewer } from "./VideoViewer";

export const DYNAMIC_EDITOR_PROVIDER_SOURCES: readonly DynamicEditorProviderSource[] =
  [
    createNotistPackageViewProviderSource(getNotistClient, (ctx, editorId) => (
      <NotistPackageViewEditor ctx={ctx} editorId={editorId} />
    )),
  ];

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
    extensions: noteExtensions,
    render: (ctx) => <NotistEditor ctx={ctx} />,
  },
  {
    id: "markdown",
    label: "Markdown",
    role: "option",
    extensions: noteExtensions,
    render: (ctx) => <MarkdownEditor ctx={ctx} />,
  },
  {
    id: "notist-ir",
    label: "Notist IR",
    role: "option",
    isTextEditor: false,
    canOpen: (doc) => !doc.virtualUri && isNotistInspectablePath(doc.name),
    render: (ctx) => (
      <IrInspectorView workspace={ctx.workspace} editorCtx={ctx} />
    ),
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
    id: "audio",
    label: "Audio",
    role: "default",
    loadsText: false,
    extensions: AUDIO_EXTENSIONS,
    render: (ctx) => <AudioViewer ctx={ctx} />,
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
    id: "office",
    label: "Office",
    role: "default",
    loadsText: false,
    extensions: OFFICE_EXTENSIONS,
    render: (ctx) => <OfficeViewer ctx={ctx} />,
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
    canOpen: (doc) => !isBinaryMediaFile(doc.name),
    render: (ctx) => <PlainTextEditor ctx={ctx} />,
  },
];
