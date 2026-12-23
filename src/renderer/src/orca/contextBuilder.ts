import type { ActiveEditorSnapshot } from "@shared/orca";

export const MAX_SELECTION_LINES = 120;
export const MAX_SELECTION_BYTES = 6 * 1024;

export interface SelectionContextChip {
  id: string;
  kind: "selection";
  label: string;
  relPath: string;
  virtualUri?: string | null;
  language: string | null;
  dirty: boolean;
  startLine: number;
  endLine: number;
  cursorLine?: number;
  cursorColumn?: number;
  text: string;
  charCount: number;
}

export interface FileContextChip {
  id: string;
  kind: "file";
  label: string;
  relPath: string;
  virtualUri?: string | null;
  language: string | null;
  dirty: boolean;
  cursorLine?: number;
  cursorColumn?: number;
}

export interface DiagnosticsContextChip {
  id: string;
  kind: "diagnostics";
  label: string;
  errors: number;
  warnings: number;
  nearestSummary?: string;
}

export type OrcaContextChip =
  SelectionContextChip | FileContextChip | DiagnosticsContextChip;

export interface DiagnosticsSnapshotForChip {
  errors: number;
  warnings: number;
  nearestSummary?: string;
}

export interface TruncatedSelectionResult {
  text: string;
  truncated: boolean;
  originalLines: number;
  originalChars: number;
}

export function truncateSelectionText(
  rawText: string,
  maxLines = MAX_SELECTION_LINES,
  maxBytes = MAX_SELECTION_BYTES,
): TruncatedSelectionResult {
  const lines = rawText.split(/\r?\n/);
  const originalLines = lines.length;
  const originalChars = rawText.length;

  let truncated = false;
  let candidateLines = lines;
  if (candidateLines.length > maxLines) {
    candidateLines = candidateLines.slice(0, maxLines);
    truncated = true;
  }

  let joined = candidateLines.join("\n");
  const encoder = new TextEncoder();
  if (encoder.encode(joined).length > maxBytes) {
    truncated = true;
    // Trim cleanly to fit within maxBytes UTF-8 budget
    let low = 0;
    let high = joined.length;
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      if (encoder.encode(joined.slice(0, mid)).length <= maxBytes) {
        low = mid;
      } else {
        high = mid - 1;
      }
    }
    joined = joined.slice(0, low);
  }

  return {
    text: joined,
    truncated,
    originalLines,
    originalChars,
  };
}

function basenameOf(relPath: string): string {
  const idx = relPath.lastIndexOf("/");
  return idx === -1 ? relPath : relPath.slice(idx + 1);
}

export function createChipsFromEditor(
  snapshot: ActiveEditorSnapshot | null,
  diagnostics?: DiagnosticsSnapshotForChip | null,
): OrcaContextChip[] {
  const chips: OrcaContextChip[] = [];

  if (snapshot && snapshot.relPath) {
    const fileName = basenameOf(snapshot.relPath);
    const nonEmpty = snapshot.selections.filter(
      (s) => !s.isEmpty && s.text.length > 0,
    );

    if (nonEmpty.length > 0) {
      const first = nonEmpty[0]!;
      const last = nonEmpty[nonEmpty.length - 1]!;
      const combinedText = nonEmpty.map((s) => s.text).join("\n---\n");
      const rangeLabel =
        first.startLine === last.endLine
          ? `L${first.startLine}`
          : `L${first.startLine}-${last.endLine}`;
      const dirtySuffix = snapshot.dirty ? " · unsaved" : "";
      chips.push({
        id: `sel:${snapshot.relPath}:${first.startLine}:${last.endLine}`,
        kind: "selection",
        label: `${fileName} ${rangeLabel}${dirtySuffix}`,
        relPath: snapshot.relPath,
        virtualUri: snapshot.virtualUri,
        language: snapshot.language,
        dirty: snapshot.dirty,
        startLine: first.startLine,
        endLine: last.endLine,
        cursorLine: snapshot.cursor?.line,
        cursorColumn: snapshot.cursor?.column,
        text: combinedText,
        charCount: combinedText.length,
      });
    } else {
      const dirtySuffix = snapshot.dirty ? " · unsaved" : "";
      chips.push({
        id: `file:${snapshot.relPath}`,
        kind: "file",
        label: `${fileName}${dirtySuffix}`,
        relPath: snapshot.relPath,
        virtualUri: snapshot.virtualUri,
        language: snapshot.language,
        dirty: snapshot.dirty,
        cursorLine: snapshot.cursor?.line,
        cursorColumn: snapshot.cursor?.column,
      });
    }
  }

  if (diagnostics && (diagnostics.errors > 0 || diagnostics.warnings > 0)) {
    const parts: string[] = [];
    if (diagnostics.errors > 0) {
      parts.push(`${diagnostics.errors} err`);
    }
    if (diagnostics.warnings > 0) {
      parts.push(`${diagnostics.warnings} warn`);
    }
    chips.push({
      id: "diag:active",
      kind: "diagnostics",
      label: parts.join(", "),
      errors: diagnostics.errors,
      warnings: diagnostics.warnings,
      nearestSummary: diagnostics.nearestSummary,
    });
  }

  return chips;
}

