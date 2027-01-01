import { HttpStatusError } from "../transport/httpTransport";

export type NotistFallbackKind =
  | "chunk-stale"
  | "wasm"
  | "http"
  | "network"
  | "eval"
  | "empty-output"
  | "unavailable";

export interface NotistFallbackDiagnostic {
  kind: NotistFallbackKind;
  summary: string;
  detail?: string;
  action: "reload" | "retry";
}

const FRONTMATTER_RE = /^---\r?\n(?:[\s\S]*?\r?\n)?---(?:\r?\n|$)/;

const CHUNK_LOAD_ERROR_RE =
  /ChunkLoadError|Failed to fetch dynamically imported module|Importing a module script failed|error loading dynamically imported module|Unable to preload CSS/i;

const NETWORK_ERROR_RE =
  /Failed to fetch|NetworkError|Load failed|fetch failed|network request failed|The Internet connection appears to be offline/i;

const WASM_ERROR_RE =
  /\b(?:wasm|webassembly|initNotistHtml|@notist\/html-wasm|CompileError|LinkError|RuntimeError)\b/i;

/**
 * Strips an optional UTF-8 BOM and leading YAML frontmatter (`--- ... ---`).
 */
export function stripLeadingFrontmatter(source: string): string {
  const withoutBom = source.startsWith("\uFEFF") ? source.slice(1) : source;
  const match = FRONTMATTER_RE.exec(withoutBom);
  return match ? withoutBom.slice(match[0].length) : withoutBom;
}

/**
 * Returns true when a document has no renderable body content (empty,
 * whitespace-only, or containing only YAML frontmatter).
 */
export function isEmptyOrFrontmatterOnlyDocument(source: string): boolean {
  return stripLeadingFrontmatter(source).trim().length === 0;
}

export function extractErrorMessage(err: unknown): string {
  if (err instanceof Error) {
    return err.message?.trim() || err.name || "Unknown error";
  }
  if (typeof err === "string") {
    return err.trim();
  }
  if (
    err &&
    typeof err === "object" &&
    "message" in err &&
    typeof (err as { message?: unknown }).message === "string"
  ) {
    return (err as { message: string }).message.trim();
  }
  return "";
}

export function isDynamicChunkLoadError(err: unknown): boolean {
  if (!err) return false;
  if (err instanceof Error && err.name === "ChunkLoadError") return true;
  const message = extractErrorMessage(err);
  return CHUNK_LOAD_ERROR_RE.test(message);
}

export function isOfflineOrNetworkError(
  err: unknown,
  online = typeof navigator !== "undefined" ? navigator.onLine : true,
): boolean {
  if (online === false) return true;
  if (!err) return false;
  if (isDynamicChunkLoadError(err)) return false;
  if (err instanceof HttpStatusError) {
    return err.status === 503 && /offline/i.test(err.message);
  }
  const message = extractErrorMessage(err);
  if (err instanceof TypeError && NETWORK_ERROR_RE.test(message)) {
    return true;
  }
  return NETWORK_ERROR_RE.test(message);
}

function isWasmRelatedError(err: unknown): boolean {
  if (!err) return false;
  if (typeof WebAssembly !== "undefined") {
    if (
      err instanceof WebAssembly.CompileError ||
      err instanceof WebAssembly.LinkError ||
      err instanceof WebAssembly.RuntimeError
    ) {
      return true;
    }
  }
  const name = err instanceof Error ? err.name : "";
  const message = extractErrorMessage(err);
  return WASM_ERROR_RE.test(`${name} ${message}`);
}

export function classifyNotistFallbackReason(params: {
  err?: unknown;
  evalError?: string | null;
  responseWasNull?: boolean;
  emptyHtmlForNonEmptySource?: boolean;
  online?: boolean;
}): NotistFallbackDiagnostic {
  const {
    err,
    evalError,
    responseWasNull,
    emptyHtmlForNonEmptySource,
    online,
  } = params;

  const trimmedEvalError = evalError?.trim();
  if (trimmedEvalError) {
    return {
      kind: "eval",
      summary: "Notist 文档求值报错",
      detail: trimmedEvalError,
      action: "retry",
    };
  }

  if (err !== undefined && err !== null) {
    const detail = extractErrorMessage(err) || undefined;

    if (isDynamicChunkLoadError(err)) {
      return {
        kind: "chunk-stale",
        summary: "前端资源已更新，请刷新页面",
        detail,
        action: "reload",
      };
    }

    if (err instanceof HttpStatusError) {
      if (err.status === 503 && /offline/i.test(err.message)) {
        return {
          kind: "network",
          summary: "当前处于离线状态或网络连接失败",
          detail,
          action: "retry",
        };
      }
      if (err.status === 503) {
        return {
          kind: "http",
          summary: "Notist 服务暂未就绪 (HTTP 503)",
          detail,
          action: "retry",
        };
      }
      if (err.status === 404) {
        return {
          kind: "http",
          summary: "Notist 渲染接口不可用 (HTTP 404)",
          detail,
          action: "reload",
        };
      }
      return {
        kind: "http",
        summary: `Notist 求值请求失败 (HTTP ${err.status})`,
        detail,
        action: "retry",
      };
    }

    if (isOfflineOrNetworkError(err, online)) {
      return {
        kind: "network",
        summary: "当前处于离线状态或网络连接失败",
        detail,
        action: "retry",
      };
    }

    if (isWasmRelatedError(err)) {
      return {
        kind: "wasm",
        summary: "Notist WASM 渲染器初始化失败",
        detail,
        action: "retry",
      };
    }

    return {
      kind: "unavailable",
      summary: "Notist 渲染异常",
      detail,
      action: "retry",
    };
  }

  if (emptyHtmlForNonEmptySource) {
    return {
      kind: "empty-output",
      summary: "Notist 渲染输出为空",
      action: "retry",
    };
  }

  if (responseWasNull) {
    return {
      kind: "unavailable",
      summary: "Notist 未返回文档求值结果",
      action: "retry",
    };
  }

  return {
    kind: "unavailable",
    summary: "Notist 渲染暂不可用",
    action: "retry",
  };
}

export function formatFallbackReasonText(
  diag: NotistFallbackDiagnostic,
): string {
  if (!diag.detail || diag.detail === diag.summary) {
    return diag.summary;
  }
  return `${diag.summary}：${diag.detail}`;
}

export interface OfflineSnapshotDecisionInput {
  isOfflineOrNetworkFailure: boolean;
  readFromSwOfflineCache: boolean;
  cachedSnapshot: { fallback: boolean } | null;
}

/**
 * Returns true when an existing non-fallback Notist snapshot in IndexedDB
 * should be restored instead of falling back to degraded Markdown rendering.
 */
export function shouldPreferOfflineNotistSnapshot(
  input: OfflineSnapshotDecisionInput,
): boolean {
  if (!input.cachedSnapshot || input.cachedSnapshot.fallback) {
    return false;
  }
  return input.isOfflineOrNetworkFailure || input.readFromSwOfflineCache;
}

/**
 * Returns false when writing a degraded `fallback: true` snapshot would
 * overwrite an existing high-fidelity Notist snapshot in IndexedDB.
 */
export function shouldOverwriteOfflineCacheEntry(
  existing: { fallback: boolean } | null,
  nextFallback: boolean,
): boolean {
  if (nextFallback && existing && !existing.fallback) {
    return false;
  }
  return true;
}
