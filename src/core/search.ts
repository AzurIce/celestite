import { spawn } from "node:child_process";
import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { extname, join, relative, resolve, sep } from "node:path";
import type {
  VaultSearchMatch,
  VaultSearchOptions,
  VaultSearchResult,
} from "../shared/ipc";
import {
  ForbiddenPathError,
  isBlockedSensitivePath,
  isIgnoredIndexSegment,
} from "./pathSecurity";
import { TEMP_PREFIX } from "./fileWatch";

const DEFAULT_MAX_RESULTS = 200;
const MAX_ALLOWED_RESULTS = 2000;
const DEFAULT_MAX_MATCHES_PER_FILE = 20;
const MAX_ALLOWED_MATCHES_PER_FILE = 200;
const MAX_FILE_SIZE_BYTES = 2 * 1024 * 1024;
const MAX_INDEX_FILES = 50_000;
const MAX_SNIPPET_CHARS = 240;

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

export interface InternalSearchOptions extends VaultSearchOptions {
  /** Force pure-Node fallback instead of spawning ripgrep (primarily for tests) */
  forceNodeFallback?: boolean;
  /** Override ripgrep binary name/path (primarily for tests) */
  rgBin?: string;
}

export interface ListAllFilesOptions {
  includeHidden?: boolean;
  maxFiles?: number;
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

async function runRipgrepSearch(
  rootRealPath: string,
  searchRoot: string,
  query: string,
  options: {
    caseSensitive: boolean;
    maxResults: number;
    maxMatchesPerFile: number;
    includeHidden: boolean;
    rgBin: string;
  },
): Promise<VaultSearchResult | null> {
  const args = [
    "--json",
    "--no-heading",
    "--color",
    "never",
    "--line-number",
    "--column",
    "--fixed-strings",
    "--max-filesize",
    "2M",
    "--max-count",
    String(options.maxMatchesPerFile),
    "--glob",
    "!.git/**",
    "--glob",
    "!node_modules/**",
    "--glob",
    "!.direnv/**",
    "--glob",
    "!.cache/**",
    "--glob",
    "!target/**",
    "--glob",
    "!dist/**",
    "--glob",
    "!out/**",
    "--glob",
    "!.venv/**",
    "--glob",
    "!__pycache__/**",
    "--glob",
    "!.env",
    "--glob",
    "!.env.*",
    "--glob",
    "!**/.env",
    "--glob",
    "!**/.env.*",
    "--glob",
    `!${TEMP_PREFIX}*`,
    "--glob",
    `!**/${TEMP_PREFIX}*`,
  ];

  if (!options.caseSensitive) {
    args.push("-i");
  }
  if (options.includeHidden) {
    args.push("--hidden");
  }
  args.push("--", query, searchRoot);

  return new Promise<VaultSearchResult | null>((resolvePromise) => {
    let child;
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
    let settled = false;
    let stdoutBuf = "";
    let spawnFailed = false;

    const finish = (result: VaultSearchResult | null) => {
      if (settled) return;
      settled = true;
      resolvePromise(result);
    };

    const processLine = (line: string) => {
      if (!line || truncated) return;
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
          try {
            child.kill("SIGTERM");
          } catch {
            // ignore
          }
          return;
        }
        const fileCount = perFileCount.get(relPath) ?? 0;
        if (fileCount >= options.maxMatchesPerFile) break;

        const charStart = byteOffsetToCharIndex(lineNoNewline, sub.start ?? 0);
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
      if (truncated) return;
      stdoutBuf += chunk.toString("utf8");
      const lines = stdoutBuf.split("\n");
      stdoutBuf = lines.pop() ?? "";
      for (const l of lines) {
        processLine(l);
        if (truncated) break;
      }
    });

    child.on("error", () => {
      spawnFailed = true;
      finish(null);
    });

    child.on("close", (code) => {
      if (spawnFailed) return;
      if (stdoutBuf && !truncated) {
        processLine(stdoutBuf);
      }
      // rg returns 0 (matches), 1 (no matches), 2 (partial/errors), or null if killed on truncation
      if (
        truncated ||
        code === 0 ||
        code === 1 ||
        (code === 2 && matches.length > 0)
      ) {
        finish({
          query,
          matches,
          truncated,
          engine: "rg",
        });
      } else {
        finish(null);
      }
    });
  });
}