export interface BuildPushContextOptions {
  vaultRoot: string | null;
  activeScope?: string;
  chips: readonly OrcaContextChip[];
  maxSelectionLines?: number;
  maxSelectionBytes?: number;
}

const CONTEXT_FOOTER_LINE =
  "(Use `celestite_*` MCP tools to inspect unsaved buffers, LSP symbols/references, or Notist AST/IR.)";

export function buildPushContextHeader(
  options: BuildPushContextOptions,
): string {
  if (options.chips.length === 0) return "";

  const lines: string[] = ["[Celestite Context]"];

  if (options.vaultRoot) {
    const scopePart = options.activeScope
      ? ` (scope: ${options.activeScope})`
      : "";
    lines.push(`vault: ${options.vaultRoot}${scopePart}`);
  }

  const selChip = options.chips.find(
    (c): c is SelectionContextChip => c.kind === "selection",
  );
  const fileChip = options.chips.find(
    (c): c is FileContextChip => c.kind === "file",
  );
  const diagChip = options.chips.find(
    (c): c is DiagnosticsContextChip => c.kind === "diagnostics",
  );

  const primary = selChip ?? fileChip;
  if (primary) {
    const metaParts: string[] = [];
    if (primary.language) metaParts.push(`language: ${primary.language}`);
    metaParts.push(`dirty: ${primary.dirty ? "true" : "false"}`);
    if (
      primary.cursorLine !== undefined &&
      primary.cursorColumn !== undefined
    ) {
      metaParts.push(`cursor: L${primary.cursorLine}:C${primary.cursorColumn}`);
    }
    const targetPath = primary.virtualUri || primary.relPath;
    lines.push(`active_file: ${targetPath} (${metaParts.join(", ")})`);
  }

  if (diagChip) {
    const counts: string[] = [];
    if (diagChip.errors > 0) {
      counts.push(
        `${diagChip.errors} error${diagChip.errors === 1 ? "" : "s"}`,
      );
    }
    if (diagChip.warnings > 0) {
      counts.push(
        `${diagChip.warnings} warning${diagChip.warnings === 1 ? "" : "s"}`,
      );
    }
    const nearest = diagChip.nearestSummary
      ? ` (nearest: ${diagChip.nearestSummary})`
      : "";
    lines.push(`diagnostics: ${counts.join(", ")}${nearest}`);
  }

  if (selChip) {
    const truncated = truncateSelectionText(
      selChip.text,
      options.maxSelectionLines,
      options.maxSelectionBytes,
    );
    const rangeTag =
      selChip.startLine === selChip.endLine
        ? `L${selChip.startLine}`
        : `L${selChip.startLine}-L${selChip.endLine}`;
    const langFence = selChip.language ?? "";
    lines.push(`selection (${rangeTag}, ${selChip.charCount} chars):`);
    lines.push(`\`\`\`${langFence}`);
    lines.push(truncated.text);
    if (truncated.truncated) {
      lines.push(
        `... [truncated from ${truncated.originalLines} lines / ${truncated.originalChars} chars; call celestite_read_buffer to inspect full range]`,
      );
    }
    lines.push("```");
  }

  lines.push(CONTEXT_FOOTER_LINE);
  return lines.join("\n");
}

