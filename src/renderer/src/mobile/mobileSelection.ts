import type { ActiveEditorSnapshot } from "../../../shared/orca";
import { languageForFile } from "../../../shared/languages";
import { resolveWorkspacePathCandidates } from "../orca/contextBuilder";
import { resolveMobileLinkTarget } from "./mode";

export interface SourceLineRange {
  /** 1-based inclusive start line */
  startLine: number;
  /** 1-based inclusive end line */
  endLine: number;
}

export interface NativeTextSelection {
  text: string;
  charCount: number;
  /** 1-based start line, or null when the rendered view has no source line map */
  startLine: number | null;
  /** 1-based end line, or null when the rendered view has no source line map */
  endLine: number | null;
}

export interface SelectableBlock {
  index: number;
  element: Element;
  /** 1-based start line, or null when unmapped */
  startLine: number | null;
  /** 1-based end line, or null when unmapped */
  endLine: number | null;
  fallbackText: string;
}

export interface BlockSelectionRange {
  anchor: number;
  start: number;
  end: number;
}

export interface BlockSelectionPayload {
  blockCount: number;
  startLine: number | null;
  endLine: number | null;
  text: string;
  charCount: number;
}

/**
 * Safely slices 1-based inclusive source lines `[startLine..endLine]` from a
 * raw `.md` / source text string. Handles both LF and CRLF line endings,
 * clamps bounds cleanly, and swaps inverted ranges.
 */
export function sliceSourceLines(
  rawText: string,
  startLine: number,
  endLine: number,
): string {
  if (!rawText) return "";
  if (!Number.isFinite(startLine) || !Number.isFinite(endLine)) return "";
  const lines = rawText.split(/\r?\n/);
  if (lines.length === 0) return "";

  const lo = Math.max(1, Math.min(Math.trunc(startLine), Math.trunc(endLine)));
  const hi = Math.min(
    lines.length,
    Math.max(Math.trunc(startLine), Math.trunc(endLine)),
  );
  if (lo > hi || lo > lines.length) return "";
  return lines.slice(lo - 1, hi).join("\n");
}

