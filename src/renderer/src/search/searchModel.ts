import type {
  VaultSearchMatch,
  VaultSearchOptions,
  VaultSearchResult,
} from "../../../shared/ipc";

export interface FuzzyFileMatch {
  path: string;
  name: string;
  dir: string;
  score: number;
}

export interface ParsedQuickOpenQuery {
  fileQuery: string;
  /** 1-based line number when `:line` suffix is provided */
  line: number | null;
  /** 1-based column number when `:line:col` suffix is provided */
  column: number | null;
}

export interface SearchFileGroup {
  path: string;
  fileName: string;
  dir: string;
  matches: VaultSearchMatch[];
}

export interface DirtyBufferEntry {
  /** Vault-relative POSIX file path */
  path: string;
  /** Current unsaved text content in the editor */
  content: string;
}

export interface HighlightSegment {
  text: string;
  matched: boolean;
}

const MAX_SNIPPET_CHARS = 240;
const UNICODE_WORD_CHAR_RE = /[\p{L}\p{N}_]/u;

function normalizePosixPath(rawPath: string): string {
  const parts: string[] = [];
  for (const seg of rawPath.replace(/\\/g, "/").split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (parts.length > 0) parts.pop();
      continue;
    }
    parts.push(seg);
  }
  return parts.join("/");
}

export function splitSearchRelPath(relPath: string): {
  fileName: string;
  dir: string;
} {
  const clean = normalizePosixPath(relPath);
  const idx = clean.lastIndexOf("/");
  if (idx < 0) return { fileName: clean, dir: "" };
  return {
    fileName: clean.slice(idx + 1),
    dir: clean.slice(0, idx),
  };
}

export function isSearchAbortError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  return (err as { name?: unknown }).name === "AbortError";
}

export interface TrimmedSearchSnippet {
  lineText: string;
  matchStart: number;
  matchEnd: number;
}

/**
 * Trims leading indentation and excessive prefix before the matched span so
 * highlighted `<mark>` hits remain fully visible in narrow (~220px) sidebars.
 */
export function trimSnippetForNarrowSidebar(
  rawLineText: string,
  rawMatchStart: number,
  rawMatchEnd: number,
  leadLimit = 12,
  targetLead = 9,
): TrimmedSearchSnippet {
  const safeStart = Math.max(0, Math.min(rawLineText.length, rawMatchStart));
  const safeEnd = Math.max(
    safeStart,
    Math.min(rawLineText.length, rawMatchEnd),
  );

  // Strip leading whitespace without cutting into the match itself
  let indent = 0;
  while (
    indent < safeStart &&
    (rawLineText[indent] === " " || rawLineText[indent] === "\t")
  ) {
    indent += 1;
  }

  const trimmed = rawLineText.slice(indent);
  const matchStart = safeStart - indent;
  const matchEnd = safeEnd - indent;

  if (matchStart <= leadLimit) {
    return { lineText: trimmed, matchStart, matchEnd };
  }

  const idealCut = Math.max(0, matchStart - targetLead);
  const minCut = Math.max(0, matchStart - leadLimit);
  const maxCut = Math.max(minCut, matchStart - 4);
  let cut = idealCut;

  // Prefer snapping right after a whitespace boundary near idealCut
  let bestSpaceCut = -1;
  let bestDist = Number.POSITIVE_INFINITY;
  for (let i = minCut; i <= maxCut; i += 1) {
    if (i > 0 && /\s/.test(trimmed[i - 1]!) && !/\s/.test(trimmed[i] ?? "")) {
      const dist = Math.abs(i - idealCut);
      if (dist < bestDist) {
        bestDist = dist;
        bestSpaceCut = i;
      }
    }
  }
  if (bestSpaceCut >= 0) {
    cut = bestSpaceCut;
  }

  // Avoid splitting a UTF-16 surrogate pair
  if (cut > 0 && cut < trimmed.length) {
    const code = trimmed.charCodeAt(cut);
    if (code >= 0xdc00 && code <= 0xdfff) {
      cut += 1;
    }
  }

  if (cut <= 0) {
    return { lineText: trimmed, matchStart, matchEnd };
  }

  const tail = trimmed.slice(cut);
  if (tail.startsWith("…")) {
    return {
      lineText: tail,
      matchStart: Math.max(0, matchStart - cut),
      matchEnd: Math.max(0, matchEnd - cut),
    };
  }

  return {
    lineText: `…${tail}`,
    matchStart: Math.max(0, matchStart - cut + 1),
    matchEnd: Math.max(0, matchEnd - cut + 1),
  };
}

