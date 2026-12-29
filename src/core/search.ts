import { spawn } from "node:child_process";
import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { extname, join, relative, resolve, sep } from "node:path";
import type {
  ListAllFilesOptions as SharedListAllFilesOptions,
  VaultSearchMatch,
  VaultSearchOptions,
  VaultSearchResult,
} from "../shared/ipc";
import { TEMP_PREFIX } from "./fileWatch";
import {
  ForbiddenPathError,
  isBlockedSensitivePath,
  isIgnoredIndexSegment,
} from "./pathSecurity";

const DEFAULT_MAX_RESULTS = 200;
const MAX_ALLOWED_RESULTS = 2000;
const DEFAULT_MAX_MATCHES_PER_FILE = 20;
const MAX_ALLOWED_MATCHES_PER_FILE = 200;
const MAX_FILE_SIZE_BYTES = 2 * 1024 * 1024;
const MAX_INDEX_FILES = 50_000;
const MAX_SNIPPET_CHARS = 240;
const DEFAULT_SEARCH_TIMEOUT_MS = 10_000;

const BINARY_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".ico",
  ".avif",
  ".bmp",
  ".tiff",
  ".tif",
  ".pdf",
  ".docx",
  ".pptx",
  ".xlsx",
  ".doc",
  ".ppt",
  ".xls",
  ".mp4",
  ".m4v",
  ".mov",
  ".mkv",
  ".webm",
  ".ogv",
  ".mp3",
  ".wav",
  ".flac",
  ".ogg",
  ".oga",
  ".opus",
  ".m4a",
  ".aac",
  ".weba",
  ".zip",
  ".tar",
  ".gz",
  ".bz2",
  ".xz",
  ".7z",
  ".rar",
  ".wasm",
  ".ttf",
  ".otf",
  ".woff",
  ".woff2",
  ".eot",
  ".exe",
  ".dll",
  ".so",
  ".dylib",
  ".o",
  ".a",
  ".pyc",
  ".class",
  ".jar",
  ".sqlite",
  ".db",
]);

const BASE_RG_EXCLUDE_GLOBS = [
  "!.git/**",
  "!node_modules/**",
  "!.direnv/**",
  "!.cache/**",
  "!target/**",
  "!dist/**",
  "!out/**",
  "!.venv/**",
  "!__pycache__/**",
  "!.env",
  "!.env.*",
  "!**/.env",
  "!**/.env.*",
  `!${TEMP_PREFIX}*`,
  `!**/${TEMP_PREFIX}*`,
];

const UNICODE_WORD_CHAR_RE = /[\p{L}\p{N}_]/u;

export interface InternalSearchOptions extends VaultSearchOptions {
  /** Force pure-Node fallback instead of spawning ripgrep (primarily for tests) */
  forceNodeFallback?: boolean;
  /** Override ripgrep binary name/path (primarily for tests) */
  rgBin?: string;
  /** Abort signal to terminate an in-flight search */
  signal?: AbortSignal;
  /** Hard execution timeout in ms (defaults to 10_000) */
  timeoutMs?: number;
}

export interface ListAllFilesOptions extends SharedListAllFilesOptions {
  maxFiles?: number;
  /** Force pure-Node fallback instead of spawning `rg --files` */
  forceNodeFallback?: boolean;
  /** Override ripgrep binary name/path */
  rgBin?: string;
  /** Abort signal to cancel an in-flight file scan */
  signal?: AbortSignal;
  /** Hard execution timeout in ms (defaults to 10_000) */
  timeoutMs?: number;
}

export function createAbortError(message = "Search aborted"): Error {
  const err = new Error(message);
  err.name = "AbortError";
  return err;
}

export function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === "AbortError";
}

function resolveRgBin(override?: string): string {
  const trimmed = override?.trim();
  if (trimmed) return trimmed;
  const fromEnv = process.env.CELESTITE_RG_BIN?.trim();
  if (fromEnv) return fromEnv;
  return "rg";
}

