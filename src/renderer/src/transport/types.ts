import type { TransportCapabilities } from "../../../shared/capabilities";
import type {
  CelestiteApi,
  VaultSearchOptions,
  VaultSearchResult,
} from "../../../shared/ipc";
import type { TransportConnectionState } from "../../../shared/remoteVault";
import type {
  EvaluateDocumentOptions,
  EvaluateDocumentResponse,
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
  notistHtmlWasmUrl(): string;
  orcaAttachmentUrl(filename: string): string;
  isWorkspaceAssetUrl(url: string): boolean;
}

export interface CelestiteTransport extends CelestiteApi {
  readonly capabilities: TransportCapabilities;
  readonly assets: AssetUrlResolver;
  /** Current real-time connection state ("connected" for desktop-local) */
  readonly connectionState?: TransportConnectionState;
  getCapabilities: () => Promise<TransportCapabilities>;
  listAllFiles: (scope?: string) => Promise<string[]>;
  searchVault: (
    query: string,
    options?: VaultSearchOptions,
  ) => Promise<VaultSearchResult>;
  refreshCapabilities?: () => Promise<TransportCapabilities>;
  /** Subscribe to reactive capability updates (e.g. after /api/capabilities or ws:hello). */
  onCapabilitiesChanged?: (
    listener: (capabilities: TransportCapabilities) => void,
  ) => () => void;
  /** Subscribe to live WebSocket connection state changes. */
  onConnectionStateChanged?: (
    listener: (state: TransportConnectionState) => void,
  ) => () => void;
  /** Subscribe to WebSocket reconnection notifications (for replaying LSP open docs, etc.). */
  onReconnected?: (listener: () => void) => () => void;
  /**
   * Called after the user chooses "Keep my edits" on an external/409 conflict
   * so optimistic-lock writes advance their expected version to the remote baseline.
   */
  acceptConflictBaseline?: (relPath: string) => void;
  /** Returns cached optimistic-lock metadata (`mtimeMs`, `sha256`) for a file if available. */
  getCachedFileMeta?: (
    relPath: string,
  ) => { mtimeMs?: number; sha256?: string } | undefined;
  /** Direct HTTP/remote Notist document evaluation (`POST /api/notist/evaluate`). */
  evaluateNotistDocument?: (
    relPath: string,
    options?: EvaluateDocumentOptions,
  ) => Promise<EvaluateDocumentResponse | null>;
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
