import type { TransportCapabilities } from "../../../shared/capabilities";
import type {
  CelestiteApi,
  VaultSearchOptions,
  VaultSearchResult,
} from "../../../shared/ipc";
import type {
  RenderDocumentOptions,
  RenderDocumentResponse,
  RenderedHeading,
} from "../notist/types";

export type PdfJsAssetCategory = "cmaps" | "standard_fonts" | "wasm" | "iccs";

export type OfficeWasmFormat = "docx" | "pptx" | "xlsx";

export interface AuthStatusInfo {
  authenticated: boolean;
  mode: "token" | "trusted-proxy" | "jwks" | "none" | string;
  user?: {
    mode: string;
    subject: string;
    displayName?: string;
    role?: string;
  };
  authPortalUrl?: string;
}

export interface DocumentOutlineResponse {
  relPath: string;
  headings: RenderedHeading[];
  symbols: unknown[];
}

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
  /** Direct HTTP/remote Notist document rendering (`POST /api/notist/render`). */
  renderNotistDocument?: (
    relPath: string,
    options?: RenderDocumentOptions,
  ) => Promise<RenderDocumentResponse | null>;
  /** Direct HTTP/remote outline endpoint (`GET /api/outline?path=...`). */
  getOutline?: (relPath: string) => Promise<DocumentOutlineResponse>;
  /** Subscribe to 401 auth-required notifications from HTTP transport. */
  onAuthRequired?: (listener: () => void) => () => void;
  /** Subscribe to offline-cache fallback notifications from Service Worker responses. */
  onOfflineCacheChange?: (listener: (fromCache: boolean) => void) => () => void;
  /** Web authentication helpers (token/cookie exchange). */
  auth?: {
    getStatus: () => Promise<AuthStatusInfo>;
    loginWithToken: (token: string) => Promise<{ ok: boolean; error?: string }>;
    logout: () => Promise<void>;
  };
  dispose?: () => void;
}