function normalizeGlobList(globs?: readonly string[]): string[] {
  if (!globs || globs.length === 0) return [];
  const result: string[] = [];
  for (const raw of globs) {
    if (typeof raw !== "string") continue;
    for (const part of raw.split(",")) {
      const clean = part.trim().replace(/\\/g, "/");
      if (clean && !clean.includes("\0")) {
        result.push(clean);
      }
    }
  }
  return result;
}

function escapeRegexChar(ch: string): string {
  return ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Compiles a gitignore / ripgrep style glob pattern into a RegExp matching
 * POSIX vault-relative paths (or basenames when the pattern has no `/`).
 */
export function compileGlobMatcher(rawPattern: string): {
  match: (relPath: string, isDir?: boolean) => boolean;
  dirOnly: boolean;
} {
  let pattern = rawPattern.trim().replace(/\\/g, "/");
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

  let re: RegExp;
  let reDirPrefix: RegExp;
  try {
    if (anchored || hasSlash) {
      re = new RegExp(`^${regexStr}(?:/.*)?$`);
      reDirPrefix = new RegExp(`^${regexStr}/`);
    } else {
      re = new RegExp(`(?:^|/)${regexStr}(?:/.*)?$`);
      reDirPrefix = new RegExp(`(?:^|/)${regexStr}/`);
    }
  } catch {
    re = /^$/;
    reDirPrefix = /^$/;
  }

  return {
    dirOnly,
    match: (relPath: string, isDir = false) => {
      if (dirOnly && !isDir) {
        return reDirPrefix.test(relPath);
      }
      return re.test(relPath);
    },
  };
}

interface GitignoreRule {
  negated: boolean;
  dirOnly: boolean;
  match: (relPath: string, isDir: boolean) => boolean;
}

async function loadRootGitignoreRules(
  rootRealPath: string,
): Promise<GitignoreRule[]> {
  let raw: string;
  try {
    raw = await readFile(join(rootRealPath, ".gitignore"), "utf8");
  } catch {
    return [];
  }
  const rules: GitignoreRule[] = [];
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    let negated = false;
    let pattern = line;
    if (pattern.startsWith("!")) {
      negated = true;
      pattern = pattern.slice(1);
    }
    if (!pattern) continue;
    const compiled = compileGlobMatcher(pattern);
    rules.push({
      negated,
      dirOnly: compiled.dirOnly,
      match: compiled.match,
    });
  }
  return rules;
}

function isIgnoredByGitignore(
  relPath: string,
  isDir: boolean,
  rules: readonly GitignoreRule[],
): boolean {
  if (rules.length === 0) return false;
  let ignored = false;
  for (const rule of rules) {
    if (rule.match(relPath, isDir)) {
      ignored = !rule.negated;
    }
  }
  return ignored;
}

function matchesIncludeExcludeGlobs(
  relPath: string,
  includeMatchers: ReadonlyArray<{ match: (p: string) => boolean }>,
  excludeMatchers: ReadonlyArray<{ match: (p: string) => boolean }>,
): boolean {
  if (
    includeMatchers.length > 0 &&
    !includeMatchers.some((m) => m.match(relPath))
  ) {
    return false;
  }
  if (excludeMatchers.some((m) => m.match(relPath))) {
    return false;
  }
  return true;
}

function toPosixRelative(
  rootRealPath: string,
  targetPath: string,
): string | null {
  const rel = relative(rootRealPath, targetPath);
  if (!rel || rel === "." || rel.startsWith("..") || rel.includes("\0")) {
    return null;
  }
  return rel.split(sep).join("/");
}

async function resolveScopeRoot(
  rootRealPath: string,
  scope?: string,
): Promise<string> {
  const trimmed = (scope ?? "")
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\/+|\/+$/g, "");
  if (!trimmed) return rootRealPath;

  const segments = trimmed.split("/");
  if (segments.some((s) => !s || s === "." || s === ".." || s.includes("\0"))) {
    throw new Error(`Invalid search scope: ${scope}`);
  }
  if (isBlockedSensitivePath(trimmed)) {
    throw new ForbiddenPathError(`Forbidden scope: ${trimmed}`);
  }

  const candidate = resolve(rootRealPath, ...segments);
  if (candidate !== rootRealPath && !candidate.startsWith(rootRealPath + sep)) {
    throw new Error("Scope escapes workspace root");
  }
  const real = await realpath(candidate);
  if (real !== rootRealPath && !real.startsWith(rootRealPath + sep)) {
    throw new Error("Scope symlink escapes workspace root");
  }
  const info = await stat(real);
  if (!info.isDirectory()) {
    throw new Error(`Scope is not a directory: ${trimmed}`);
  }
  return real;
}

