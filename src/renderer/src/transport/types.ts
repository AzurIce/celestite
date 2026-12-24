import type { TransportCapabilities } from "../../../shared/capabilities";
import type {
  CelestiteApi,
  VaultSearchOptions,
  VaultSearchResult,
} from "../../../shared/ipc";

export type PdfJsAssetCategory = "cmaps" | "standard_fonts" | "wasm" | "iccs";

export type OfficeWasmFormat = "docx" | "pptx" | "xlsx";

export interface AssetUrlResolver {
  workspaceFileUrl(relPath: string, query?: string): string;
  notistAssetBaseUrl(): string;
  pdfjsAssetBaseUrl(category: PdfJsAssetCategory): string;
  ooxmlWasmUrl(format: OfficeWasmFormat): string;
  orcaAttachmentUrl(filename: string): string;
  isWorkspaceAssetUrl(url: string): boolean;
}

export interface CelestiteTransport extends CelestiteApi {
  readonly capabilities: TransportCapabilities;
  readonly assets: AssetUrlResolver;
  getCapabilities: () => Promise<TransportCapabilities>;
  listAllFiles: (scope?: string) => Promise<string[]>;
  searchVault: (
    query: string,
    options?: VaultSearchOptions,
  ) => Promise<VaultSearchResult>;
  refreshCapabilities?: () => Promise<TransportCapabilities>;
  dispose?: () => void;
}