function parseNonNegativeInt(raw: string | null): number | null {
  if (raw === null) return null;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const n = Number.parseInt(trimmed, 10);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function countLinesUpToOffset(rawText: string, offset: number): number {
  const clamped = Math.max(0, Math.min(offset, rawText.length));
  let line = 1;
  for (let i = 0; i < clamped; i++) {
    if (rawText.charCodeAt(i) === 10 /* \n */) {
      line += 1;
    }
  }
  return line;
}

/**
 * Resolves the 1-based inclusive source line range for a DOM element emitted
 * by Notist (`data-notist-line` / `data-notist-line-end` / `data-notist-start`
 * / `data-notist-end`) or `MobileCodeViewer` (`data-code-line`).
 *
 * Notist's `sourceMap: true` emits 0-based `data-notist-line` /
 * `data-notist-line-end` plus UTF-16 `data-notist-start` / `data-notist-end`.
 * When `rawText` is available alongside UTF-16 offsets, trailing whitespace
 * newlines inside a node's span are trimmed so a block's end line never bleeds
 * into a following blank line or sibling list item.
 */
export function resolveElementLineRange(
  el: Element,
  rawText?: string | null,
): SourceLineRange | null {
  const codeLine = parseNonNegativeInt(el.getAttribute("data-code-line"));
  if (codeLine !== null && codeLine >= 1) {
    return { startLine: codeLine, endLine: codeLine };
  }

  const rawLine = parseNonNegativeInt(el.getAttribute("data-notist-line"));
  const rawLineEnd = parseNonNegativeInt(
    el.getAttribute("data-notist-line-end"),
  );
  const rawStart = parseNonNegativeInt(el.getAttribute("data-notist-start"));
  const rawEnd = parseNonNegativeInt(el.getAttribute("data-notist-end"));

  if (
    rawText &&
    rawStart !== null &&
    rawEnd !== null &&
    rawEnd > rawStart &&
    rawStart < rawText.length
  ) {
    const slice = rawText.slice(rawStart, Math.min(rawEnd, rawText.length));
    const trimmed = slice.replace(/[\s\r\n]+$/, "");
    const effectiveLen = trimmed.length;
    if (effectiveLen > 0) {
      // Advance past any leading newline(s) if span starts right before line break
      const leadMatch = /^[\r\n]+/.exec(trimmed);
      const effectiveStart = rawStart + (leadMatch ? leadMatch[0].length : 0);
      const effectiveLastChar = rawStart + effectiveLen - 1;
      const startLine = countLinesUpToOffset(rawText, effectiveStart);
      const endLine = Math.max(
        startLine,
        countLinesUpToOffset(rawText, effectiveLastChar),
      );
      return { startLine, endLine };
    }
  }

  if (rawLine === null) return null;

  const startLine = rawLine + 1;
  let endLine = Math.max(
    startLine,
    (rawLineEnd !== null ? rawLineEnd : rawLine) + 1,
  );

  if (rawText && endLine > startLine) {
    const lines = rawText.split(/\r?\n/);
    if (endLine > lines.length) {
      endLine = Math.max(startLine, lines.length);
    }
    // Trim trailing blank line caused by Notist block spans ending with `\n\n`
    while (endLine > startLine && (lines[endLine - 1] ?? "").trim() === "") {
      endLine -= 1;
    }
  }

  return { startLine, endLine };
}

function isElementNode(node: unknown): node is Element {
  return (
    Boolean(node) &&
    typeof node === "object" &&
    (node as { nodeType?: number }).nodeType === 1
  );
}

function closestElementFromNode(node: Node | null): Element | null {
  if (!node) return null;
  if (isElementNode(node)) return node;
  return node.parentElement ?? null;
}

/**
 * Walks upward from a DOM node toward `root` to locate the nearest element
 * carrying Notist (`data-notist-line`) or code viewer (`data-code-line`)
 * source line metadata.
 */
export function findNearestLineRange(
  node: Node | null,
  root: Element,
  rawText?: string | null,
): SourceLineRange | null {
  let cur = closestElementFromNode(node);
  while (cur) {
    const range = resolveElementLineRange(cur, rawText);
    if (range) return range;
    if (cur === root) break;
    cur = cur.parentElement;
  }
  return null;
}

/**
 * Extracts a Mode-A native text selection scoped inside `container`, mapping
 * its start and end DOM nodes back to 1-based source line numbers when
 * available.
 */
export function extractNativeTextSelection(
  selection: Selection | null,
  container: Element,
  rawText?: string | null,
): NativeTextSelection | null {
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) {
    return null;
  }

  const text = selection.toString().trim();
  if (!text) return null;

  const range = selection.getRangeAt(0);
  const startNode = range.startContainer;
  const endNode = range.endContainer;
  const ancestor = range.commonAncestorContainer;

  const intersectsContainer =
    container.contains(startNode) ||
    container.contains(endNode) ||
    container.contains(ancestor);
  if (!intersectsContainer) {
    return null;
  }

  const startLineRange = findNearestLineRange(startNode, container, rawText);
  const endLineRange = findNearestLineRange(endNode, container, rawText);

  let startLine: number | null = null;
  let endLine: number | null = null;

  if (startLineRange && endLineRange) {
    startLine = Math.min(startLineRange.startLine, endLineRange.startLine);
    endLine = Math.max(startLineRange.endLine, endLineRange.endLine);
  } else if (startLineRange) {
    startLine = startLineRange.startLine;
    endLine = startLineRange.endLine;
  } else if (endLineRange) {
    startLine = endLineRange.startLine;
    endLine = endLineRange.endLine;
  }

  return {
    text,
    charCount: text.length,
    startLine,
    endLine,
  };
}

const HEADING_TAGS = new Set(["h1", "h2", "h3", "h4", "h5", "h6"]);
const CONTAINER_BLOCK_TAGS = new Set(["li", "blockquote", "aside"]);
const ATOMIC_WRAPPER_CLASSES = [
  "notist-doc-table-wrap",
  "orca-notist-table-wrap",
  "notist-doc-code-block",
  "orca-notist-code-block",
  "notist-doc-mermaid",
  "orca-notist-mermaid",
  "katex-display",
] as const;