/**
 * Parses comma-separated glob input strings (e.g. `"*.md, notes/**"`).
 */
export function parseGlobInput(raw: string): string[] {
  if (!raw.trim()) return [];
  const out: string[] = [];
  for (const part of raw.split(",")) {
    const clean = part.trim().replace(/\\/g, "/");
    if (clean) out.push(clean);
  }
  return out;
}

/**
 * Parses Quick Open input supporting optional `:line` or `:line:column` suffix
 * (e.g. `"notes/spec.md:42"`, `"README.md:10:5"`, or `":42"`).
 */
export function parseQuickOpenQuery(rawInput: string): ParsedQuickOpenQuery {
  const trimmed = rawInput.trim();
  if (!trimmed) {
    return { fileQuery: "", line: null, column: null };
  }

  const lineColMatch = /^(.*?):(\d+)(?::(\d+))?$/.exec(trimmed);
  if (lineColMatch) {
    const line = Number.parseInt(lineColMatch[2]!, 10);
    const col = lineColMatch[3] ? Number.parseInt(lineColMatch[3], 10) : null;
    return {
      fileQuery: lineColMatch[1]!.trim(),
      line: Number.isFinite(line) && line >= 1 ? line : null,
      column: col !== null && Number.isFinite(col) && col >= 1 ? col : null,
    };
  }

  // Allow trailing empty `:` while user is still typing `:42`
  if (trimmed.endsWith(":")) {
    return {
      fileQuery: trimmed.slice(0, -1).trim(),
      line: null,
      column: null,
    };
  }

  return { fileQuery: trimmed, line: null, column: null };
}

/**
 * Fast, case-insensitive fuzzy file matcher shared by desktop Quick Open and
 * mobile file jumper.
 */
export function fuzzyFilterFilePaths(
  files: readonly string[],
  rawQuery: string,
  limit = 60,
): FuzzyFileMatch[] {
  const q = rawQuery.trim().toLowerCase();
  if (!q) {
    return files.slice(0, limit).map((path) => {
      const { fileName, dir } = splitSearchRelPath(path);
      return {
        path,
        name: fileName,
        dir,
        score: 0,
      };
    });
  }

  const tokens = q.split(/\s+/).filter(Boolean);
  const matches: FuzzyFileMatch[] = [];

  for (const path of files) {
    const { fileName: name, dir } = splitSearchRelPath(path);
    const lowerPath = path.toLowerCase();
    const lowerName = name.toLowerCase();

    let totalScore = 0;
    let allMatched = true;

    for (const token of tokens) {
      let tokenScore = 0;
      if (lowerName === token) {
        tokenScore = 200;
      } else if (lowerName.startsWith(token)) {
        tokenScore = 150 - Math.min(30, lowerName.length - token.length);
      } else {
        const nameIdx = lowerName.indexOf(token);
        if (nameIdx >= 0) {
          tokenScore = 110 - Math.min(40, nameIdx);
        } else {
          const pathIdx = lowerPath.indexOf(token);
          if (pathIdx >= 0) {
            tokenScore = 70 - Math.min(30, pathIdx / 4);
          } else {
            // Subsequence check on path
            let pi = 0;
            let gaps = 0;
            for (let ti = 0; ti < token.length; ti += 1) {
              const found = lowerPath.indexOf(token[ti]!, pi);
              if (found === -1) {
                pi = -1;
                break;
              }
              if (ti > 0 && found > pi) {
                gaps += found - pi;
              }
              pi = found + 1;
            }
            if (pi === -1) {
              allMatched = false;
              break;
            }
            tokenScore = Math.max(10, 45 - Math.min(35, gaps));
          }
        }
      }
      totalScore += tokenScore;
    }

    if (allMatched) {
      // Slight tie-breaker preference for shorter paths
      matches.push({
        path,
        name,
        dir,
        score: totalScore - path.length * 0.01,
      });
    }
  }

  matches.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
  return matches.slice(0, limit);
}