function buildSnippet(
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

function byteOffsetToCharIndex(line: string, byteOffset: number): number {
  if (byteOffset <= 0) return 0;
  const buf = Buffer.from(line, "utf8");
  const clamped = Math.min(byteOffset, buf.length);
  return buf.subarray(0, clamped).toString("utf8").length;
}

function isProbablyBinaryBuffer(buf: Buffer): boolean {
  const sampleLen = Math.min(buf.length, 8192);
  for (let i = 0; i < sampleLen; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

function isWordBoundaryMatch(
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

function validateRegexQuery(
  query: string,
  caseSensitive: boolean,
): { regex: RegExp | null; error?: string } {
  try {
    const flags = caseSensitive ? "g" : "gi";
    return { regex: new RegExp(query, flags) };
  } catch (err) {
    const msg =
      err instanceof Error ? err.message : "Invalid regular expression";
    return { regex: null, error: msg };
  }
}

async function runRipgrepSearch(
  rootRealPath: string,
  searchRoot: string,
  query: string,
  options: {
    caseSensitive: boolean;
    wholeWord: boolean;
    regex: boolean;
    includeGlobs: string[];
    excludeGlobs: string[];
    maxResults: number;
    maxMatchesPerFile: number;
    includeHidden: boolean;
    respectGitignore: boolean;
    rgBin: string;
    signal?: AbortSignal;
    timeoutMs: number;
    startTime: number;
  },
): Promise<VaultSearchResult | null> {
  if (options.signal?.aborted) {
    throw createAbortError();
  }

  const args = [
    "--json",
    "--no-heading",
    "--color",
    "never",
    "--line-number",
    "--column",
    "--max-filesize",
    "2M",
    "--max-count",
    String(options.maxMatchesPerFile),
  ];

  if (!options.regex) {
    args.push("--fixed-strings");
  }
  if (!options.caseSensitive) {
    args.push("-i");
  }
  if (options.wholeWord) {
    args.push("-w");
  }
  if (options.includeHidden) {
    args.push("--hidden");
  }
  if (!options.respectGitignore) {
    args.push("--no-ignore");
  }

  for (const glob of BASE_RG_EXCLUDE_GLOBS) {
    args.push("--glob", glob);
  }
  for (const inc of options.includeGlobs) {
    args.push("--glob", inc.startsWith("!") ? inc.slice(1) : inc);
  }
  for (const exc of options.excludeGlobs) {
    const clean = exc.startsWith("!") ? exc.slice(1) : exc;
    if (clean) {
      args.push("--glob", `!${clean}`);
    }
  }

  args.push("--", query, searchRoot);

  return new Promise<VaultSearchResult | null>(
    (resolvePromise, rejectPromise) => {
      let child: ReturnType<typeof spawn>;
      try {
        child = spawn(options.rgBin, args, {
          cwd: rootRealPath,
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
        });
      } catch {
        resolvePromise(null);
        return;
      }

      const matches: VaultSearchMatch[] = [];
      const perFileCount = new Map<string, number>();
      let truncated = false;
      let timedOut = false;
      let aborted = false;
      let settled = false;
      let stdoutBuf = "";
      let stderrBuf = "";
      let spawnFailed = false;

      const killChild = () => {
        try {
          child.kill("SIGTERM");
        } catch {
          // ignore
        }
      };

      const cleanup = () => {
        if (timeoutTimer !== null) {
          clearTimeout(timeoutTimer);
          timeoutTimer = null;
        }
        if (options.signal && onAbort) {
          options.signal.removeEventListener("abort", onAbort);
        }
      };

      const finish = (result: VaultSearchResult | null) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolvePromise(result);
      };

      const finishAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        rejectPromise(createAbortError());
      };

      const onAbort = () => {
        aborted = true;
        killChild();
        finishAbort();
      };
      if (options.signal) {
        options.signal.addEventListener("abort", onAbort, { once: true });
      }

      let timeoutTimer: ReturnType<typeof setTimeout> | null = setTimeout(
        () => {
          timeoutTimer = null;
          timedOut = true;
          truncated = true;
          killChild();
        },
        options.timeoutMs,
      );

      const processLine = (line: string) => {
        if (!line || truncated || aborted) return;
        let parsed: {
          type?: string;
          data?: {
            path?: { text?: string };
            lines?: { text?: string };
            line_number?: number;
            submatches?: Array<{ start?: number; end?: number }>;
          };
        };
        try {
          parsed = JSON.parse(line);
        } catch {
          return;
        }
        if (parsed.type !== "match" || !parsed.data) return;
        const rawFilePath = parsed.data.path?.text;
        const rawLineText = parsed.data.lines?.text;
        const lineNumber = parsed.data.line_number;
        if (
          typeof rawFilePath !== "string" ||
          typeof rawLineText !== "string" ||
          typeof lineNumber !== "number"
        ) {
          return;
        }

        const absFilePath = resolve(rootRealPath, rawFilePath);
        const relPath = toPosixRelative(rootRealPath, absFilePath);
        if (!relPath || isBlockedSensitivePath(relPath)) return;

        const submatches = Array.isArray(parsed.data.submatches)
          ? parsed.data.submatches
          : [];
        const lineNoNewline = rawLineText.replace(/\r?\n$/, "");

        for (const sub of submatches) {
          if (matches.length >= options.maxResults) {
            truncated = true;
            killChild();
            return;
          }
          const fileCount = perFileCount.get(relPath) ?? 0;
          if (fileCount >= options.maxMatchesPerFile) break;

          const charStart = byteOffsetToCharIndex(
            lineNoNewline,
            sub.start ?? 0,
          );
          const charEnd = byteOffsetToCharIndex(
            lineNoNewline,
            sub.end ?? (sub.start ?? 0) + query.length,
          );
          const snippet = buildSnippet(lineNoNewline, charStart, charEnd);
          matches.push({
            path: relPath,
            line: lineNumber,
            column: charStart + 1,
            lineText: snippet.lineText,
            matchStart: snippet.matchStart,
            matchEnd: snippet.matchEnd,
          });
          perFileCount.set(relPath, fileCount + 1);
        }
      };

      child.stdout?.on("data", (chunk: Buffer) => {
        if (truncated || aborted) return;
        stdoutBuf += chunk.toString("utf8");
        const lines = stdoutBuf.split("\n");
        stdoutBuf = lines.pop() ?? "";
        for (const l of lines) {
          processLine(l);
          if (truncated || aborted) break;
        }
      });

      child.stderr?.on("data", (chunk: Buffer) => {
        if (stderrBuf.length < 4096) {
          stderrBuf += chunk.toString("utf8");
        }
      });

      child.on("error", () => {
        spawnFailed = true;
        finish(null);
      });

      child.on("close", (code) => {
        if (aborted) {
          finishAbort();
          return;
        }
        if (spawnFailed) return;
        if (stdoutBuf && !truncated) {
          processLine(stdoutBuf);
        }
        const elapsedMs = Math.max(
          0,
          Math.round(performance.now() - options.startTime),
        );

        // Detect ripgrep regex parse errors and return structured invalidRegex
        if (
          options.regex &&
          code === 2 &&
          matches.length === 0 &&
          /regex parse error|error parsing regex/i.test(stderrBuf)
        ) {
          const firstReason =
            stderrBuf
              .split(/\r?\n/)
              .map((l) => l.trim())
              .filter(Boolean)
              .slice(-1)[0] || "Invalid regular expression";
          finish({
            query,
            matches: [],
            fileCount: 0,
            truncated: false,
            engine: "rg",
            elapsedMs,
            invalidRegex: firstReason,
          });
          return;
        }

        // rg returns 0 (matches), 1 (no matches), 2 (partial/errors), or null if killed on truncation/timeout
        if (
          truncated ||
          timedOut ||
          code === 0 ||
          code === 1 ||
          (code === 2 && matches.length > 0)
        ) {
          finish({
            query,
            matches,
            fileCount: perFileCount.size,
            truncated,
            engine: "rg",
            elapsedMs,
          });
        } else {
          finish(null);
        }
      });
    },
  );
}

async function searchVaultNode(
  rootRealPath: string,
  searchRoot: string,
  query: string,
  options: {
    caseSensitive: boolean;
    wholeWord: boolean;
    regex: boolean;
    compiledRegex: RegExp | null;
    includeGlobs: string[];
    excludeGlobs: string[];
    maxResults: number;
    maxMatchesPerFile: number;
    includeHidden: boolean;
    respectGitignore: boolean;
    signal?: AbortSignal;
    timeoutMs: number;
    startTime: number;
  },
): Promise<VaultSearchResult> {
  if (options.signal?.aborted) {
    throw createAbortError();
  }

  const matches: VaultSearchMatch[] = [];
  const matchedFiles = new Set<string>();
  let truncated = false;
  const visitedDirs = new Set<string>();
  const needle = options.caseSensitive ? query : query.toLowerCase();
  const includeMatchers = options.includeGlobs.map((g) =>
    compileGlobMatcher(g.startsWith("!") ? g.slice(1) : g),
  );
  const excludeMatchers = options.excludeGlobs.map((g) =>
    compileGlobMatcher(g.startsWith("!") ? g.slice(1) : g),
  );
  const gitignoreRules = options.respectGitignore
    ? await loadRootGitignoreRules(rootRealPath)
    : [];
  const deadline = options.startTime + options.timeoutMs;

  const walk = async (absDir: string): Promise<void> => {
    if (options.signal?.aborted) {
      throw createAbortError();
    }
    if (truncated) return;
    if (performance.now() > deadline) {
      truncated = true;
      return;
    }

    let realDir: string;
    try {
      realDir = await realpath(absDir);
    } catch {
      return;
    }
    if (realDir !== rootRealPath && !realDir.startsWith(rootRealPath + sep)) {
      return;
    }
    if (visitedDirs.has(realDir)) return;
    visitedDirs.add(realDir);

    let dirents;
    try {
      dirents = await readdir(absDir, { withFileTypes: true });
    } catch {
      return;
    }

    dirents.sort((a, b) => a.name.localeCompare(b.name));

    for (const dirent of dirents) {
      if (options.signal?.aborted) {
        throw createAbortError();
      }
      if (truncated) return;
      if (performance.now() > deadline) {
        truncated = true;
        return;
      }

      const name = dirent.name;
      if (isIgnoredIndexSegment(name, options.includeHidden)) continue;

      const absChild = join(absDir, name);
      const relPath = toPosixRelative(rootRealPath, absChild);
      if (!relPath || isBlockedSensitivePath(relPath)) continue;

      let isDir = dirent.isDirectory();
      let isFile = dirent.isFile();
      if (dirent.isSymbolicLink()) {
        try {
          const targetReal = await realpath(absChild);
          if (
            targetReal !== rootRealPath &&
            !targetReal.startsWith(rootRealPath + sep)
          ) {
            continue;
          }
          const st = await stat(targetReal);
          isDir = st.isDirectory();
          isFile = st.isFile();
        } catch {
          continue;
        }
      }

      if (
        options.respectGitignore &&
        isIgnoredByGitignore(relPath, isDir, gitignoreRules)
      ) {
        continue;
      }

      if (isDir) {
        await walk(absChild);
        continue;
      }
      if (!isFile) continue;

      if (
        !matchesIncludeExcludeGlobs(relPath, includeMatchers, excludeMatchers)
      ) {
        continue;
      }

      if (BINARY_EXTENSIONS.has(extname(name).toLowerCase())) continue;

      let fileStat;
      try {
        fileStat = await stat(absChild);
      } catch {
        continue;
      }
      if (fileStat.size === 0 || fileStat.size > MAX_FILE_SIZE_BYTES) continue;

      let buf: Buffer;
      try {
        buf = await readFile(absChild);
      } catch {
        continue;
      }
      if (isProbablyBinaryBuffer(buf)) continue;

      const content = buf.toString("utf8");
      const lines = content.split(/\r?\n/);
      let fileMatches = 0;

      for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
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
            if (
              options.wholeWord &&
              !isWordBoundaryMatch(lineText, found, end)
            ) {
              continue;
            }
            if (matches.length >= options.maxResults) {
              truncated = true;
              return;
            }
            const snippet = buildSnippet(lineText, found, end);
            matches.push({
              path: relPath,
              line: lineIdx + 1,
              column: found + 1,
              lineText: snippet.lineText,
              matchStart: snippet.matchStart,
              matchEnd: snippet.matchEnd,
            });
            matchedFiles.add(relPath);
            fileMatches += 1;
            if (fileMatches >= options.maxMatchesPerFile) break;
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
            if (
              options.wholeWord &&
              !isWordBoundaryMatch(lineText, found, end)
            ) {
              pos = found + 1;
              continue;
            }
            if (matches.length >= options.maxResults) {
              truncated = true;
              return;
            }
            const snippet = buildSnippet(lineText, found, end);
            matches.push({
              path: relPath,
              line: lineIdx + 1,
              column: found + 1,
              lineText: snippet.lineText,
              matchStart: snippet.matchStart,
              matchEnd: snippet.matchEnd,
            });
            matchedFiles.add(relPath);
            fileMatches += 1;
            if (fileMatches >= options.maxMatchesPerFile) break;
            pos = found + Math.max(1, needle.length);
          }
        }

        if (fileMatches >= options.maxMatchesPerFile) break;
      }
    }
  };

  await walk(searchRoot);
  return {
    query,
    matches,
    fileCount: matchedFiles.size,
    truncated,
    engine: "node",
    elapsedMs: Math.max(0, Math.round(performance.now() - options.startTime)),
  };
}