function hasClass(el: Element, cls: string): boolean {
  return el.classList?.contains(cls) ?? false;
}

function isAtomicWrapper(el: Element): boolean {
  for (const cls of ATOMIC_WRAPPER_CLASSES) {
    if (hasClass(el, cls)) return true;
  }
  return false;
}

function isNotistBlockCustomElement(el: Element): boolean {
  const contentMode = el.getAttribute("notist-content");
  if (contentMode === "block") return true;
  if (contentMode === "inline") return false;
  const tag = el.tagName.toLowerCase();
  if (!tag.includes("-")) return false;
  // Custom elements inside inline text (e.g., inside <p> or <span>) are inline unless marked block
  const parentTag = el.parentElement?.tagName.toLowerCase() ?? "";
  if (
    parentTag === "p" ||
    parentTag === "span" ||
    parentTag === "a" ||
    parentTag === "strong" ||
    parentTag === "em" ||
    HEADING_TAGS.has(parentTag)
  ) {
    return false;
  }
  return true;
}

function isCandidateBlockElement(el: Element): boolean {
  const tag = el.tagName.toLowerCase();
  if (tag === "tr" && el.hasAttribute("data-code-line")) return true;
  if (isAtomicWrapper(el)) return true;
  if (isNotistBlockCustomElement(el)) return true;
  if (HEADING_TAGS.has(tag)) return true;
  if (tag === "p" || tag === "li" || tag === "blockquote" || tag === "figure") {
    return true;
  }
  if (tag === "aside" && hasClass(el, "callout")) return true;
  if (tag === "table") {
    const p = el.parentElement;
    if (
      p &&
      (hasClass(p, "notist-doc-table-wrap") ||
        hasClass(p, "orca-notist-table-wrap"))
    ) {
      return false;
    }
    return true;
  }
  if (tag === "pre") {
    if (
      el.closest(
        ".notist-doc-code-block, .orca-notist-code-block, .notist-doc-mermaid, .orca-notist-mermaid",
      )
    ) {
      return false;
    }
    return true;
  }
  if (tag === "video" || tag === "audio") {
    if (el.closest("p, li, blockquote, figure, table, pre")) {
      return false;
    }
    return true;
  }
  return false;
}

function isInsideAtomicBlock(el: Element, root: Element): boolean {
  let cur = el.parentElement;
  while (cur && cur !== root) {
    if (isAtomicWrapper(cur)) return true;
    if (isNotistBlockCustomElement(cur)) return true;
    const tag = cur.tagName.toLowerCase();
    if (tag === "table" || tag === "pre" || tag === "figure") return true;
    cur = cur.parentElement;
  }
  return false;
}

function hasDirectNonWhitespaceText(el: Element): boolean {
  for (const child of Array.from(el.childNodes)) {
    if (child.nodeType === 3 /* TEXT_NODE */) {
      if ((child.textContent ?? "").trim().length > 0) {
        return true;
      }
    } else if (isElementNode(child)) {
      const tag = child.tagName.toLowerCase();
      if (
        tag === "strong" ||
        tag === "em" ||
        tag === "code" ||
        tag === "a" ||
        tag === "span" ||
        tag === "del" ||
        tag === "mark" ||
        child.getAttribute("notist-content") === "inline"
      ) {
        if ((child.textContent ?? "").trim().length > 0) {
          return true;
        }
      }
    }
  }
  return false;
}

function extractFallbackBlockText(el: Element): string {
  const notistText = el.getAttribute("notist-text");
  if (notistText && notistText.trim()) {
    return notistText.trim();
  }
  const tag = el.tagName.toLowerCase();
  if (tag === "tr" && el.hasAttribute("data-code-line")) {
    const codeCell = el.querySelector(".mobile-code-text");
    if (codeCell) return (codeCell.textContent ?? "").trimEnd();
  }
  return (el.textContent ?? "").replace(/\s+/g, " ").trim();
}

