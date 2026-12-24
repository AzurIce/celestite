import {
  getDocument,
  GlobalWorkerOptions,
  PasswordResponses,
  type PageViewport,
  type PDFDocumentLoadingTask,
  type PDFDocumentProxy,
  type PDFPageProxy,
} from "pdfjs-dist";
import pdfWorkerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import { getTransport } from "../../transport";

let workerConfigured = false;

export function ensurePdfWorker(): void {
  if (workerConfigured) return;
  GlobalWorkerOptions.workerSrc = pdfWorkerUrl;
  workerConfigured = true;
}

export interface PdfOutlineNode {
  title: string;
  dest: string | unknown[] | null;
  url: string | null;
  items: PdfOutlineNode[];
}

export interface PdfLinkHotspot {
  id: string;
  leftPct: number;
  topPct: number;
  widthPct: number;
  heightPct: number;
  url: string | null;
  dest: string | unknown[] | null;
  title: string;
}

export function createPdfLoadingTask(
  url: string,
  password?: string,
): PDFDocumentLoadingTask {
  ensurePdfWorker();
  const assets = getTransport().assets;
  return getDocument({
    url,
    cMapUrl: assets.pdfjsAssetBaseUrl("cmaps"),
    cMapPacked: true,
    standardFontDataUrl: assets.pdfjsAssetBaseUrl("standard_fonts"),
    wasmUrl: assets.pdfjsAssetBaseUrl("wasm"),
    iccUrl: assets.pdfjsAssetBaseUrl("iccs"),
    password,
  });
}

export function isPasswordError(
  err: unknown,
): { needed: boolean; incorrect: boolean } | null {
  if (!err || typeof err !== "object") return null;
  const rec = err as { name?: unknown; code?: unknown };
  if (rec.name !== "PasswordException") return null;
  return {
    needed: rec.code === PasswordResponses.NEED_PASSWORD,
    incorrect: rec.code === PasswordResponses.INCORRECT_PASSWORD,
  };
}

export async function resolveDestinationPage(
  doc: PDFDocumentProxy,
  dest: string | unknown[] | null,
): Promise<number | null> {
  if (!dest) return null;
  let explicit: unknown[] | null = null;
  if (typeof dest === "string") {
    explicit = await doc.getDestination(dest);
  } else if (Array.isArray(dest)) {
    explicit = dest;
  }
  if (!explicit || explicit.length === 0) return null;

  const ref = explicit[0];
  if (typeof ref === "number" && Number.isInteger(ref)) {
    const pageNum = ref + 1;
    return pageNum >= 1 && pageNum <= doc.numPages ? pageNum : null;
  }
  if (ref && typeof ref === "object") {
    try {
      const idx = await doc.getPageIndex(
        ref as Parameters<PDFDocumentProxy["getPageIndex"]>[0],
      );
      const pageNum = idx + 1;
      return pageNum >= 1 && pageNum <= doc.numPages ? pageNum : null;
    } catch {
      return null;
    }
  }
  return null;
}

type RawOutlineItem = {
  title: string;
  dest: string | unknown[] | null;
  url: string | null;
  items: RawOutlineItem[];
};

function mapOutlineItems(items: RawOutlineItem[]): PdfOutlineNode[] {
  return items.map((item) => ({
    title: item.title || "Untitled",
    dest: item.dest ?? null,
    url: item.url ?? null,
    items: Array.isArray(item.items) ? mapOutlineItems(item.items) : [],
  }));
}

export async function extractPdfOutline(
  doc: PDFDocumentProxy,
): Promise<PdfOutlineNode[]> {
  try {
    const raw = await doc.getOutline();
    if (!raw || raw.length === 0) return [];
    return mapOutlineItems(raw as RawOutlineItem[]);
  } catch {
    return [];
  }
}

export function isSafeExternalUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return (
      parsed.protocol === "http:" ||
      parsed.protocol === "https:" ||
      parsed.protocol === "mailto:"
    );
  } catch {
    return false;
  }
}

export async function extractPageLinks(
  page: PDFPageProxy,
  viewport: PageViewport,
): Promise<PdfLinkHotspot[]> {
  try {
    const annotations = await page.getAnnotations({ intent: "display" });
    if (!annotations || annotations.length === 0) return [];
    const results: PdfLinkHotspot[] = [];
    const vpWidth = viewport.width;
    const vpHeight = viewport.height;
    if (vpWidth <= 0 || vpHeight <= 0) return [];

    for (let i = 0; i < annotations.length; i++) {
      const annot = annotations[i] as {
        id?: string;
        subtype?: string;
        rect?: [number, number, number, number];
        url?: string;
        unsafeUrl?: string;
        dest?: string | unknown[];
      };
      if (annot.subtype !== "Link" || !Array.isArray(annot.rect)) continue;

      const rawUrl = annot.url ?? annot.unsafeUrl ?? null;
      const safeUrl = rawUrl && isSafeExternalUrl(rawUrl) ? rawUrl : null;
      const dest = annot.dest ?? null;
      if (!safeUrl && !dest) continue;

      const [rx1, ry1, rx2, ry2] = annot.rect;
      const [x1, y1] = viewport.convertToViewportPoint(rx1, ry1) as [
        number,
        number,
      ];
      const [x2, y2] = viewport.convertToViewportPoint(rx2, ry2) as [
        number,
        number,
      ];
      const left = Math.min(x1, x2);
      const top = Math.min(y1, y2);
      const width = Math.abs(x2 - x1);
      const height = Math.abs(y2 - y1);
      if (width < 1 || height < 1) continue;

      results.push({
        id: annot.id ?? `link-${i}`,
        leftPct: (left / vpWidth) * 100,
        topPct: (top / vpHeight) * 100,
        widthPct: (width / vpWidth) * 100,
        heightPct: (height / vpHeight) * 100,
        url: safeUrl,
        dest,
        title: safeUrl ?? "Jump to section",
      });
    }
    return results;
  } catch {
    return [];
  }
}