/**
 * Full-text search across a vault.
 * Prefers `rg --json` when available, gracefully falling back to pure Node
 * traversal when `rg` is unavailable. Always filters out `.git`, `node_modules`,
 * `.env*`, binary files, and symlinks escaping the vault root.
 */
export async function searchVaultInRoot(
  rootRealPath: string,
  rawQuery: string,
  options: InternalSearchOptions = {},
): Promise<VaultSearchResult> {
  const startTime = performance.now();
  const query = rawQuery.trim();
  if (!query) {
    return {
      query: "",
      matches: [],
      fileCount: 0,
      truncated: false,
      engine: "node",
      elapsedMs: 0,
    };
  }

  if (options.signal?.aborted) {
    throw createAbortError();
  }

  const searchRoot = await resolveScopeRoot(rootRealPath, options.scope);
  const caseSensitive = Boolean(options.caseSensitive);
  const wholeWord = Boolean(options.wholeWord);
  const regex = Boolean(options.regex);
  const includeGlobs = normalizeGlobList(options.includeGlobs);
  const excludeGlobs = normalizeGlobList(options.excludeGlobs);
  const maxResults = Math.max(
    1,
    Math.min(
      MAX_ALLOWED_RESULTS,
      Math.floor(options.maxResults ?? DEFAULT_MAX_RESULTS),
    ),
  );
  const maxMatchesPerFile = Math.max(
    1,
    Math.min(
      MAX_ALLOWED_MATCHES_PER_FILE,
      Math.floor(options.maxMatchesPerFile ?? DEFAULT_MAX_MATCHES_PER_FILE),
    ),
  );
  const includeHidden = Boolean(options.includeHidden);
  const respectGitignore = options.respectGitignore !== false;
  const timeoutMs = Math.max(
    500,
    Math.floor(options.timeoutMs ?? DEFAULT_SEARCH_TIMEOUT_MS),
  );

  let compiledRegex: RegExp | null = null;
  if (regex) {
    const validated = validateRegexQuery(query, caseSensitive);
    if (!validated.regex) {
      return {
        query,
        matches: [],
        fileCount: 0,
        truncated: false,
        engine: options.forceNodeFallback ? "node" : "rg",
        elapsedMs: Math.max(0, Math.round(performance.now() - startTime)),
        invalidRegex: validated.error ?? "Invalid regular expression",
      };
    }
    compiledRegex = validated.regex;
  }

  if (!options.forceNodeFallback) {
    const rgResult = await runRipgrepSearch(rootRealPath, searchRoot, query, {
      caseSensitive,
      wholeWord,
      regex,
      includeGlobs,
      excludeGlobs,
      maxResults,
      maxMatchesPerFile,
      includeHidden,
      respectGitignore,
      rgBin: resolveRgBin(options.rgBin),
      signal: options.signal,
      timeoutMs,
      startTime,
    });
    if (rgResult !== null) {
      return rgResult;
    }
  }

  return searchVaultNode(rootRealPath, searchRoot, query, {
    caseSensitive,
    wholeWord,
    regex,
    compiledRegex,
    includeGlobs,
    excludeGlobs,
    maxResults,
    maxMatchesPerFile,
    includeHidden,
    respectGitignore,
    signal: options.signal,
    timeoutMs,
    startTime,
  });
}