/**
 * Splits a label (filename or directory) into highlighted and plain segments
 * matching the query tokens (preferring contiguous substring, falling back to subsequence).
 */
export function buildFuzzyHighlightSegments(
  text: string,
  rawQuery: string,
): HighlightSegment[] {
  const q = rawQuery.trim().toLowerCase();
  if (!q || !text) {
    return text ? [{ text, matched: false }] : [];
  }

  const lower = text.toLowerCase();
  const mask = new Uint8Array(text.length);
  const tokens = q.split(/\s+/).filter(Boolean);

  for (const token of tokens) {
    const idx = lower.indexOf(token);
    if (idx >= 0) {
      for (let i = idx; i < idx + token.length; i += 1) {
        mask[i] = 1;
      }
      continue;
    }
    let pos = 0;
    const positions: number[] = [];
    for (let ti = 0; ti < token.length; ti += 1) {
      const found = lower.indexOf(token[ti]!, pos);
      if (found === -1) {
        positions.length = 0;
        break;
      }
      positions.push(found);
      pos = found + 1;
    }
    for (const p of positions) {
      mask[p] = 1;
    }
  }

  const segments: HighlightSegment[] = [];
  let start = 0;
  while (start < text.length) {
    const matched = mask[start] === 1;
    let end = start + 1;
    while (end < text.length && (mask[end] === 1) === matched) {
      end += 1;
    }
    segments.push({ text: text.slice(start, end), matched });
    start = end;
  }
  return segments;
}

/**
 * Groups flat `VaultSearchMatch[]` by file path, sorted deterministically by
 * path and then `(line, column)` within each file.
 */
export function groupSearchMatchesByFile(
  matches: readonly VaultSearchMatch[],
): SearchFileGroup[] {
  if (matches.length === 0) return [];
  const byPath = new Map<string, VaultSearchMatch[]>();
  for (const match of matches) {
    const list = byPath.get(match.path);
    if (list) list.push(match);
    else byPath.set(match.path, [match]);
  }

  const groups: SearchFileGroup[] = [];
  for (const [path, items] of byPath.entries()) {
    items.sort((a, b) =>
      a.line !== b.line ? a.line - b.line : a.column - b.column,
    );
    const { fileName, dir } = splitSearchRelPath(path);
    groups.push({
      path,
      fileName,
      dir,
      matches: items,
    });
  }
  groups.sort((a, b) => a.path.localeCompare(b.path));
  return groups;
}

function escapeRegexChar(ch: string): string {
  return ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function compileClientGlob(rawPattern: string): (relPath: string) => boolean {
  let pattern = rawPattern.trim().replace(/\\/g, "/");
  if (pattern.startsWith("!")) {
    pattern = pattern.slice(1);
  }
  let dirOnly = false;
  if (pattern.endsWith("/")) {
    dirOnly = true;
    pattern = pattern.replace(/\/+$/, "");
  }
  let anchored = false;
  if (pattern.startsWith("/")) {
    anchored = true;
    pattern = pattern.replace(/^\/+/, "");
  }
  const hasSlash = pattern.includes("/");

  let regexStr = "";
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i]!;
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        if (pattern[i + 2] === "/") {
          regexStr += "(?:.*/)?";
          i += 2;
        } else {
          regexStr += ".*";
          i += 1;
        }
      } else {
        regexStr += "[^/]*";
      }
    } else if (ch === "?") {
      regexStr += "[^/]";
    } else if (ch === "[") {
      const closeIdx = pattern.indexOf("]", i + 1);
      if (closeIdx !== -1) {
        const inner = pattern.slice(i + 1, closeIdx).replace(/^!/, "^");
        regexStr += `[${inner}]`;
        i = closeIdx;
      } else {
        regexStr += "\\[";
      }
    } else if (ch === "{") {
      const closeIdx = pattern.indexOf("}", i + 1);
      if (closeIdx !== -1) {
        const alts = pattern
          .slice(i + 1, closeIdx)
          .split(",")
          .map((alt) =>
            alt
              .split("")
              .map((c) => escapeRegexChar(c))
              .join(""),
          )
          .join("|");
        regexStr += `(?:${alts})`;
        i = closeIdx;
      } else {
        regexStr += "\\{";
      }
    } else {
      regexStr += escapeRegexChar(ch);
    }
  }

  try {
    if (dirOnly) {
      const reDir =
        anchored || hasSlash
          ? new RegExp(`^${regexStr}/`)
          : new RegExp(`(?:^|/)${regexStr}/`);
      return (relPath) => reDir.test(relPath);
    }
    const re =
      anchored || hasSlash
        ? new RegExp(`^${regexStr}(?:/.*)?$`)
        : new RegExp(`(?:^|/)${regexStr}(?:/.*)?$`);
    return (relPath) => re.test(relPath);
  } catch {
    return () => false;
  }
}