export function composeOutgoingMessage(
  userText: string,
  pushHeader: string,
): string {
  const trimmed = userText.trim();
  if (!pushHeader.trim()) return trimmed;
  return `${pushHeader.trim()}\n\n${trimmed}`;
}

export function splitPushContextPrefix(rawText: string): {
  contextBlock: string | null;
  contextBadge: string | null;
  body: string;
} {
  if (!rawText.startsWith("[Celestite Context]\n")) {
    return { contextBlock: null, contextBadge: null, body: rawText };
  }
  const footerIdx = rawText.indexOf(CONTEXT_FOOTER_LINE);
  if (footerIdx === -1) {
    return { contextBlock: null, contextBadge: null, body: rawText };
  }
  const blockEnd = footerIdx + CONTEXT_FOOTER_LINE.length;
  const contextBlock = rawText.slice(0, blockEnd);
  const body = rawText.slice(blockEnd).replace(/^\s+/, "");

  const fileMatch = /^active_file:\s+([^\s(]+)/m.exec(contextBlock);
  const selMatch = /^selection\s+\(([^,)]+)/m.exec(contextBlock);
  let badge = "Context";
  if (fileMatch) {
    const base = basenameOf(fileMatch[1]!);
    badge = selMatch ? `${base} ${selMatch[1]}` : base;
  }

  return {
    contextBlock,
    contextBadge: badge,
    body: body || rawText,
  };
}

export interface ParsedSourceReference {
  label: string;
  relPath?: string;
  virtualUri?: string;
  /** 1-based line number */
  line: number;
  /** 1-based column number */
  character: number;
}

export interface ExtractSourceReferencesOptions {
  vaultRoot?: string | null;
}

const KNOWN_FILE_EXTS =
  "md|not|ts|tsx|js|jsx|mjs|cjs|rs|py|nix|json|toml|css|html|c|cc|cpp|h|hpp|yaml|yml|sh|txt|pdf|png|jpg|jpeg|webp|svg|csv";

const GENERIC_BASENAMES = new Set([
  "readme.md",
  "index.md",
  "index.not",
  "index.ts",
  "index.tsx",
  "index.js",
  "mod.rs",
  "lib.rs",
  "main.rs",
  "main.ts",
  "main.py",
]);

const VIRTUAL_REF_RE =
  /\b((?:notist-builtin|notist-git):\/\/\/[^\s)`'"<>:]*[^\s)`'"<>:.,;])(?::(\d+)(?::(\d+))?)?(?=[\s)`'"<>,.;]|$)/g;

const MARKDOWN_LINK_RE = /\[([^\]]+)\]\(([^)\s]+)\)/g;

const FILE_LINE_REF_RE = new RegExp(
  `(?:^|[\\s(\`'"\\[])((?:[A-Za-z0-9_.-]+\\/)*[A-Za-z0-9_.-]+\\.(?:${KNOWN_FILE_EXTS})):(\\d+)(?::(\\d+))?(?=[\\s)\`'"\\],.;]|$)`,
  "g",
);

const RELATIVE_FILE_PATH_RE = new RegExp(
  `(?:^|[\\s(\`'"\\[：，、；])((?:[A-Za-z0-9_.-]+\\/)+[A-Za-z0-9_.-]+\\.(?:${KNOWN_FILE_EXTS}))(?=[\\s)\`'"\\],.;：，、；（）]|$)`,
  "g",
);

