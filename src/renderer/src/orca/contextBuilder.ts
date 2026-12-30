import type {
  ActiveEditorSnapshot,
  OrcaBotChatSummary,
  OrcaSavedAttachment,
} from "@shared/orca";
import { getTransport } from "../transport";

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
  pinned?: boolean;
  autoSynced?: boolean;
  selectionSignature?: string;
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
  pinned?: boolean;
  autoSynced?: boolean;
}

export interface DiagnosticsContextChip {
  id: string;
  kind: "diagnostics";
  label: string;
  errors: number;
  warnings: number;
  nearestSummary?: string;
  pinned?: boolean;
}

export type OrcaContextChip =
  SelectionContextChip | FileContextChip | DiagnosticsContextChip;

export interface SentFileContextFingerprint {
  vaultRoot: string;
  activeScope: string;
  targetPath: string;
  dirty: boolean;
}

export interface ParsedAttachedImage {
  path: string;
  filename: string;
  previewUrl: string | null;
}

export interface ParsedUserMessagePayload {
  contextBlock: string | null;
  contextBadge: string | null;
  attachedImages: ParsedAttachedImage[];
  body: string;
}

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
  const normalized = relPath.replace(/\\/g, "/");
  const idx = normalized.lastIndexOf("/");
  return idx === -1 ? normalized : normalized.slice(idx + 1);
}

export function computeSelectionSignature(
  snapshot: ActiveEditorSnapshot | null,
): string | null {
  if (!snapshot || !snapshot.relPath) return null;
  const nonEmpty = snapshot.selections.filter(
    (s) => !s.isEmpty && s.text.length > 0,
  );
  if (nonEmpty.length === 0) return null;
  const target = snapshot.virtualUri || snapshot.relPath;
  const parts = nonEmpty.map(
    (s) =>
      `${s.startLine}:${s.startColumn}-${s.endLine}:${s.endColumn}:${s.text.length}:${s.text.slice(0, 24)}`,
  );
  return `${target}|${parts.join("|")}`;
}

export function formatFileChipLabel(relPath: string, dirty: boolean): string {
  const fileName = basenameOf(relPath);
  return dirty ? `${fileName} · unsaved` : fileName;
}

export function formatSelectionChipLabel(
  relPath: string,
  startLine: number,
  endLine: number,
  dirty: boolean,
): string {
  const fileName = basenameOf(relPath);
  const rangeLabel =
    startLine > 0 && endLine > 0
      ? startLine === endLine
        ? `L${startLine}`
        : `L${startLine}-${endLine}`
      : "selection";
  return dirty
    ? `${fileName} ${rangeLabel} · unsaved`
    : `${fileName} ${rangeLabel}`;
}

export function withChipDirtyState<T extends OrcaContextChip>(
  chip: T,
  dirty: boolean,
): T {
  if (chip.kind === "diagnostics") return chip;
  const nextLabel =
    chip.kind === "file"
      ? formatFileChipLabel(chip.relPath, dirty)
      : formatSelectionChipLabel(
          chip.relPath,
          chip.startLine,
          chip.endLine,
          dirty,
        );
  if (chip.dirty === dirty && chip.label === nextLabel) {
    return chip;
  }
  return {
    ...chip,
    dirty,
    label: nextLabel,
  };
}

export function createAutoFileChipFromEditor(
  snapshot: ActiveEditorSnapshot | null,
): FileContextChip | null {
  if (!snapshot || !snapshot.relPath) return null;
  return {
    id: `auto-file:${snapshot.virtualUri || snapshot.relPath}`,
    kind: "file",
    label: formatFileChipLabel(snapshot.relPath, snapshot.dirty),
    relPath: snapshot.relPath,
    virtualUri: snapshot.virtualUri,
    language: snapshot.language,
    dirty: snapshot.dirty,
    cursorLine: snapshot.cursor?.line,
    cursorColumn: snapshot.cursor?.column,
    autoSynced: true,
    pinned: false,
  };
}