function buildClientSnippet(
  rawLine: string,
  matchStart: number,
  matchEnd: number,
): { lineText: string; matchStart: number; matchEnd: number } {
  const line = rawLine.replace(/\r?\n$/, "");
  if (line.length <= MAX_SNIPPET_CHARS) {
    return {
      lineText: line,
      matchStart: Math.max(0, Math.min(matchStart, line.length)),
      matchEnd: Math.max(0, Math.min(matchEnd, line.length)),
    };
  }
  const matchLen = Math.max(1, matchEnd - matchStart);
  const contextBefore = Math.floor((MAX_SNIPPET_CHARS - matchLen) / 2);
  let sliceStart = Math.max(0, matchStart - Math.max(24, contextBefore));
  let sliceEnd = Math.min(line.length, sliceStart + MAX_SNIPPET_CHARS);
  if (sliceEnd - sliceStart < MAX_SNIPPET_CHARS && sliceStart > 0) {
    sliceStart = Math.max(0, sliceEnd - MAX_SNIPPET_CHARS);
  }
  const prefix = sliceStart > 0 ? "…" : "";
  const suffix = sliceEnd < line.length ? "…" : "";
  const body = line.slice(sliceStart, sliceEnd);
  const offset = prefix.length - sliceStart;
  return {
    lineText: `${prefix}${body}${suffix}`,
    matchStart: Math.max(0, matchStart + offset),
    matchEnd: Math.min(
      prefix.length + body.length + suffix.length,
      Math.max(0, matchEnd + offset),
    ),
  };
}

function isClientWordBoundary(
  line: string,
  start: number,
  end: number,
): boolean {
  const before = start > 0 ? line[start - 1] : undefined;
  const after = end < line.length ? line[end] : undefined;
  if (before && UNICODE_WORD_CHAR_RE.test(before)) return false;
  if (after && UNICODE_WORD_CHAR_RE.test(after)) return false;
  return true;
}

function isBlockedClientPath(relPath: string): boolean {
  const segs = relPath.split("/");
  if (segs.includes(".git")) return true;
  const last = (segs[segs.length - 1] ?? "").toLowerCase();
  return last === ".env" || last.startsWith(".env.");
}

function searchBufferContent(
  path: string,
  content: string,
  query: string,
  options: {
    caseSensitive: boolean;
    wholeWord: boolean;
    regex: boolean;
    compiledRegex: RegExp | null;
    maxMatchesPerFile: number;
  },
): VaultSearchMatch[] {
  const matches: VaultSearchMatch[] = [];
  const lines = content.split(/\r?\n/);
  const needle = options.caseSensitive ? query : query.toLowerCase();

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
    const lineText = lines[lineIdx]!;

    if (options.regex && options.compiledRegex) {
      options.compiledRegex.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = options.compiledRegex.exec(lineText)) !== null) {
        const matchText = m[0] ?? "";
        const found = m.index;
        const end = found + matchText.length;
        if (matchText.length === 0) {
          options.compiledRegex.lastIndex = found + 1;
          if (options.compiledRegex.lastIndex > lineText.length) break;
          continue;
        }
        if (options.wholeWord && !isClientWordBoundary(lineText, found, end)) {
          continue;
        }
        const snippet = buildClientSnippet(lineText, found, end);
        matches.push({
          path,
          line: lineIdx + 1,
          column: found + 1,
          lineText: snippet.lineText,
          matchStart: snippet.matchStart,
          matchEnd: snippet.matchEnd,
        });
        if (matches.length >= options.maxMatchesPerFile) return matches;
      }
    } else {
      const haystack = options.caseSensitive
        ? lineText
        : lineText.toLowerCase();
      let pos = 0;
      while (pos <= haystack.length) {
        const found = haystack.indexOf(needle, pos);
        if (found === -1) break;
        const end = found + query.length;
        if (options.wholeWord && !isClientWordBoundary(lineText, found, end)) {
          pos = found + 1;
          continue;
        }
        const snippet = buildClientSnippet(lineText, found, end);
        matches.push({
          path,
          line: lineIdx + 1,
          column: found + 1,
          lineText: snippet.lineText,
          matchStart: snippet.matchStart,
          matchEnd: snippet.matchEnd,
        });
        if (matches.length >= options.maxMatchesPerFile) return matches;
        pos = found + Math.max(1, needle.length);
      }
    }
  }

  return matches;
}

