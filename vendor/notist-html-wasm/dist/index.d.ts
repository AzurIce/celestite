export * from "./types.js";
import type {
  AttrsWire,
  BlockWire,
  CodeBlockRef,
  DataStructWire,
  DataWire,
  DocumentHeading,
  InlineWire,
  RenderDocumentOptions,
  RenderDocumentResult,
  RenderOptions,
  VisibleAnchors,
} from "./types.js";

export declare function initNotistHtml(
  input?: RequestInfo | URL | Response | BufferSource | WebAssembly.Module,
): Promise<void>;
export declare function makePrehighlightKey(lang: string, text: string): string;
export declare function sectionize(doc: BlockWire | string): BlockWire;
export declare function collectHeadings(
  doc: BlockWire | string,
  source?: string,
): DocumentHeading[];
export declare function collectVisibleAnchors(
  doc: BlockWire | string,
  source?: string,
): VisibleAnchors;
export declare function collectCodeBlocks(
  doc: BlockWire | string,
): CodeBlockRef[];
export declare function renderDocument(
  doc: BlockWire | string,
  options?: RenderDocumentOptions,
): RenderDocumentResult;
export declare function renderBlock(
  block: BlockWire | string,
  options?: RenderOptions,
): string;
export declare function renderInline(
  inline: InlineWire | string,
  options?: RenderOptions,
): string;
export declare function getStatusCss(): string;
export declare function headingSlug(text: string): string;
export declare function webComponentTag(moduleRel: string, name: string): string;
export declare function packageComponentTag(pkgSlug: string, name: string): string;
export declare function isSafeUrl(url: string): boolean;
export declare function readAttrDict(node: {
  attrs?: AttrsWire;
}): Record<string, DataWire>;
export declare function readAnnotations(
  node: { attrs?: AttrsWire },
  typeId?: string,
): DataStructWire[];