export function createAutoSelectionChipFromEditor(
  snapshot: ActiveEditorSnapshot | null,
): SelectionContextChip | null {
  if (!snapshot || !snapshot.relPath) return null;
  const nonEmpty = snapshot.selections.filter(
    (s) => !s.isEmpty && s.text.length > 0,
  );
  if (nonEmpty.length === 0) return null;
  const first = nonEmpty[0]!;
  const last = nonEmpty[nonEmpty.length - 1]!;
  const combinedText = nonEmpty.map((s) => s.text).join("\n---\n");
  const sig = computeSelectionSignature(snapshot) ?? undefined;
  return {
    id: `auto-sel:${snapshot.relPath}:${first.startLine}:${last.endLine}`,
    kind: "selection",
    label: formatSelectionChipLabel(
      snapshot.relPath,
      first.startLine,
      last.endLine,
      snapshot.dirty,
    ),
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
    autoSynced: true,
    pinned: false,
    selectionSignature: sig,
  };
}

export function createChipsFromEditor(
  snapshot: ActiveEditorSnapshot | null,
  diagnostics?: DiagnosticsSnapshotForChip | null,
): OrcaContextChip[] {
  const chips: OrcaContextChip[] = [];

  if (snapshot && snapshot.relPath) {
    const nonEmpty = snapshot.selections.filter(
      (s) => !s.isEmpty && s.text.length > 0,
    );

    if (nonEmpty.length > 0) {
      const first = nonEmpty[0]!;
      const last = nonEmpty[nonEmpty.length - 1]!;
      const combinedText = nonEmpty.map((s) => s.text).join("\n---\n");
      chips.push({
        id: `sel:${snapshot.relPath}:${first.startLine}:${last.endLine}`,
        kind: "selection",
        label: formatSelectionChipLabel(
          snapshot.relPath,
          first.startLine,
          last.endLine,
          snapshot.dirty,
        ),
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
      chips.push({
        id: `file:${snapshot.relPath}`,
        kind: "file",
        label: formatFileChipLabel(snapshot.relPath, snapshot.dirty),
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

export const ATTACHED_IMAGES_HEADER = "[Attached Images]";
export const ATTACHED_IMAGES_FOOTER =
  "(Please inspect attached image file(s) with read_file.)";

export function buildAttachedImagesBlock(
  attachments: readonly Pick<OrcaSavedAttachment, "path">[],
): string {
  if (attachments.length === 0) return "";
  const lines = [
    ATTACHED_IMAGES_HEADER,
    ...attachments.map((att) => `- ${att.path}`),
    ATTACHED_IMAGES_FOOTER,
  ];
  return lines.join("\n");
}

export interface ResolvePushContextOptions extends BuildPushContextOptions {
  lastSentFileContext?: SentFileContextFingerprint | null;
}

export interface ResolvePushContextResult {
  header: string;
  deduped: boolean;
  nextFingerprint: SentFileContextFingerprint | null;
}

export function isSameFileContextFingerprint(
  a: SentFileContextFingerprint | null | undefined,
  b: SentFileContextFingerprint | null | undefined,
): boolean {
  if (!a || !b) return false;
  return (
    a.vaultRoot === b.vaultRoot &&
    a.activeScope === b.activeScope &&
    a.targetPath === b.targetPath &&
    a.dirty === b.dirty
  );
}

export function resolvePushContextForSend(
  options: ResolvePushContextOptions,
): ResolvePushContextResult {
  if (options.chips.length === 0) {
    return {
      header: "",
      deduped: false,
      nextFingerprint: options.lastSentFileContext ?? null,
    };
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
  const currentFingerprint: SentFileContextFingerprint | null = primary
    ? {
        vaultRoot: options.vaultRoot ?? "",
        activeScope: options.activeScope ?? "",
        targetPath: primary.virtualUri || primary.relPath,
        dirty: primary.dirty,
      }
    : null;

  // Deduplicate same-session unchanged file-only context (unless explicitly pinned)
  if (
    !selChip &&
    !diagChip &&
    fileChip &&
    !fileChip.pinned &&
    currentFingerprint &&
    isSameFileContextFingerprint(
      options.lastSentFileContext,
      currentFingerprint,
    )
  ) {
    return {
      header: "",
      deduped: true,
      nextFingerprint: currentFingerprint,
    };
  }

  const header = buildPushContextHeader(options);
  return {
    header,
    deduped: false,
    nextFingerprint: currentFingerprint ?? options.lastSentFileContext ?? null,
  };
}

export function consumeOneShotChipsAfterSend(
  chips: readonly OrcaContextChip[],
): OrcaContextChip[] {
  return chips.filter((chip) => {
    if (chip.pinned) return true;
    if (chip.kind === "file" && chip.autoSynced) return true;
    return false;
  });
}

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
    const hasValidLines = selChip.startLine > 0 && selChip.endLine > 0;
    const rangeTag = hasValidLines
      ? selChip.startLine === selChip.endLine
        ? `L${selChip.startLine}`
        : `L${selChip.startLine}-L${selChip.endLine}`
      : "";
    const langFence = selChip.language ?? "";
    lines.push(
      rangeTag
        ? `selection (${rangeTag}, ${selChip.charCount} chars):`
        : `selection (${selChip.charCount} chars):`,
    );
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
  attachmentsBlock = "",
): string {
  const parts = [
    pushHeader.trim(),
    attachmentsBlock.trim(),
    userText.trim(),
  ].filter(Boolean);
  return parts.join("\n\n");
}

const ORCA_ATTACHMENT_PATH_RE =
  /(?:^|[\\/])orca-attachments[\\/]([A-Za-z0-9._-]+\.(?:png|jpe?g|webp|gif))$/i;

export function deriveAttachmentPreviewUrl(absPath: string): string | null {
  const trimmed = absPath.trim();
  const match = ORCA_ATTACHMENT_PATH_RE.exec(trimmed);
  if (!match) return null;
  return getTransport().assets.orcaAttachmentUrl(match[1]!);
}

export function parseUserMessagePayload(
  rawText: string,
): ParsedUserMessagePayload {
  let remaining = rawText;
  let contextBlock: string | null = null;
  let contextBadge: string | null = null;

  if (remaining.startsWith("[Celestite Context]\n")) {
    const footerIdx = remaining.indexOf(CONTEXT_FOOTER_LINE);
    if (footerIdx !== -1) {
      const blockEnd = footerIdx + CONTEXT_FOOTER_LINE.length;
      contextBlock = remaining.slice(0, blockEnd);
      remaining = remaining.slice(blockEnd).replace(/^\s+/, "");

      const fileMatch = /^active_file:\s+([^\s(]+)/m.exec(contextBlock);
      const selMatch = /^selection\s+\(([^,)]+)/m.exec(contextBlock);
      let badge = "Context";
      if (fileMatch) {
        const base = basenameOf(fileMatch[1]!);
        badge = selMatch ? `${base} ${selMatch[1]}` : base;
      }
      contextBadge = badge;
    }
  }

  const attachedImages: ParsedAttachedImage[] = [];
  const pushImagePath = (rawPath: string) => {
    const clean = rawPath.trim();
    if (!clean) return;
    attachedImages.push({
      path: clean,
      filename: basenameOf(clean),
      previewUrl: deriveAttachmentPreviewUrl(clean),
    });
  };

  if (remaining.startsWith(`${ATTACHED_IMAGES_HEADER}\n`)) {
    const footerIdx = remaining.indexOf(ATTACHED_IMAGES_FOOTER);
    if (footerIdx !== -1) {
      const blockEnd = footerIdx + ATTACHED_IMAGES_FOOTER.length;
      const imageBlock = remaining.slice(0, blockEnd);
      for (const line of imageBlock.split(/\r?\n/)) {
        const itemMatch = /^-\s+(.+)$/.exec(line.trim());
        if (itemMatch) {
          pushImagePath(itemMatch[1]!);
        }
      }
      remaining = remaining.slice(blockEnd).replace(/^\s+/, "");
    }
  }

  // Also support single-line `[Attached Image: /path/to/file.png]` headers
  while (remaining.startsWith("[Attached Image:")) {
    const lineEnd = remaining.indexOf("\n");
    const firstLine = lineEnd === -1 ? remaining : remaining.slice(0, lineEnd);
    const singleMatch = /^\[Attached Image:\s*(.+?)\]\s*$/.exec(
      firstLine.trim(),
    );
    if (!singleMatch) break;
    pushImagePath(singleMatch[1]!);
    remaining =
      lineEnd === -1 ? "" : remaining.slice(lineEnd + 1).replace(/^\s+/, "");
  }

  return {
    contextBlock,
    contextBadge,
    attachedImages,
    body: remaining,
  };
}

export function splitPushContextPrefix(rawText: string): {
  contextBlock: string | null;
  contextBadge: string | null;
  body: string;
} {
  const parsed = parseUserMessagePayload(rawText);
  return {
    contextBlock: parsed.contextBlock,
    contextBadge: parsed.contextBadge,
    body: parsed.body || (parsed.attachedImages.length > 0 ? "" : rawText),
  };
}

export function stripProtocolFromPreview(
  raw: string | null | undefined,
): string {
  if (!raw) return "";
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (/^(?:─{3,}|-{3,})\s*From:\s/i.test(trimmed)) return "";
  const parsed = parseUserMessagePayload(trimmed);
  const text = parsed.body.replace(/\s+/g, " ").trim();
  if (text) return text;
  if (parsed.attachedImages.length > 0) {
    return parsed.attachedImages.length === 1
      ? "[Image]"
      : `[${parsed.attachedImages.length} images]`;
  }
  return "";
}

export function filterAndSortBotChats(
  chats: readonly OrcaBotChatSummary[],
  query: string,
): OrcaBotChatSummary[] {
  const needle = query.trim().toLowerCase();
  const filtered = needle
    ? chats.filter((chat) => {
        if (chat.title.toLowerCase().includes(needle)) return true;
        if (chat.id.toLowerCase().includes(needle)) return true;
        if (chat.home && "home".includes(needle)) return true;
        const preview = stripProtocolFromPreview(
          chat.lastSaid || chat.lastAsked,
        ).toLowerCase();
        return preview.includes(needle);
      })
    : [...chats];

  filtered.sort((a, b) => {
    if (b.lastActivityAt !== a.lastActivityAt) {
      return b.lastActivityAt - a.lastActivityAt;
    }
    if (a.home !== b.home) return a.home ? -1 : 1;
    return a.title.localeCompare(b.title);
  });

  return filtered;
}

export function formatElapsedDuration(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  if (totalSeconds < 60) {
    return `${totalSeconds}s`;
  }
  const totalMinutes = Math.floor(totalSeconds / 60);
  const remSeconds = totalSeconds % 60;
  if (totalMinutes < 60) {
    return `${totalMinutes}m ${String(remSeconds).padStart(2, "0")}s`;
  }
  const hours = Math.floor(totalMinutes / 60);
  const remMinutes = totalMinutes % 60;
  return `${hours}h ${String(remMinutes).padStart(2, "0")}m`;
}

export function formatRelativeTime(
  timestampMs: number,
  nowMs = Date.now(),
): string {
  if (!timestampMs || !Number.isFinite(timestampMs)) return "";
  const diffSec = Math.max(0, Math.floor((nowMs - timestampMs) / 1000));
  if (diffSec < 60) return "now";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay < 14) return `${diffDay}d`;
  const date = new Date(timestampMs);
  return `${date.getMonth() + 1}/${date.getDate()}`;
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