/**
 * Overlays in-memory unsaved (dirty) document buffers onto disk search results
 * so edited content and shifted line numbers are reflected immediately without
 * waiting for save.
 */
export function applyDirtyBufferOverrides(
  result: VaultSearchResult,
  dirtyBuffers: readonly DirtyBufferEntry[],
  options: VaultSearchOptions = {},
): VaultSearchResult {
  const query = result.query.trim();
  if (!query || result.invalidRegex || dirtyBuffers.length === 0) {
    return result;
  }

  const normalizedDirty: DirtyBufferEntry[] = [];
  const dirtyPathSet = new Set<string>();
  for (const buf of dirtyBuffers) {
    const cleanPath = normalizePosixPath(buf.path);
    if (!cleanPath || isBlockedClientPath(cleanPath)) continue;
    dirtyPathSet.add(cleanPath);
    normalizedDirty.push({ path: cleanPath, content: buf.content });
  }
  if (normalizedDirty.length === 0) return result;

  const caseSensitive = Boolean(options.caseSensitive);
  const wholeWord = Boolean(options.wholeWord);
  const regex = Boolean(options.regex);
  const includeHidden = Boolean(options.includeHidden);
  const scope = normalizePosixPath(options.scope ?? "");
  const maxResults = Math.max(1, options.maxResults ?? 200);
  const maxMatchesPerFile = Math.max(1, options.maxMatchesPerFile ?? 20);
  const includeMatchers = (options.includeGlobs ?? [])
    .map((g) => g.trim())
    .filter(Boolean)
    .map(compileClientGlob);
  const excludeMatchers = (options.excludeGlobs ?? [])
    .map((g) => g.trim())
    .filter(Boolean)
    .map(compileClientGlob);

  let compiledRegex: RegExp | null = null;
  if (regex) {
    try {
      compiledRegex = new RegExp(query, caseSensitive ? "g" : "gi");
    } catch {
      return result;
    }
  }

  // Drop stale disk matches for all dirty paths
  const merged = result.matches.filter((m) => !dirtyPathSet.has(m.path));

  for (const buf of normalizedDirty) {
    if (scope && buf.path !== scope && !buf.path.startsWith(`${scope}/`)) {
      continue;
    }
    if (
      !includeHidden &&
      buf.path.split("/").some((seg) => seg.startsWith("."))
    ) {
      continue;
    }
    if (
      includeMatchers.length > 0 &&
      !includeMatchers.some((fn) => fn(buf.path))
    ) {
      continue;
    }
    if (excludeMatchers.some((fn) => fn(buf.path))) {
      continue;
    }
    const fresh = searchBufferContent(buf.path, buf.content, query, {
      caseSensitive,
      wholeWord,
      regex,
      compiledRegex,
      maxMatchesPerFile,
    });
    merged.push(...fresh);
  }

  merged.sort((a, b) => {
    if (a.path !== b.path) return a.path.localeCompare(b.path);
    if (a.line !== b.line) return a.line - b.line;
    return a.column - b.column;
  });

  const exceeded = merged.length > maxResults;
  const finalMatches = exceeded ? merged.slice(0, maxResults) : merged;
  const uniqueFiles = new Set(finalMatches.map((m) => m.path));

  return {
    ...result,
    matches: finalMatches,
    fileCount: uniqueFiles.size,
    truncated: result.truncated || exceeded,
  };
}

