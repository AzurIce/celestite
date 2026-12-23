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

const VIRTUAL_REF_RE =
  /\b((?:notist-builtin|notist-git):\/\/\/[^\s)`'"<>:]*[^\s)`'"<>:.,;])(?::(\d+)(?::(\d+))?)?(?=[\s)`'"<>,.;]|$)/g;

const FILE_LINE_REF_RE =
  /(?:^|[\s(`'"\[])((?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]+\.(?:md|not|ts|tsx|js|jsx|mjs|cjs|rs|py|nix|json|toml|css|html|c|cc|cpp|h|hpp|yaml|yml|sh|txt)):(\d+)(?::(\d+))?(?=[\s)`'"\],.;]|$)/g;

export function extractSourceReferences(
  markdown: string,
): ParsedSourceReference[] {
  const refs: ParsedSourceReference[] = [];
  const seen = new Set<string>();

  for (const match of markdown.matchAll(VIRTUAL_REF_RE)) {
    const uri = match[1]!;
    const line = match[2] ? Math.max(1, Number.parseInt(match[2], 10)) : 1;
    const character = match[3] ? Math.max(1, Number.parseInt(match[3], 10)) : 1;
    const key = `v:${uri}:${line}:${character}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const shortName = uri.split("/").pop() || uri;
    refs.push({
      label: match[2] ? `${shortName}:${line}` : shortName,
      virtualUri: uri,
      line,
      character,
    });
  }

  for (const match of markdown.matchAll(FILE_LINE_REF_RE)) {
    const relPath = match[1]!;
    const line = Math.max(1, Number.parseInt(match[2]!, 10));
    const character = match[3] ? Math.max(1, Number.parseInt(match[3], 10)) : 1;
    const key = `f:${relPath}:${line}:${character}`;
    if (seen.has(key)) continue;
    seen.add(key);
    refs.push({
      label: `${basenameOf(relPath)}:${line}`,
      relPath,
      line,
      character,
    });
  }

  return refs;
}