const KNOWN_EXT_TAIL_RE = new RegExp(`\\.(?:${KNOWN_FILE_EXTS})$`, "i");

function formatRelPathLabel(
  relPath: string,
  hasExplicitLine: boolean,
  line: number,
): string {
  const base = basenameOf(relPath);
  if (hasExplicitLine) {
    return `${base}:${line}`;
  }
  if (GENERIC_BASENAMES.has(base.toLowerCase()) && relPath.includes("/")) {
    const parts = relPath.split("/").filter(Boolean);
    if (parts.length >= 2) {
      return `${parts[parts.length - 2]}/${parts[parts.length - 1]}`;
    }
  }
  return base;
}

function parseTargetLineAndCol(raw: string): {
  target: string;
  line: number;
  character: number;
  hasExplicitLine: boolean;
} {
  const hashLineMatch = /#L(\d+)(?:-L?\d+)?$/i.exec(raw);
  if (hashLineMatch) {
    return {
      target: raw.slice(0, hashLineMatch.index),
      line: Math.max(1, Number.parseInt(hashLineMatch[1]!, 10)),
      character: 1,
      hasExplicitLine: true,
    };
  }
  const colonLineMatch = /:(\d+)(?::(\d+))?$/.exec(raw);
  if (colonLineMatch) {
    return {
      target: raw.slice(0, colonLineMatch.index),
      line: Math.max(1, Number.parseInt(colonLineMatch[1]!, 10)),
      character: colonLineMatch[2]
        ? Math.max(1, Number.parseInt(colonLineMatch[2], 10))
        : 1,
      hasExplicitLine: true,
    };
  }
  return { target: raw, line: 1, character: 1, hasExplicitLine: false };
}