export interface QuickOpenCandidate {
  path: string;
  name: string;
  dir: string;
  badge?: "open" | "recent";
}

/**
 * Computes ranked Quick Open file candidates:
 * - On empty query, prioritizes currently open tabs, then recently visited files,
 *   then remaining scoped vault files.
 * - On non-empty query, fuzzy-ranks all scoped files while preserving open/recent badges.
 */
export function buildQuickOpenCandidates(options: {
  files: readonly string[];
  openTabPaths: readonly string[];
  recentPaths: readonly string[];
  fileQuery: string;
  scope: string;
  limit?: number;
}): QuickOpenCandidate[] {
  const limit = options.limit ?? 60;
  const scopePrefix = options.scope ? `${options.scope}/` : "";
  const inScope = (p: string) =>
    !options.scope || p === options.scope || p.startsWith(scopePrefix);

  const openSet = new Set(options.openTabPaths.filter(inScope));
  const recentSet = new Set(options.recentPaths.filter(inScope));
  const scopedFiles = options.files.filter(inScope);
  const query = options.fileQuery.trim();

  if (!query) {
    const out: QuickOpenCandidate[] = [];
    const seen = new Set<string>();
    const push = (path: string, badge?: "open" | "recent") => {
      if (!path || seen.has(path) || out.length >= limit) return;
      seen.add(path);
      const { fileName, dir } = splitSearchRelPath(path);
      out.push({ path, name: fileName, dir, ...(badge ? { badge } : {}) });
    };

    for (const p of options.openTabPaths) {
      if (inScope(p)) push(p, "open");
    }
    for (const p of options.recentPaths) {
      if (inScope(p)) push(p, "recent");
    }
    for (const p of scopedFiles) {
      push(p);
    }
    return out;
  }

  const allPool = Array.from(
    new Set([...scopedFiles, ...openSet, ...recentSet]),
  );
  return fuzzyFilterFilePaths(allPool, query, limit).map((item) => ({
    path: item.path,
    name: item.name,
    dir: item.dir,
    ...(openSet.has(item.path)
      ? { badge: "open" as const }
      : recentSet.has(item.path)
        ? { badge: "recent" as const }
        : {}),
  }));
}

export interface MobileRecentFileRef {
  path: string;
}

export interface MobileFileListSections {
  recent: FuzzyFileMatch[];
  files: FuzzyFileMatch[];
  flat: FuzzyFileMatch[];
}

/**
 * Computes mobile file-jumper sections: pins recent reads when query is empty
 * and deduplicates against the full vault file index.
 */
export function buildMobileFileJumpSections(options: {
  files: readonly string[];
  recentReads: readonly MobileRecentFileRef[];
  query: string;
  scope: string;
  limit?: number;
}): MobileFileListSections {
  const limit = options.limit ?? 60;
  const scopePrefix = options.scope ? `${options.scope}/` : "";
  const inScope = (p: string) =>
    !options.scope || p === options.scope || p.startsWith(scopePrefix);

  const scopedFiles = options.files.filter(inScope);
  const q = options.query.trim();

  if (q) {
    const matched = fuzzyFilterFilePaths(scopedFiles, q, limit);
    return { recent: [], files: matched, flat: matched };
  }

  const scopedFileSet = new Set(scopedFiles);
  const recent: FuzzyFileMatch[] = [];
  const seen = new Set<string>();
  for (const entry of options.recentReads) {
    if (!inScope(entry.path) || seen.has(entry.path)) continue;
    if (scopedFileSet.size > 0 && !scopedFileSet.has(entry.path)) continue;
    seen.add(entry.path);
    const { fileName, dir } = splitSearchRelPath(entry.path);
    recent.push({ path: entry.path, name: fileName, dir, score: 0 });
    if (recent.length >= Math.min(12, limit)) break;
  }

  const remainingBudget = Math.max(0, limit - recent.length);
  const files: FuzzyFileMatch[] = [];
  for (const path of scopedFiles) {
    if (files.length >= remainingBudget) break;
    if (seen.has(path)) continue;
    const { fileName, dir } = splitSearchRelPath(path);
    files.push({ path, name: fileName, dir, score: 0 });
  }

  return {
    recent,
    files,
    flat: [...recent, ...files],
  };
}