async function runRipgrepListFiles(
  rootRealPath: string,
  searchRoot: string,
  options: {
    includeHidden: boolean;
    respectGitignore: boolean;
    maxFiles: number;
    rgBin: string;
    signal?: AbortSignal;
    timeoutMs: number;
  },
): Promise<string[] | null> {
  if (options.signal?.aborted) {
    throw createAbortError("File listing aborted");
  }

  const args = ["--files", "--color", "never"];
  if (options.includeHidden) {
    args.push("--hidden");
  }
  if (!options.respectGitignore) {
    args.push("--no-ignore");
  }
  for (const glob of BASE_RG_EXCLUDE_GLOBS) {
    args.push("--glob", glob);
  }
  args.push("--glob", "!.DS_Store", "--glob", "!**/.DS_Store");
  args.push(searchRoot);

  return new Promise<string[] | null>((resolvePromise, rejectPromise) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(options.rgBin, args, {
        cwd: rootRealPath,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch {
      resolvePromise(null);
      return;
    }

    const files: string[] = [];
    let truncated = false;
    let aborted = false;
    let settled = false;
    let spawnFailed = false;
    let stdoutBuf = "";

    const killChild = () => {
      try {
        child.kill("SIGTERM");
      } catch {
        // ignore
      }
    };

    const cleanup = () => {
      if (timeoutTimer !== null) {
        clearTimeout(timeoutTimer);
        timeoutTimer = null;
      }
      if (options.signal && onAbort) {
        options.signal.removeEventListener("abort", onAbort);
      }
    };

    const finish = (result: string[] | null) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolvePromise(result);
    };

    const finishAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      rejectPromise(createAbortError("File listing aborted"));
    };

    const onAbort = () => {
      aborted = true;
      killChild();
      finishAbort();
    };
    if (options.signal) {
      options.signal.addEventListener("abort", onAbort, { once: true });
    }

    let timeoutTimer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
      timeoutTimer = null;
      truncated = true;
      killChild();
    }, options.timeoutMs);

    const pushLine = (rawLine: string) => {
      const trimmed = rawLine.replace(/\r$/, "");
      if (!trimmed || truncated || aborted) return;
      const absFilePath = resolve(rootRealPath, trimmed);
      const relPath = toPosixRelative(rootRealPath, absFilePath);
      if (!relPath || isBlockedSensitivePath(relPath)) return;
      files.push(relPath);
      if (files.length >= options.maxFiles) {
        truncated = true;
        killChild();
      }
    };

    child.stdout?.on("data", (chunk: Buffer) => {
      if (truncated || aborted) return;
      stdoutBuf += chunk.toString("utf8");
      const lines = stdoutBuf.split("\n");
      stdoutBuf = lines.pop() ?? "";
      for (const l of lines) {
        pushLine(l);
        if (truncated || aborted) break;
      }
    });

    child.on("error", () => {
      spawnFailed = true;
      finish(null);
    });

    child.on("close", (code) => {
      if (aborted) {
        finishAbort();
        return;
      }
      if (spawnFailed) return;
      if (stdoutBuf && !truncated) {
        pushLine(stdoutBuf);
      }
      if (
        truncated ||
        code === 0 ||
        code === 1 ||
        (code === 2 && files.length > 0)
      ) {
        files.sort((a, b) => a.localeCompare(b));
        finish(files);
      } else {
        finish(null);
      }
    });
  });
}

