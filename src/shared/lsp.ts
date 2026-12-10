export interface LspPosition {
  /** 0-based line number */
  line: number;
  /** 0-based UTF-16 code unit offset within the line */
  character: number;
}

export interface LspRange {
  start: LspPosition;
  end: LspPosition;
}

export interface LspLocation {
  uri: string;
  range: LspRange;
}

export interface LspLocationLink {
  originSelectionRange?: LspRange;
  targetUri: string;
  targetRange: LspRange;
  targetSelectionRange: LspRange;
}

export type LspDefinitionResult =
  LspLocation | LspLocation[] | LspLocationLink[] | null;

export type LspDiagnosticSeverity = 1 | 2 | 3 | 4;

export interface LspDiagnostic {
  range: LspRange;
  severity?: LspDiagnosticSeverity;
  code?: string | number;
  source?: string;
  message: string;
}

export interface LspPublishDiagnosticsParams {
  uri: string;
  version?: number;
  diagnostics: LspDiagnostic[];
}

export interface LspMarkupContent {
  kind: "plaintext" | "markdown" | string;
  value: string;
}

export type LspMarkedString = string | { language: string; value: string };

export interface LspHover {
  contents: LspMarkupContent | LspMarkedString | LspMarkedString[];
  range?: LspRange;
}

export interface LspTextEdit {
  range: LspRange;
  newText: string;
}

export interface LspInsertReplaceEdit {
  newText: string;
  insert: LspRange;
  replace: LspRange;
}

export interface LspCompletionItem {
  label: string;
  kind?: number;
  detail?: string;
  documentation?: string | LspMarkupContent;
  sortText?: string;
  filterText?: string;
  insertText?: string;
  insertTextFormat?: 1 | 2;
  textEdit?: LspTextEdit | LspInsertReplaceEdit;
}

export interface LspCompletionList {
  isIncomplete: boolean;
  items: LspCompletionItem[];
}

export type LspCompletionResult =
  LspCompletionItem[] | LspCompletionList | null;

export interface LspDocumentSymbol {
  name: string;
  detail?: string;
  kind: number;
  range: LspRange;
  selectionRange: LspRange;
  children?: LspDocumentSymbol[];
}

export interface LspSymbolInformation {
  name: string;
  kind: number;
  location: LspLocation;
  containerName?: string;
}

export type LspDocumentSymbolResult =
  LspDocumentSymbol[] | LspSymbolInformation[] | null;

export interface LspProgressValue {
  kind: "begin" | "report" | "end";
  title?: string;
  message?: string;
  percentage?: number;
  cancellable?: boolean;
}

export interface LspProgressParams {
  token: string | number;
  value: LspProgressValue;
}

export interface LspTextDocumentEdit {
  textDocument: {
    uri: string;
    version?: number | null;
  };
  edits: LspTextEdit[];
}

export interface LspWorkspaceEdit {
  changes?: Record<string, LspTextEdit[]>;
  documentChanges?: (LspTextDocumentEdit | Record<string, unknown>)[];
}

export interface LspCommand {
  title: string;
  command: string;
  arguments?: unknown[];
}

export interface LspCodeAction {
  title: string;
  kind?: string;
  diagnostics?: LspDiagnostic[];
  isPreferred?: boolean;
  disabled?: { reason: string };
  edit?: LspWorkspaceEdit;
  command?: LspCommand;
}

export type LspCodeActionOrCommand = LspCodeAction | LspCommand;

export type LspPrepareRenameResult =
  | LspRange
  | { range: LspRange; placeholder: string }
  | { defaultBehavior: boolean }
  | null;

export interface LspParameterInformation {
  label: string | [number, number];
  documentation?: string | LspMarkupContent;
}

export interface LspSignatureInformation {
  label: string;
  documentation?: string | LspMarkupContent;
  parameters?: LspParameterInformation[];
  activeParameter?: number;
}

export interface LspSignatureHelp {
  signatures: LspSignatureInformation[];
  activeSignature?: number;
  activeParameter?: number;
}

export interface LspSemanticTokensLegend {
  tokenTypes: string[];
  tokenModifiers: string[];
}

export interface LspSemanticTokensOptions {
  legend: LspSemanticTokensLegend;
  range?: boolean | Record<string, unknown>;
  full?: boolean | { delta?: boolean };
}

export interface LspSemanticTokens {
  resultId?: string;
  data: number[];
}