function safeDecodeUri(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function normalizeRelativeSegments(rawPath: string): string | null {
  const normalized = rawPath.replace(/\\/g, "/").replace(/^\.\//, "");
  if (!normalized || normalized.startsWith("/")) return null;
  const parts = normalized.split("/").filter(Boolean);
  if (parts.length === 0) return null;
  if (parts.some((p) => p === "." || p === "..")) return null;
  return parts.join("/");
}

export function resolveVaultRelativeFromHref(
  href: string,
  vaultRoot?: string | null,
): ParsedSourceReference | null {
  const trimmed = href.trim();
  if (!trimmed || trimmed.startsWith("#")) return null;

  if (
    trimmed.startsWith("notist-builtin:///") ||
    trimmed.startsWith("notist-git:///")
  ) {
    const { target, line, character, hasExplicitLine } =
      parseTargetLineAndCol(trimmed);
    const shortName = target.split("/").pop() || target;
    return {
      label: hasExplicitLine ? `${shortName}:${line}` : shortName,
      virtualUri: target,
      line,
      character,
    };
  }

  if (/^file:\/\//i.test(trimmed)) {
    const { target, line, character, hasExplicitLine } =
      parseTargetLineAndCol(trimmed);
    let fsPath = target
      .replace(/^file:\/\/localhost/i, "")
      .replace(/^file:\/\//i, "");
    // On Windows file:///C:/... becomes /C:/... -> strip leading slash before drive letter
    if (/^\/[A-Za-z]:\//.test(fsPath)) {
      fsPath = fsPath.slice(1);
    }
    fsPath = safeDecodeUri(fsPath).replace(/\\/g, "/");
    if (!vaultRoot) return null;
    const normRoot = vaultRoot.replace(/\\/g, "/").replace(/\/+$/, "");
    if (!normRoot || !fsPath.startsWith(`${normRoot}/`)) {
      return null;
    }
    const relPath = normalizeRelativeSegments(
      fsPath.slice(normRoot.length + 1),
    );
    if (!relPath) return null;
    return {
      label: formatRelPathLabel(relPath, hasExplicitLine, line),
      relPath,
      line,
      character,
    };
  }

  // Reject non-file URL schemes (http:, https:, item:, mailto:, etc.)
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(trimmed)) {
    return null;
  }

  const { target, line, character, hasExplicitLine } =
    parseTargetLineAndCol(trimmed);
  const decoded = safeDecodeUri(target);
  const relPath = normalizeRelativeSegments(decoded);
  if (!relPath || !KNOWN_EXT_TAIL_RE.test(relPath)) return null;

  return {
    label: formatRelPathLabel(relPath, hasExplicitLine, line),
    relPath,
    line,
    character,
  };
}

export function parseInlineCodePathReference(
  codeText: string,
  vaultRoot?: string | null,
): ParsedSourceReference | null {
  const trimmed = codeText.trim();
  if (!trimmed || /\s/.test(trimmed)) return null;

  if (
    trimmed.startsWith("notist-builtin:///") ||
    trimmed.startsWith("notist-git:///") ||
    /^file:\/\//i.test(trimmed)
  ) {
    return resolveVaultRelativeFromHref(trimmed, vaultRoot);
  }

  const { target, line, character, hasExplicitLine } =
    parseTargetLineAndCol(trimmed);
  const relPath = normalizeRelativeSegments(target);
  if (!relPath || !KNOWN_EXT_TAIL_RE.test(relPath)) return null;
  // Require either an explicit line number or a directory slash for bare inline code paths
  if (!hasExplicitLine && !relPath.includes("/")) return null;

  return {
    label: formatRelPathLabel(relPath, hasExplicitLine, line),
    relPath,
    line,
    character,
  };
}

export interface WorkspacePathResolutionContext {
  activeScopePath?: string;
  activeDocRelPath?: string | null;
  scopePaths?: readonly string[];
  loadedDocPaths?: readonly string[];
}

export function resolveWorkspacePathCandidates(
  rawRelPath: string,
  context: WorkspacePathResolutionContext = {},
): string[] {
  const relPath = normalizeRelativeSegments(rawRelPath);
  if (!relPath) return [];

  const candidates: string[] = [];
  const add = (candidate: string | null) => {
    if (!candidate || candidates.includes(candidate)) return;
    candidates.push(candidate);
  };

  // 1. Exact vault-relative path
  add(relPath);

  // 2. Active scope prefix
  if (context.activeScopePath) {
    const scope = normalizeRelativeSegments(context.activeScopePath);
    if (scope && !relPath.startsWith(`${scope}/`)) {
      add(`${scope}/${relPath}`);
    }
  }

  // 3. Ancestor folders of the currently open document (deepest first)
  if (context.activeDocRelPath) {
    const docPath = normalizeRelativeSegments(context.activeDocRelPath);
    if (docPath && docPath.includes("/")) {
      const dirParts = docPath.split("/").slice(0, -1);
      for (let len = dirParts.length; len >= 1; len--) {
        const prefix = dirParts.slice(0, len).join("/");
        if (!relPath.startsWith(`${prefix}/`)) {
          add(`${prefix}/${relPath}`);
        }
      }
    }
  }

  // 4. Other configured vault scopes
  if (context.scopePaths) {
    for (const rawScope of context.scopePaths) {
      const scope = normalizeRelativeSegments(rawScope);
      if (scope && !relPath.startsWith(`${scope}/`)) {
        add(`${scope}/${relPath}`);
      }
    }
  }

  // 5. Suffix match against already-loaded workspace documents
  if (context.loadedDocPaths) {
    const suffix = `/${relPath}`;
    for (const rawDocPath of context.loadedDocPaths) {
      const normDoc = normalizeRelativeSegments(rawDocPath);
      if (normDoc && normDoc.endsWith(suffix)) {
        add(normDoc);
      }
    }
  }

  return candidates;
}

export function extractSourceReferences(
  markdown: string,
  options?: ExtractSourceReferencesOptions,
): ParsedSourceReference[] {
  const refs: ParsedSourceReference[] = [];
  const seen = new Set<string>();
  const seenRelPaths = new Set<string>();
  const vaultRoot = options?.vaultRoot ?? null;

  const pushRef = (ref: ParsedSourceReference, hasExplicitLine: boolean) => {
    const key = ref.virtualUri
      ? `v:${ref.virtualUri}:${ref.line}:${ref.character}`
      : `f:${ref.relPath}:${ref.line}:${ref.character}`;
    if (seen.has(key)) return;
    seen.add(key);
    if (ref.relPath) {
      seenRelPaths.add(ref.relPath);
      if (!hasExplicitLine) {
        seenRelPaths.add(`/${ref.relPath}`);
      }
    }
    refs.push(ref);
  };

  for (const match of markdown.matchAll(VIRTUAL_REF_RE)) {
    const uri = match[1]!;
    const line = match[2] ? Math.max(1, Number.parseInt(match[2], 10)) : 1;
    const character = match[3] ? Math.max(1, Number.parseInt(match[3], 10)) : 1;
    const shortName = uri.split("/").pop() || uri;
    pushRef(
      {
        label: match[2] ? `${shortName}:${line}` : shortName,
        virtualUri: uri,
        line,
        character,
      },
      Boolean(match[2]),
    );
  }

  // Extract markdown links [label](href) and mask them so labels/URLs aren't double-matched below
  const maskedParts: string[] = [];
  let maskCursor = 0;
  for (const match of markdown.matchAll(MARKDOWN_LINK_RE)) {
    const start = match.index ?? 0;
    const full = match[0]!;
    const href = match[2]!;
    const parsed = resolveVaultRelativeFromHref(href, vaultRoot);
    if (parsed) {
      const hasExplicitLine = /(?:#L\d+|:\d+(?::\d+)?)$/i.test(href);
      pushRef(parsed, hasExplicitLine);
    }
    maskedParts.push(markdown.slice(maskCursor, start));
    maskedParts.push(" ".repeat(full.length));
    maskCursor = start + full.length;
  }
  maskedParts.push(markdown.slice(maskCursor));
  const maskedMarkdown = maskedParts.join("");

  for (const match of maskedMarkdown.matchAll(FILE_LINE_REF_RE)) {
    const relPath = match[1]!;
    const line = Math.max(1, Number.parseInt(match[2]!, 10));
    const character = match[3] ? Math.max(1, Number.parseInt(match[3], 10)) : 1;
    pushRef(
      {
        label: `${basenameOf(relPath)}:${line}`,
        relPath,
        line,
        character,
      },
      true,
    );
  }

  for (const match of maskedMarkdown.matchAll(RELATIVE_FILE_PATH_RE)) {
    const relPath = normalizeRelativeSegments(match[1]!);
    if (!relPath) continue;
    // Skip if already extracted (either exact path or as suffix of a resolved file:// path)
    if (
      seenRelPaths.has(relPath) ||
      Array.from(seenRelPaths).some((existing) =>
        existing.endsWith(`/${relPath}`),
      )
    ) {
      continue;
    }
    pushRef(
      {
        label: formatRelPathLabel(relPath, false, 1),
        relPath,
        line: 1,
        character: 1,
      },
      false,
    );
  }

  // Disambiguate colliding labels for distinct file paths
  const labelCounts = new Map<string, number>();
  for (const ref of refs) {
    labelCounts.set(ref.label, (labelCounts.get(ref.label) ?? 0) + 1);
  }
  for (const ref of refs) {
    if (
      ref.relPath &&
      ref.relPath.includes("/") &&
      (labelCounts.get(ref.label) ?? 0) > 1
    ) {
      const parts = ref.relPath.split("/").filter(Boolean);
      if (parts.length >= 2) {
        const twoSeg = `${parts[parts.length - 2]}/${parts[parts.length - 1]}`;
        ref.label = ref.label.includes(":") ? `${twoSeg}:${ref.line}` : twoSeg;
      }
    }
  }

  return refs;
}