async function searchVaultNode(
  rootRealPath: string,
  searchRoot: string,
  query: string,
  options: {
    caseSensitive: boolean;
    maxResults: number;
    maxMatchesPerFile: number;
    includeHidden: boolean;
  },
): Promise<VaultSearchResult> {
  const matches: VaultSearchMatch[] = [];
  let truncated = false;
  const visitedDirs = new Set<string>();
  const needle = options.caseSensitive ? query : query.toLowerCase();

  const walk = async (absDir: string): Promise<void> => {
    if (truncated) return;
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
      if (truncated) return;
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

      if (isDir) {
        await walk(absChild);
        continue;
      }
      if (!isFile) continue;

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
        const haystack = options.caseSensitive
          ? lineText
          : lineText.toLowerCase();
        let pos = 0;
        while (pos <= haystack.length) {
          const found = haystack.indexOf(needle, pos);
          if (found === -1) break;
          if (matches.length >= options.maxResults) {
            truncated = true;
            return;
          }
          const snippet = buildSnippet(lineText, found, found + query.length);
          matches.push({
            path: relPath,
            line: lineIdx + 1,
            column: found + 1,
            lineText: snippet.lineText,
            matchStart: snippet.matchStart,
            matchEnd: snippet.matchEnd,
          });
          fileMatches += 1;
          if (fileMatches >= options.maxMatchesPerFile) break;
          pos = found + Math.max(1, needle.length);
        }
        if (fileMatches >= options.maxMatchesPerFile) break;
      }
    }
  };

  await walk(searchRoot);
  return {
    query,
    matches,
    truncated,
    engine: "node",
  };
}

/**
 * Full-text literal search across a vault.
 * Prefers `rg --json` when available, gracefully falling back to pure Node
 * traversal when `rg` is unavailable. Always filters out `.git`, `node_modules`,
 * `.env*`, binary files, and symlinks escaping the vault root.
 */
export async function searchVaultInRoot(
  rootRealPath: string,
  rawQuery: string,
  options: InternalSearchOptions = {},
): Promise<VaultSearchResult> {
  const query = rawQuery.trim();
  if (!query) {
    return { query: "", matches: [], truncated: false, engine: "node" };
  }

  const searchRoot = await resolveScopeRoot(rootRealPath, options.scope);
  const caseSensitive = Boolean(options.caseSensitive);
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

  if (!options.forceNodeFallback) {
    const rgResult = await runRipgrepSearch(rootRealPath, searchRoot, query, {
      caseSensitive,
      maxResults,
      maxMatchesPerFile,
      includeHidden,
      rgBin: options.rgBin ?? "rg",
    });
    if (rgResult !== null) {
      return rgResult;
    }
  }

  return searchVaultNode(rootRealPath, searchRoot, query, {
    caseSensitive,
    maxResults,
    maxMatchesPerFile,
    includeHidden,
  });
}

/**
 * Returns a sorted list of vault-relative POSIX file paths under `rootRealPath`
 * (or optional `scope` subdirectory), applying the same security and ignore
 * rules as `searchVaultInRoot`.
 */
export async function listAllFilesInRoot(
  rootRealPath: string,
  scope?: string,
  options: ListAllFilesOptions = {},
): Promise<string[]> {
  const searchRoot = await resolveScopeRoot(rootRealPath, scope);
  const includeHidden = Boolean(options.includeHidden);
  const maxFiles = Math.max(
    1,
    Math.min(MAX_INDEX_FILES, options.maxFiles ?? MAX_INDEX_FILES),
  );

  const files: string[] = [];
  const visitedDirs = new Set<string>();

  const walk = async (absDir: string): Promise<void> => {
    if (files.length >= maxFiles) return;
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
      if (files.length >= maxFiles) return;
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