/**
 * Discovers ordered selectable blocks inside a Notist / fallback Markdown /
 * code viewer container, deduplicating nested containers cleanly so:
 * - structural wrappers (`<section>`, `<ul>`, `<ol>`) are skipped,
 * - an outer `<li>` / `<blockquote>` that wraps child blocks (`<p>`, custom
 *   chart components, nested `<ul>`) yields its child blocks individually,
 *   unless it also owns direct inline text outside child blocks,
 * - atomic blocks (tables, code blocks, Mermaid cards, Typst block math,
 *   Notist custom components) are treated as indivisible units.
 */
export function collectSelectableBlocks(
  container: Element,
  rawText?: string | null,
): SelectableBlock[] {
  const codeRows = Array.from(container.querySelectorAll("tr[data-code-line]"));
  if (codeRows.length > 0) {
    return codeRows.map((row, idx) => {
      const range = resolveElementLineRange(row, rawText);
      return {
        index: idx,
        element: row,
        startLine: range?.startLine ?? null,
        endLine: range?.endLine ?? null,
        fallbackText: extractFallbackBlockText(row),
      };
    });
  }

  const rawCandidates: Element[] = [];
  const all = Array.from(container.querySelectorAll("*"));
  for (const el of all) {
    if (!isCandidateBlockElement(el)) continue;
    if (isInsideAtomicBlock(el, container)) continue;
    rawCandidates.push(el);
  }

  const candidateSet = new Set<Element>(rawCandidates);
  const filtered: Element[] = [];

  for (const el of rawCandidates) {
    const tag = el.tagName.toLowerCase();
    if (CONTAINER_BLOCK_TAGS.has(tag)) {
      let hasChildCandidate = false;
      for (const other of rawCandidates) {
        if (other !== el && el.contains(other)) {
          hasChildCandidate = true;
          break;
        }
      }
      if (hasChildCandidate && !hasDirectNonWhitespaceText(el)) {
        candidateSet.delete(el);
        continue;
      }
    }
    filtered.push(el);
  }

  // Filter out empty decorative paragraphs (e.g. empty spacing nodes) unless custom element / media
  const blocks: SelectableBlock[] = [];
  for (const el of filtered) {
    if (!candidateSet.has(el)) continue;
    const range = resolveElementLineRange(el, rawText);
    const fallbackText = extractFallbackBlockText(el);
    const isVisual =
      isNotistBlockCustomElement(el) ||
      isAtomicWrapper(el) ||
      el.tagName.toLowerCase() === "video" ||
      el.tagName.toLowerCase() === "audio" ||
      Boolean(el.querySelector("img, svg, canvas, video, audio, table"));
    if (!isVisual && !fallbackText && !range) {
      continue;
    }
    blocks.push({
      index: blocks.length,
      element: el,
      startLine: range?.startLine ?? null,
      endLine: range?.endLine ?? null,
      fallbackText,
    });
  }

  return blocks;
}

/**
 * Shadow-DOM-aware innermost block hit-tester for tap/click events during
 * Mode-B block selection.
 */
export function hitTestSelectableBlock(
  target: EventTarget | null,
  composedPath: readonly EventTarget[] | undefined,
  blocks: readonly SelectableBlock[],
  container: Element,
): SelectableBlock | null {
  if (blocks.length === 0) return null;
  const byElement = new Map<Element, SelectableBlock>();
  for (const block of blocks) {
    byElement.set(block.element, block);
  }

  if (composedPath && composedPath.length > 0) {
    for (const node of composedPath) {
      if (node === container) break;
      if (!isElementNode(node)) continue;
      const hit = byElement.get(node);
      if (hit) return hit;
    }
  }

  let cur = closestElementFromNode(target as Node | null);
  while (cur) {
    const hit = byElement.get(cur);
    if (hit) return hit;
    if (cur === container) break;
    cur = cur.parentElement;
  }

  return null;
}

/**
 * State transition for intuitive tap-to-select + second-tap-to-range-select:
 * - Nothing selected + tap `i` -> `[i..i]` with `anchor = i`
 * - Tap `anchor` again -> deselect (`null`)
 * - Tap any other `j` -> contiguous range `[min(anchor, j)..max(anchor, j)]`
 */