/**
 * Returns a sorted list of vault-relative POSIX file paths under `rootRealPath`
 * (or optional `scope` subdirectory), preferring `rg --files` and falling back
 * to pure Node traversal with identical security and `.gitignore` rules.
 */
export async function listAllFilesInRoot(
  rootRealPath: string,
  scopeOrOptions?: string | ListAllFilesOptions,
  extraOptions: ListAllFilesOptions = {},
): Promise<string[]> {
  const mergedOptions: ListAllFilesOptions =
    typeof scopeOrOptions === "string"
      ? { ...extraOptions, scope: scopeOrOptions }
      : { ...(scopeOrOptions ?? {}), ...extraOptions };

  if (mergedOptions.signal?.aborted) {
    throw createAbortError("File listing aborted");
  }

  const searchRoot = await resolveScopeRoot(rootRealPath, mergedOptions.scope);
  const includeHidden = Boolean(mergedOptions.includeHidden);
  const respectGitignore = mergedOptions.respectGitignore !== false;
  const maxFiles = Math.max(
    1,
    Math.min(MAX_INDEX_FILES, mergedOptions.maxFiles ?? MAX_INDEX_FILES),
  );
  const timeoutMs = Math.max(
    500,
    Math.floor(mergedOptions.timeoutMs ?? DEFAULT_SEARCH_TIMEOUT_MS),
  );

  if (!mergedOptions.forceNodeFallback) {
    const rgFiles = await runRipgrepListFiles(rootRealPath, searchRoot, {
      includeHidden,
      respectGitignore,
      maxFiles,
      rgBin: resolveRgBin(mergedOptions.rgBin),
      signal: mergedOptions.signal,
      timeoutMs,
    });
    if (rgFiles !== null) {
      return rgFiles;
    }
  }

  const gitignoreRules = respectGitignore
    ? await loadRootGitignoreRules(rootRealPath)
    : [];
  const files: string[] = [];
  const visitedDirs = new Set<string>();
  const deadline = performance.now() + timeoutMs;

  const walk = async (absDir: string): Promise<void> => {
    if (mergedOptions.signal?.aborted) {
      throw createAbortError("File listing aborted");
    }
    if (files.length >= maxFiles || performance.now() > deadline) return;
    let realDir: string;
    try {
      realDir = await realpath(absDir);
    } catch {
      return;
    }
    if (realDir !== rootRealPath && !realDir.startsWith(rootRealPath + sep)) {
      return;
    }
    if (visitedDirs.has(realDir)) return;
    visitedDirs.add(realDir);

    let dirents;
    try {
      dirents = await readdir(absDir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const dirent of dirents) {
      if (mergedOptions.signal?.aborted) {
        throw createAbortError("File listing aborted");
      }
      if (files.length >= maxFiles || performance.now() > deadline) return;
      const name = dirent.name;
      if (isIgnoredIndexSegment(name, includeHidden)) continue;

      const absChild = join(absDir, name);
      const relPath = toPosixRelative(rootRealPath, absChild);
      if (!relPath || isBlockedSensitivePath(relPath)) continue;

      let isDir = dirent.isDirectory();
      let isFile = dirent.isFile();
      if (dirent.isSymbolicLink()) {
        try {
          const targetReal = await realpath(absChild);
          if (
            targetReal !== rootRealPath &&
            !targetReal.startsWith(rootRealPath + sep)
          ) {
            continue;
          }
          const st = await stat(targetReal);
          isDir = st.isDirectory();
          isFile = st.isFile();
        } catch {
          continue;
        }
      }

      if (
        respectGitignore &&
        isIgnoredByGitignore(relPath, isDir, gitignoreRules)
      ) {
        continue;
      }

      if (isDir) {
        await walk(absChild);
      } else if (isFile) {
        files.push(relPath);
      }
    }
  };

  await walk(searchRoot);
  files.sort((a, b) => a.localeCompare(b));
  return files;
}