export type LspTextDocumentSyncKind = 0 | 1 | 2;

export interface LspTextDocumentSyncOptions {
  openClose?: boolean;
  change?: LspTextDocumentSyncKind;
  save?: boolean | { includeText?: boolean };
}

export interface LspCompletionOptions {
  triggerCharacters?: string[];
  resolveProvider?: boolean;
}

export interface LspSignatureHelpOptions {
  triggerCharacters?: string[];
  retriggerCharacters?: string[];
}

export interface LspRenameOptions {
  prepareProvider?: boolean;
}

export interface LspCodeActionOptions {
  codeActionKinds?: string[];
  resolveProvider?: boolean;
}

export interface LspServerInfo {
  name: string;
  version?: string;
}

export interface LspServerCapabilities {
  positionEncoding?: string;
  textDocumentSync?: LspTextDocumentSyncKind | LspTextDocumentSyncOptions;
  hoverProvider?: boolean | Record<string, unknown>;
  completionProvider?: LspCompletionOptions;
  signatureHelpProvider?: LspSignatureHelpOptions;
  declarationProvider?: boolean | Record<string, unknown>;
  definitionProvider?: boolean | Record<string, unknown>;
  typeDefinitionProvider?: boolean | Record<string, unknown>;
  implementationProvider?: boolean | Record<string, unknown>;
  referencesProvider?: boolean | Record<string, unknown>;
  documentHighlightProvider?: boolean | Record<string, unknown>;
  documentSymbolProvider?: boolean | Record<string, unknown>;
  codeActionProvider?: boolean | LspCodeActionOptions;
  codeLensProvider?: boolean | Record<string, unknown>;
  documentLinkProvider?: boolean | Record<string, unknown>;
  documentFormattingProvider?: boolean | Record<string, unknown>;
  documentRangeFormattingProvider?: boolean | Record<string, unknown>;
  renameProvider?: boolean | LspRenameOptions;
  foldingRangeProvider?: boolean | Record<string, unknown>;
  selectionRangeProvider?: boolean | Record<string, unknown>;
  semanticTokensProvider?: LspSemanticTokensOptions;
  inlayHintProvider?: boolean | Record<string, unknown>;
  diagnosticProvider?: boolean | Record<string, unknown>;
  workspaceSymbolProvider?: boolean | Record<string, unknown>;
  workspace?: Record<string, unknown>;
  experimental?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface LspServerConfig {
  id: string;
  name: string;
  command: string;
  args: string[];
  /** Lowercase file extensions without leading dot */
  extensions: string[];
  /** Default LSP languageId sent on didOpen */
  languageId: string;
  enabled: boolean;
  builtIn?: boolean;
  initializationOptions?: Record<string, unknown>;
}

export interface LspServerOverride {
  enabled?: boolean;
  name?: string;
  command?: string;
  args?: string[];
  extensions?: string[];
  languageId?: string;
  initializationOptions?: Record<string, unknown>;
}

export type LspServerState =
  "idle" | "starting" | "ready" | "unavailable" | "error";

export interface LspServerStatus {
  serverId: string;
  name: string;
  state: LspServerState;
  command: string;
  resolvedCommand?: string;
  args?: string[];
  pid?: number;
  serverInfo?: LspServerInfo;
  /** Negotiated position encoding (e.g. "utf-16", "utf-8", "utf-32") */
  positionEncoding?: string;
  /** True when the server explicitly returned `capabilities.positionEncoding` */
  positionEncodingExplicit?: boolean;
  /** Initialize handshake latency in milliseconds */
  initDurationMs?: number;
  capabilities?: LspServerCapabilities;
  message?: string;
}

export interface LspNotificationEvent {
  serverId: string;
  method: string;
  params: unknown;
}

export type LspLogLevel = "info" | "warn" | "error" | "rpc" | "stderr";

export interface LspLogEntry {
  id: number;
  timestamp: number;
  serverId: string;
  level: LspLogLevel;
  message: string;
}

export interface LspFileEvent {
  /** Absolute file:// URI */
  uri: string;
  /** 1 = Created, 2 = Changed, 3 = Deleted */
  type: 1 | 2 | 3;
}

export const DEFAULT_LSP_SERVERS: readonly LspServerConfig[] = [
  {
    id: "notist",
    name: "Notist",
    command: "notist",
    args: ["lsp"],
    extensions: ["not", "md", "markdown"],
    languageId: "notist",
    enabled: true,
    builtIn: true,
  },
  {
    id: "rust-analyzer",
    name: "rust-analyzer",
    command: "rust-analyzer",
    args: [],
    extensions: ["rs"],
    languageId: "rust",
    enabled: true,
    builtIn: true,
  },
  {
    id: "typescript",
    name: "TypeScript",
    command: "typescript-language-server",
    args: ["--stdio"],
    extensions: ["ts", "tsx", "js", "jsx", "mjs", "cjs"],
    languageId: "typescript",
    enabled: true,
    builtIn: true,
  },
  {
    id: "nil",
    name: "nil (Nix)",
    command: "nil",
    args: [],
    extensions: ["nix"],
    languageId: "nix",
    enabled: true,
    builtIn: true,
  },
  {
    id: "pyright",
    name: "Pyright",
    command: "pyright-langserver",
    args: ["--stdio"],
    extensions: ["py"],
    languageId: "python",
    enabled: true,
    builtIn: true,
  },
  {
    id: "clangd",
    name: "clangd",
    command: "clangd",
    args: [],
    extensions: ["c", "cc", "cpp", "cxx", "h", "hpp"],
    languageId: "cpp",
    enabled: true,
    builtIn: true,
  },
];

const EXTENSION_LANGUAGE_IDS: Record<string, string> = {
  not: "notist",
  md: "markdown",
  markdown: "markdown",
  rs: "rust",
  ts: "typescript",
  tsx: "typescriptreact",
  js: "javascript",
  jsx: "javascriptreact",
  mjs: "javascript",
  cjs: "javascript",
  nix: "nix",
  py: "python",
  c: "c",
  h: "c",
  cc: "cpp",
  cpp: "cpp",
  cxx: "cpp",
  hpp: "cpp",
  json: "json",
  toml: "toml",
  yaml: "yaml",
  yml: "yaml",
  go: "go",
  css: "css",
  html: "html",
};

export function getExtensionFromPath(relPath: string): string {
  const slash = Math.max(relPath.lastIndexOf("/"), relPath.lastIndexOf("\\"));
  const fileName = slash >= 0 ? relPath.slice(slash + 1) : relPath;
  const dot = fileName.lastIndexOf(".");
  if (dot <= 0 || dot === fileName.length - 1) return "";
  return fileName.slice(dot + 1).toLowerCase();
}

export function getLspLanguageId(
  relPath: string,
  server: Pick<LspServerConfig, "id" | "languageId">,
): string {
  const ext = getExtensionFromPath(relPath);
  if (server.id === "notist") {
    return "notist";
  }
  return EXTENSION_LANGUAGE_IDS[ext] ?? server.languageId;
}

export function resolveLspTextSyncKind(
  capabilities?: LspServerCapabilities,
): LspTextDocumentSyncKind {
  const sync = capabilities?.textDocumentSync;
  if (typeof sync === "number") return sync;
  if (sync && typeof sync === "object" && typeof sync.change === "number") {
    return sync.change;
  }
  return 1; // Default to Full sync for safety
}

export function resolveLspServerConfigs(
  overrides?: Record<string, LspServerOverride>,
): LspServerConfig[] {
  const map = new Map<string, LspServerConfig>();
  for (const preset of DEFAULT_LSP_SERVERS) {
    map.set(preset.id, {
      ...preset,
      args: [...preset.args],
      extensions: [...preset.extensions],
    });
  }

  if (overrides && typeof overrides === "object") {
    for (const [id, raw] of Object.entries(overrides)) {
      const cleanId = id.trim();
      if (!cleanId || !raw || typeof raw !== "object") continue;
      const existing = map.get(cleanId);
      if (existing) {
        map.set(cleanId, {
          ...existing,
          name:
            typeof raw.name === "string" && raw.name.trim()
              ? raw.name.trim()
              : existing.name,
          command:
            typeof raw.command === "string" && raw.command.trim()
              ? raw.command.trim()
              : existing.command,
          args: Array.isArray(raw.args)
            ? raw.args.filter((a): a is string => typeof a === "string")
            : existing.args,
          extensions: Array.isArray(raw.extensions)
            ? raw.extensions
                .filter((e): e is string => typeof e === "string")
                .map((e) => e.trim().replace(/^\./, "").toLowerCase())
                .filter(Boolean)
            : existing.extensions,
          languageId:
            typeof raw.languageId === "string" && raw.languageId.trim()
              ? raw.languageId.trim()
              : existing.languageId,
          enabled:
            typeof raw.enabled === "boolean" ? raw.enabled : existing.enabled,
          initializationOptions:
            raw.initializationOptions &&
            typeof raw.initializationOptions === "object"
              ? raw.initializationOptions
              : existing.initializationOptions,
        });
      } else if (
        typeof raw.command === "string" &&
        raw.command.trim() &&
        Array.isArray(raw.extensions) &&
        raw.extensions.length > 0
      ) {
        const extensions = raw.extensions
          .filter((e): e is string => typeof e === "string")
          .map((e) => e.trim().replace(/^\./, "").toLowerCase())
          .filter(Boolean);
        if (extensions.length === 0) continue;
        map.set(cleanId, {
          id: cleanId,
          name:
            typeof raw.name === "string" && raw.name.trim()
              ? raw.name.trim()
              : cleanId,
          command: raw.command.trim(),
          args: Array.isArray(raw.args)
            ? raw.args.filter((a): a is string => typeof a === "string")
            : [],
          extensions,
          languageId:
            typeof raw.languageId === "string" && raw.languageId.trim()
              ? raw.languageId.trim()
              : cleanId,
          enabled: typeof raw.enabled === "boolean" ? raw.enabled : true,
          builtIn: false,
          initializationOptions:
            raw.initializationOptions &&
            typeof raw.initializationOptions === "object"
              ? raw.initializationOptions
              : undefined,
        });
      }
    }
  }

  return Array.from(map.values());
}

export function findMatchingLspServer(
  relPath: string,
  overrides?: Record<string, LspServerOverride>,
): LspServerConfig | null {
  const ext = getExtensionFromPath(relPath);
  if (!ext) return null;
  const configs = resolveLspServerConfigs(overrides);
  for (const config of configs) {
    if (!config.enabled) continue;
    if (config.extensions.includes(ext)) {
      return config;
    }
  }
  return null;
}

export function sanitizeLspServerOverrides(
  raw: unknown,
): Record<string, LspServerOverride> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {};
  }
  const result: Record<string, LspServerOverride> = {};
  for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
    const id = key.trim();
    if (!id || !val || typeof val !== "object" || Array.isArray(val)) continue;
    const rec = val as Record<string, unknown>;
    const clean: LspServerOverride = {};
    if (typeof rec.enabled === "boolean") clean.enabled = rec.enabled;
    if (typeof rec.name === "string" && rec.name.trim()) {
      clean.name = rec.name.trim();
    }
    if (typeof rec.command === "string" && rec.command.trim()) {
      clean.command = rec.command.trim();
    }
    if (Array.isArray(rec.args)) {
      clean.args = rec.args.filter((a): a is string => typeof a === "string");
    }
    if (Array.isArray(rec.extensions)) {
      const exts = rec.extensions
        .filter((e): e is string => typeof e === "string")
        .map((e) => e.trim().replace(/^\./, "").toLowerCase())
        .filter(Boolean);
      if (exts.length > 0) clean.extensions = exts;
    }
    if (typeof rec.languageId === "string" && rec.languageId.trim()) {
      clean.languageId = rec.languageId.trim();
    }
    if (
      rec.initializationOptions &&
      typeof rec.initializationOptions === "object" &&
      !Array.isArray(rec.initializationOptions)
    ) {
      clean.initializationOptions = rec.initializationOptions as Record<
        string,
        unknown
      >;
    }
    if (Object.keys(clean).length > 0) {
      result[id] = clean;
    }
  }
  return result;
}

export function sameLspServerConfig(
  a: LspServerConfig | null,
  b: LspServerConfig | null,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if (
    a.id !== b.id ||
    a.command !== b.command ||
    a.languageId !== b.languageId ||
    a.enabled !== b.enabled ||
    a.args.length !== b.args.length ||
    a.extensions.length !== b.extensions.length
  ) {
    return false;
  }
  for (let i = 0; i < a.args.length; i++) {
    if (a.args[i] !== b.args[i]) return false;
  }
  for (let i = 0; i < a.extensions.length; i++) {
    if (a.extensions[i] !== b.extensions[i]) return false;
  }
  return (
    JSON.stringify(a.initializationOptions ?? null) ===
    JSON.stringify(b.initializationOptions ?? null)
  );
}
