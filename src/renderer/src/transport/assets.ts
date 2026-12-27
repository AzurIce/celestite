import type {
  AssetUrlResolver,
  OfficeWasmFormat,
  PdfJsAssetCategory,
} from "./types";

export function encodeRelPathForUrl(relPath: string): string {
  return relPath
    .replace(/^\/+/, "")
    .split("/")
    .map((seg) => encodeURIComponent(seg))
    .join("/");
}

function appendQuery(url: string, query?: string): string {
  if (!query) return url;
  const clean = query.startsWith("?") ? query : `?${query}`;
  return `${url}${clean}`;
}

export function createElectronAssetUrlResolver(): AssetUrlResolver {
  return {
    workspaceFileUrl(relPath: string, query?: string): string {
      const url = `celestite-file://workspace/${encodeRelPathForUrl(relPath)}`;
      return appendQuery(url, query);
    },
    notistAssetBaseUrl(): string {
      return "celestite-file://workspace/";
    },
    pdfjsAssetBaseUrl(category: PdfJsAssetCategory): string {
      return `celestite-file://pdfjs/${category}/`;
    },
    ooxmlWasmUrl(format: OfficeWasmFormat): string {
      return `celestite-file://ooxml/${format}_parser_bg.wasm`;
    },
    notistHtmlWasmUrl(): string {
      return "celestite-file://notist-wasm/notist_html_wasm_bg.wasm";
    },
    orcaAttachmentUrl(filename: string): string {
      return `celestite-file://orca-attachment/${encodeURIComponent(filename)}`;
    },
    isWorkspaceAssetUrl(url: string): boolean {
      return url.trim().toLowerCase().startsWith("celestite-file://");
    },
  };
}

export interface HttpAssetUrlResolverOptions {
  /**
   * When running inside Electron connected to a remote server, bundled static
   * PDF.js and OOXML WASM assets are still served locally via `celestite-file://`
   * while workspace files & Orca attachments resolve to `<remoteOrigin>/api/...`.
   */
  localBundledAssets?: boolean;
}

export function createHttpAssetUrlResolver(
  baseUrl = "",
  options: HttpAssetUrlResolverOptions = {},
): AssetUrlResolver {
  const prefix = baseUrl.trim().replace(/\/+$/, "");
  const filesPrefix = `${prefix}/api/files/`;
  const useLocalBundled = Boolean(options.localBundledAssets);

  return {
    workspaceFileUrl(relPath: string, query?: string): string {
      const url = `${filesPrefix}${encodeRelPathForUrl(relPath)}`;
      return appendQuery(url, query);
    },
    notistAssetBaseUrl(): string {
      return filesPrefix;
    },
    pdfjsAssetBaseUrl(category: PdfJsAssetCategory): string {
      return useLocalBundled
        ? `celestite-file://pdfjs/${category}/`
        : `${prefix}/pdfjs/${category}/`;
    },
    ooxmlWasmUrl(format: OfficeWasmFormat): string {
      return useLocalBundled
        ? `celestite-file://ooxml/${format}_parser_bg.wasm`
        : `${prefix}/ooxml/${format}_parser_bg.wasm`;
    },
    notistHtmlWasmUrl(): string {
      return useLocalBundled
        ? "celestite-file://notist-wasm/notist_html_wasm_bg.wasm"
        : `${prefix}/notist-wasm/notist_html_wasm_bg.wasm`;
    },
    orcaAttachmentUrl(filename: string): string {
      return `${prefix}/api/orca/attachments/${encodeURIComponent(filename)}`;
    },
    isWorkspaceAssetUrl(url: string): boolean {
      const trimmed = url.trim();
      const lower = trimmed.toLowerCase();
      if (lower.startsWith("celestite-file://")) return true;
      if (trimmed.startsWith("/api/files/")) return true;
      if (prefix && trimmed.startsWith(filesPrefix)) return true;
      return false;
    },
  };
}