function parseLineAttr(raw: string | null): number | null {
  if (raw === null || raw.trim() === "") return null;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function computeDomDepth(el: Element, stopAt: ParentNode): number {
  let depth = 0;
  let cur: Node | null = el;
  while (cur && cur !== stopAt) {
    depth += 1;
    cur = cur.parentNode;
  }
  return depth;
}

/**
 * Finds the innermost `[data-notist-line]` element containing or closest to
 * the requested 1-based source line number.
 */
export function findNotistElementForLine(
  root: ParentNode,
  targetLine1Based: number,
): HTMLElement | null {
  if (!Number.isFinite(targetLine1Based) || targetLine1Based < 1) return null;
  const targetZero = Math.floor(targetLine1Based) - 1;
  const candidates = root.querySelectorAll<HTMLElement>("[data-notist-line]");
  if (candidates.length === 0) return null;

  let bestContaining: {
    el: HTMLElement;
    span: number;
    depth: number;
  } | null = null;
  let bestNearest: {
    el: HTMLElement;
    distance: number;
    span: number;
    depth: number;
  } | null = null;

  for (const el of candidates) {
    const start = parseLineAttr(el.getAttribute("data-notist-line"));
    if (start === null) continue;
    const rawEnd = parseLineAttr(el.getAttribute("data-notist-line-end"));
    const end = rawEnd !== null && rawEnd >= start ? rawEnd : start;
    const span = end - start;
    const depth = computeDomDepth(el, root);

    if (targetZero >= start && targetZero <= end) {
      if (
        !bestContaining ||
        span < bestContaining.span ||
        (span === bestContaining.span && depth > bestContaining.depth)
      ) {
        bestContaining = { el, span, depth };
      }
      continue;
    }

    const distance = targetZero < start ? start - targetZero : targetZero - end;
    if (
      !bestNearest ||
      distance < bestNearest.distance ||
      (distance === bestNearest.distance &&
        (span < bestNearest.span ||
          (span === bestNearest.span && depth > bestNearest.depth)))
    ) {
      bestNearest = { el, distance, span, depth };
    }
  }

  return bestContaining?.el ?? bestNearest?.el ?? null;
}

export type SearchResultViewMode = "list" | "tree";

export interface SearchResultTreeFolderNode {
  kind: "folder";
  /** Stable collapse key (`folder:<path>`) */
  key: string;
  /** Full vault-relative POSIX folder path */
  path: string;
  /** Compacted relative folder segment label (e.g. `scopes/default/projects`) */
  name: string;
  /** Total match count in this folder subtree */
  matchCount: number;
  /** Total matched file count in this folder subtree */
  fileCount: number;
  children: SearchResultTreeNode[];
}

export interface SearchResultTreeFileNode {
  kind: "file";
  /** Stable collapse key (`file:<path>`) */
  key: string;
  /** Full vault-relative POSIX file path */
  path: string;
  /** Basename of the file */
  name: string;
  group: SearchFileGroup;
}

export type SearchResultTreeNode =
  SearchResultTreeFolderNode | SearchResultTreeFileNode;

interface RawSearchFolder {
  name: string;
  path: string;
  folders: Map<string, RawSearchFolder>;
  files: SearchFileGroup[];
}

function buildCompactFolderNode(
  raw: RawSearchFolder,
): SearchResultTreeFolderNode {
  let cur = raw;
  let label = raw.name;

  // VS Code-style Compact Folders: collapse single-child directory chains
  // that contain no direct files (e.g. `a` -> `b` -> `c` becomes `a/b/c`).
  while (cur.files.length === 0 && cur.folders.size === 1) {
    const onlyChild = cur.folders.values().next().value!;
    label = `${label}/${onlyChild.name}`;
    cur = onlyChild;
  }

  const childFolders = Array.from(cur.folders.values())
    .sort((a, b) => a.name.localeCompare(b.name))
    .map(buildCompactFolderNode);

  const childFiles: SearchResultTreeFileNode[] = [...cur.files]
    .sort((a, b) => a.fileName.localeCompare(b.fileName))
    .map((group) => ({
      kind: "file",
      key: `file:${group.path}`,
      path: group.path,
      name: group.fileName,
      group,
    }));

  const children: SearchResultTreeNode[] = [...childFolders, ...childFiles];

  let matchCount = 0;
  let fileCount = 0;
  for (const folder of childFolders) {
    matchCount += folder.matchCount;
    fileCount += folder.fileCount;
  }
  for (const file of childFiles) {
    matchCount += file.group.matches.length;
    fileCount += 1;
  }

  return {
    kind: "folder",
    key: `folder:${cur.path}`,
    path: cur.path,
    name: label,
    matchCount,
    fileCount,
    children,
  };
}

/**
 * Builds a directory tree from file-grouped search results with VS Code-style
 * Compact Folders (single-child directory chains without direct files merge
 * into one `a/b/c` folder node). Root-level files stay at the top level.
 */
export function buildSearchResultTree(
  groups: readonly SearchFileGroup[],
): SearchResultTreeNode[] {
  if (groups.length === 0) return [];

  const root: RawSearchFolder = {
    name: "",
    path: "",
    folders: new Map(),
    files: [],
  };

  for (const group of groups) {
    if (!group.dir) {
      root.files.push(group);
      continue;
    }
    const segments = group.dir.split("/").filter(Boolean);
    let cur = root;
    let curPath = "";
    for (const seg of segments) {
      curPath = curPath ? `${curPath}/${seg}` : seg;
      let next = cur.folders.get(seg);
      if (!next) {
        next = {
          name: seg,
          path: curPath,
          folders: new Map(),
          files: [],
        };
        cur.folders.set(seg, next);
      }
      cur = next;
    }
    cur.files.push(group);
  }

  const topFolders = Array.from(root.folders.values())
    .sort((a, b) => a.name.localeCompare(b.name))
    .map(buildCompactFolderNode);

  const topFiles: SearchResultTreeFileNode[] = [...root.files]
    .sort((a, b) => a.fileName.localeCompare(b.fileName))
    .map((group) => ({
      kind: "file",
      key: `file:${group.path}`,
      path: group.path,
      name: group.fileName,
      group,
    }));

  return [...topFolders, ...topFiles];
}

/**
 * Collects all collapsible folder & file keys from a search result tree
 * (used by Collapse All / Expand All controls).
 */
export function collectSearchTreeCollapsibleKeys(
  nodes: readonly SearchResultTreeNode[],
): string[] {
  const keys: string[] = [];
  const visit = (list: readonly SearchResultTreeNode[]) => {
    for (const node of list) {
      keys.push(node.key);
      if (node.kind === "folder") {
        visit(node.children);
      }
    }
  };
  visit(nodes);
  return keys;
}

/**
 * Flattens currently visible (uncollapsed) search matches in rendered tree order
 * (used for keyboard navigation in tree mode).
 */
export function collectVisibleTreeMatches(
  nodes: readonly SearchResultTreeNode[],
  collapsed: Readonly<Record<string, boolean>>,
): VaultSearchMatch[] {
  const out: VaultSearchMatch[] = [];
  const visit = (list: readonly SearchResultTreeNode[]) => {
    for (const node of list) {
      if (collapsed[node.key]) continue;
      if (node.kind === "folder") {
        visit(node.children);
      } else {
        for (const m of node.group.matches) {
          out.push(m);
        }
      }
    }
  };
  visit(nodes);
  return out;
}

export function readSearchViewMode(storageKey: string): SearchResultViewMode {
  if (typeof localStorage === "undefined") return "list";
  try {
    const raw = localStorage.getItem(storageKey);
    return raw === "tree" ? "tree" : "list";
  } catch {
    return "list";
  }
}

export function writeSearchViewMode(
  storageKey: string,
  mode: SearchResultViewMode,
): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(storageKey, mode);
  } catch {
    // Ignore storage quota errors
  }
}