export function computeBlockSelectionTransition(
  current: BlockSelectionRange | null,
  clickedIndex: number,
): BlockSelectionRange | null {
  if (!Number.isInteger(clickedIndex) || clickedIndex < 0) return current;
  if (!current) {
    return { anchor: clickedIndex, start: clickedIndex, end: clickedIndex };
  }
  if (clickedIndex === current.anchor) {
    return null;
  }
  return {
    anchor: current.anchor,
    start: Math.min(current.anchor, clickedIndex),
    end: Math.max(current.anchor, clickedIndex),
  };
}

/**
 * Builds the exact selection payload for a selected block range.
 * When `rawText` and mapped `data-notist-line` ranges are available, slices
 * the lossless original `.md` source via `sliceSourceLines` so Typst math SVGs
 * and custom Notist components inject their verbatim source code!
 */
export function buildBlockSelectionPayload(
  blocks: readonly SelectableBlock[],
  range: BlockSelectionRange,
  rawText: string | null,
): BlockSelectionPayload {
  const startIdx = Math.max(0, Math.min(range.start, range.end));
  const endIdx = Math.min(blocks.length - 1, Math.max(range.start, range.end));
  const selected = blocks.slice(startIdx, endIdx + 1);

  let minLine: number | null = null;
  let maxLine: number | null = null;
  for (const block of selected) {
    if (block.startLine !== null) {
      minLine =
        minLine === null ? block.startLine : Math.min(minLine, block.startLine);
    }
    if (block.endLine !== null) {
      maxLine =
        maxLine === null ? block.endLine : Math.max(maxLine, block.endLine);
    }
  }

  let text = "";
  if (rawText && minLine !== null && maxLine !== null) {
    text = sliceSourceLines(rawText, minLine, maxLine);
  }
  if (!text) {
    text = selected
      .map((b) => b.fallbackText)
      .filter(Boolean)
      .join("\n\n");
  }

  return {
    blockCount: selected.length,
    startLine: minLine,
    endLine: maxLine,
    text,
    charCount: text.length,
  };
}

export function formatLineRangeLabel(
  startLine: number | null,
  endLine: number | null,
): string {
  if (startLine === null || startLine <= 0) return "";
  if (endLine === null || endLine <= startLine) return `L${startLine}`;
  return `L${startLine}–L${endLine}`;
}

export function buildMobileSelectionSnapshot(
  relPath: string,
  selection: {
    text: string;
    startLine: number | null;
    endLine: number | null;
  },
  rawText?: string | null,
): ActiveEditorSnapshot {
  const startLine = selection.startLine ?? 0;
  const endLine = selection.endLine ?? startLine;
  const lang = languageForFile(relPath, rawText ?? selection.text);
  const totalLines = rawText ? rawText.split(/\r?\n/).length : 0;

  return {
    docId: `mobile:${relPath}`,
    relPath,
    virtualUri: null,
    language: lang ?? null,
    dirty: false,
    readOnly: true,
    cursor: startLine > 0 ? { line: startLine, column: 1 } : null,
    selections: [
      {
        startLine,
        startColumn: 1,
        endLine,
        endColumn: 1,
        text: selection.text,
        isEmpty: selection.text.length === 0,
      },
    ],
    totalLines,
    updatedAt: Date.now(),
  };
}

export function buildMobileFileSnapshot(
  relPath: string | null,
  rawText?: string | null,
  options?: { dirty?: boolean },
): ActiveEditorSnapshot | null {
  if (!relPath) return null;
  const lang = languageForFile(relPath, rawText ?? "");
  return {
    docId: `mobile:${relPath}`,
    relPath,
    virtualUri: null,
    language: lang ?? null,
    dirty: Boolean(options?.dirty),
    readOnly: !options?.dirty,
    cursor: null,
    selections: [],
    totalLines: rawText ? rawText.split(/\r?\n/).length : 0,
    updatedAt: Date.now(),
  };
}

export function syncBlockSelectionDomClasses(
  blocks: readonly SelectableBlock[],
  range: BlockSelectionRange | null,
  active: boolean,
): void {
  for (const block of blocks) {
    const el = block.element;
    if (!active) {
      el.classList.remove(
        "mobile-block-selectable",
        "mobile-block-selected",
        "mobile-block-anchor",
      );
      el.removeAttribute("data-mobile-block-idx");
      continue;
    }
    el.classList.add("mobile-block-selectable");
    el.setAttribute("data-mobile-block-idx", String(block.index));
    const isSelected =
      range !== null && block.index >= range.start && block.index <= range.end;
    const isAnchor = range !== null && block.index === range.anchor;
    el.classList.toggle("mobile-block-selected", isSelected);
    el.classList.toggle("mobile-block-anchor", isAnchor);
  }
}

/**
 * Resolves a link or `file://` path from an Orca reply into a Vault-relative
 * document path + optional line / anchor, matching against the live Vault file
 * index so host-absolute `file:///.../Vault/...` links emitted by Life also
 * open seamlessly in the mobile reader.
 */
export function resolveMobileChatDocumentTarget(
  rawTarget: string,
  options: {
    currentFilePath: string | null;
    allFiles: readonly string[];
    activeScopePath: string;
  },
): { relPath: string; line?: number | null; anchor?: string | null } | null {
  let target = rawTarget.trim();
  if (!target) return null;

  let line: number | null = null;
  let anchor: string | null = null;

  if (/^file:\/\//i.test(target)) {
    const hashIdx = target.indexOf("#");
    const hashPart = hashIdx >= 0 ? target.slice(hashIdx + 1) : "";
    const withoutHash = hashIdx >= 0 ? target.slice(0, hashIdx) : target;
    const lineMatch = /^L(\d+)(?:-L?\d+)?$/i.exec(hashPart);
    if (lineMatch) {
      line = Math.max(1, Number.parseInt(lineMatch[1]!, 10));
    } else if (hashPart) {
      anchor = hashPart;
    }

    let pathPart = withoutHash.replace(/^file:\/\//i, "");
    try {
      pathPart = decodeURIComponent(pathPart);
    } catch {
      // keep raw
    }
    pathPart = pathPart.replace(/\\/g, "/");
    const colonLine = /:(\d+)(?::\d+)?$/.exec(pathPart);
    if (colonLine) {
      line = Math.max(1, Number.parseInt(colonLine[1]!, 10));
      pathPart = pathPart.slice(0, colonLine.index);
    }

    const sortedMatches = options.allFiles
      .filter(
        (rel) =>
          pathPart === rel ||
          pathPart === `/${rel}` ||
          pathPart.endsWith(`/${rel}`),
      )
      .sort((a, b) => b.length - a.length);
    if (sortedMatches[0]) {
      return { relPath: sortedMatches[0], line, anchor };
    }
    return null;
  }

  const hashLine = /#L(\d+)(?:-L?\d+)?$/i.exec(target);
  if (hashLine) {
    line = Math.max(1, Number.parseInt(hashLine[1]!, 10));
    target = target.slice(0, hashLine.index);
  } else {
    const colonLine = /:(\d+)(?::\d+)?$/.exec(target);
    if (colonLine && !/^[a-z]+:\/\//i.test(target)) {
      line = Math.max(1, Number.parseInt(colonLine[1]!, 10));
      target = target.slice(0, colonLine.index);
    }
  }

  const resolved = resolveMobileLinkTarget(
    target,
    options.currentFilePath ?? "",
    options.allFiles,
  );
  if (resolved.kind === "file") {
    return {
      relPath: resolved.relPath,
      line,
      anchor: resolved.anchor ?? anchor,
    };
  }

  const candidates = resolveWorkspacePathCandidates(target, {
    activeScopePath: options.activeScopePath,
    activeDocRelPath: options.currentFilePath,
    scopePaths: options.activeScopePath ? [options.activeScopePath] : [],
    loadedDocPaths: options.allFiles,
  });
  const fileSet = new Set(options.allFiles);
  for (const candidate of candidates) {
    if (fileSet.has(candidate)) {
      return { relPath: candidate, line, anchor };
    }
  }
  return null;
}
