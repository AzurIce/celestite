import type { EditorView } from "@codemirror/view";
import type { WorkspaceState } from "../../store/workspace";

import { noteExtensions, languages } from "../../../../shared/languages";

const LINK_EXTENSIONS = [...noteExtensions, ...languages.notist.extensions].map(
  (ext) => "." + ext,
);
const LINK_SEARCH_SKIP_DIRS = new Set([".git", ".celestite", "node_modules"]);
const LINK_SEARCH_MAX_DIRS = 1000;

export interface ParsedEditorLink {
  kind: "external" | "local";
  /** Normalized external URL, present for external links. */
  href?: string;
  /** Resolved workspace-relative file path, present for local links. */
  path?: string;
  /** Decoded `#anchor`, when present. */
  anchor?: string;
  /** Whether an extensionless local target may resolve to a Markdown/Notist file. */
  extensionFallback?: boolean;
  /** Whether a bare filename should be searched across the vault. */
  basenameSearch?: boolean;
  /** Relative suffix path (e.g. `毕设Draft` or `Rua/毕设Draft`) eligible for vault suffix lookup. */
  suffixSearch?: string;
}

export interface EditorLinkClickContext {
  view?: EditorView;
  pos?: number | null;
}

export type EditorLinkNavigateHandler = (
  target: string,
  context?: EditorLinkClickContext,
) => void;

export interface OpenEditorLinkOptions {
  target: string;
  docPath: string;
  workspace: WorkspaceState;
  openLocation: (relPath: string, line: number, character: number) => void;
  /** Unsaved source for the current document, used for same-file anchors. */
  currentContent?: string;
  /** Optional LSP `textDocument/definition` resolver attempted first for local links. */
  tryLspDefinition?: () => Promise<boolean>;
  onError?: (message: string) => void;
}

function getDocumentPath(doc: { folder: string; name: string }): string {
  return doc.folder ? `${doc.folder}/${doc.name}` : doc.name;
}

function isCaseInsensitiveFs(): boolean {
  return (
    typeof navigator !== "undefined" &&
    /Mac|Win/i.test(navigator.platform || navigator.userAgent)
  );
}

function samePath(a: string, b: string): boolean {
  return isCaseInsensitiveFs() ? a.toLowerCase() === b.toLowerCase() : a === b;
}

export function isLinkModifierClick(
  event: Pick<
    MouseEvent,
    "button" | "ctrlKey" | "metaKey" | "altKey" | "shiftKey"
  >,
): boolean {
  return (
    event.button === 0 &&
    (event.ctrlKey || event.metaKey) &&
    !event.altKey &&
    !event.shiftKey
  );
}

const EDITOR_LINK_SELECTOR = [
  "[data-celestite-link]",
  "a[data-notist-href]",
  ".cm-notist-block-widget a[href]",
  ".cm-notist-preview-tray-body a[href]",
  ".cm-md-table-card a[href]",
].join(", ");

function findLinkElement(target: EventTarget | null): Element | null {
  const element =
    target instanceof Element
      ? target
      : target instanceof Node
        ? target.parentElement
        : null;
  return element?.closest<HTMLElement>(EDITOR_LINK_SELECTOR) ?? null;
}

export function getEditorLinkTarget(event: Event): string | null {
  const link = findLinkElement(event.target);
  if (!link) return null;
  const target =
    link.getAttribute("data-celestite-link") ??
    link.getAttribute("data-notist-href") ??
    (link.matches("a[href]") ? link.getAttribute("href") : null);
  return target?.trim() ? target : null;
}

/**
 * Prevents CodeMirror/LSP mouse-down handlers from treating a modifier link
 * click as go-to-definition. The subsequent click event performs navigation.
 */
export function interceptLinkModifierMouseDown(event: MouseEvent): boolean {
  if (!isLinkModifierClick(event) || !getEditorLinkTarget(event)) return false;
  event.preventDefault();
  event.stopImmediatePropagation();
  return true;
}

export function getEditorLinkClickPos(
  view: EditorView,
  event: MouseEvent,
): number | null {
  const fromCoords = view.posAtCoords({ x: event.clientX, y: event.clientY });
  if (fromCoords !== null) return fromCoords;
  const link = findLinkElement(event.target);
  if (link && view.contentDOM.contains(link)) {
    try {
      return view.posAtDOM(link);
    } catch {
      return null;
    }
  }
  return null;
}

export function handleEditorLinkClick(
  event: MouseEvent,
  onNavigate?: EditorLinkNavigateHandler,
  view?: EditorView,
): boolean {
  const target = getEditorLinkTarget(event);
  if (!target) return false;
  event.preventDefault();
  event.stopImmediatePropagation();
  if (isLinkModifierClick(event)) {
    onNavigate?.(
      target,
      view ? { view, pos: getEditorLinkClickPos(view, event) } : undefined,
    );
  }
  return true;
}

/**
 * Installs capture-phase link handling on an editor root. Capture phase keeps
 * link clicks out of LSP go-to-definition and CodeMirror selection handling.
 */
export function installEditorLinkNavigation(
  view: EditorView,
  onNavigate?: EditorLinkNavigateHandler,
): () => void {
  const onMouseDown = (event: MouseEvent) => {
    interceptLinkModifierMouseDown(event);
  };
  const onClick = (event: MouseEvent) => {
    handleEditorLinkClick(event, onNavigate, view);
  };

  view.dom.addEventListener("mousedown", onMouseDown, true);
  view.dom.addEventListener("click", onClick, true);
  return () => {
    view.dom.removeEventListener("mousedown", onMouseDown, true);
    view.dom.removeEventListener("click", onClick, true);
  };
}

/** Normalizes a Lezer/CommonMark link destination (angle brackets + escapes). */
export function normalizeMarkdownLinkTarget(rawTarget: string): string {
  let target = rawTarget.trim();
  if (target.startsWith("<") && target.endsWith(">")) {
    target = target.slice(1, -1).trim();
  }
  return target.replace(/\\([^\w\s])/g, "$1");
}

function decodeLinkComponent(value: string): string | null {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

export function normalizeWorkspaceLinkPath(rawPath: string): string | null {
  const parts: string[] = [];
  for (const segment of rawPath.replace(/\\/g, "/").split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      if (parts.length === 0) return null;
      parts.pop();
      continue;
    }
    parts.push(segment);
  }
  return parts.join("/");
}

export function resolveLocalLinkPath(
  docPath: string,
  rawPath: string,
): string | null {
  if (!rawPath) return docPath || null;
  if (rawPath.includes("\0")) return null;

  if (rawPath.startsWith("/")) {
    return normalizeWorkspaceLinkPath(rawPath.slice(1));
  }

  const normalizedDoc = normalizeWorkspaceLinkPath(docPath);
  if (normalizedDoc === null) return null;
  const slash = normalizedDoc.lastIndexOf("/");
  const baseDir = slash >= 0 ? normalizedDoc.slice(0, slash) : "";
  return normalizeWorkspaceLinkPath(
    baseDir ? `${baseDir}/${rawPath}` : rawPath,
  );
}

export function parseEditorLink(
  rawTarget: string,
  docPath: string,
): ParsedEditorLink | null {
  const target = normalizeMarkdownLinkTarget(rawTarget);
  if (!target || /[\0-\x1f\x7f]/.test(target)) return null;

  if (target.startsWith("//")) {
    const href = `https:${target}`;
    try {
      new URL(href);
      return { kind: "external", href };
    } catch {
      return null;
    }
  }

  if (/^(?:https?:\/\/|mailto:|tel:)/i.test(target)) {
    try {
      const url = new URL(target);
      return { kind: "external", href: url.href };
    } catch {
      return null;
    }
  }

  // Never hand unknown schemes (javascript:, file:, vbscript:, ...) to the OS.
  if (/^[a-z][a-z0-9+.-]*:/i.test(target)) return null;

  const hashIndex = target.indexOf("#");
  const beforeHash = hashIndex >= 0 ? target.slice(0, hashIndex) : target;
  const rawAnchor = hashIndex >= 0 ? target.slice(hashIndex + 1) : "";
  const queryIndex = beforeHash.indexOf("?");
  const rawPath =
    queryIndex >= 0 ? beforeHash.slice(0, queryIndex) : beforeHash;
  const decodedPath = decodeLinkComponent(rawPath);
  const anchor = rawAnchor ? decodeLinkComponent(rawAnchor) : "";
  if (decodedPath === null || anchor === null) return null;

  const path = resolveLocalLinkPath(docPath, decodedPath);
  if (path === null || !path) return null;

  const baseName = path.split("/").pop() ?? "";
  const dot = baseName.lastIndexOf(".");
  const hasExtension = dot > 0 && dot < baseName.length - 1;
  const normalizedSuffix =
    decodedPath.length > 0 &&
    decodedPath !== "." &&
    decodedPath !== ".." &&
    !decodedPath.startsWith("/") &&
    !decodedPath.startsWith("./") &&
    !decodedPath.startsWith("../")
      ? normalizeWorkspaceLinkPath(decodedPath)
      : null;
  return {
    kind: "local",
    path,
    anchor: anchor || undefined,
    extensionFallback: !hasExtension,
    basenameSearch:
      decodedPath.length > 0 &&
      decodedPath !== "." &&
      decodedPath !== ".." &&
      !decodedPath.startsWith("/") &&
      !decodedPath.includes("/"),
    suffixSearch: normalizedSuffix ?? undefined,
  };
}

export function localLinkPathCandidates(link: ParsedEditorLink): string[] {
  if (link.kind !== "local" || !link.path) return [];
  if (!link.extensionFallback) return [link.path];
  return [
    link.path,
    ...LINK_EXTENSIONS.map((extension) => `${link.path}${extension}`),
  ];
}

function slugifyAnchor(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, "")
    .replace(/\s+/g, "-");
}

function stripInlineMarkdown(value: string): string {
  return value
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/[`*_~]/g, "")
    .trim();
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Finds a 0-based line for Markdown heading slugs and Notist `@{ id: ... }` / `@Type { id: ... }` / `@(id: ...)` anchors. */
export function findAnchorLine(content: string, anchor: string): number {
  const decodedAnchor = decodeLinkComponent(anchor) ?? anchor;
  if (!decodedAnchor) return 0;

  const lines = content.split(/\r?\n/);
  const escapedAnchor = escapeRegExp(decodedAnchor);
  const idPatterns = [
    // Modern `@{ ... id: "sec" ... }` or `@Type { ... id: "sec" ... }`
    new RegExp(
      `@(?:[A-Za-z_][\\w.]*\\s*)?\\{[^}]*\\bid\\s*:\\s*(["']?)${escapedAnchor}\\1(?=\\s*[,}])[^}]*\\}`,
      "i",
    ),
    // Legacy `@(id: "sec")`
    new RegExp(`@\\(\\s*id\\s*:\\s*(["']?)${escapedAnchor}\\1\\s*\\)`, "i"),
  ];
  for (let i = 0; i < lines.length; i += 1) {
    const matched = idPatterns.find((pattern) => pattern.test(lines[i]));
    if (!matched) continue;
    const remainder = lines[i].replace(matched, "").trim();
    if (remainder) return i;
    let targetLine = i + 1;
    while (targetLine < lines.length && !lines[targetLine].trim()) {
      targetLine += 1;
    }
    return targetLine < lines.length ? targetLine : i;
  }

  const wantedSlug = slugifyAnchor(decodedAnchor);
  const seenSlugs = new Map<string, number>();
  for (let i = 0; i < lines.length; i += 1) {
    const heading = /^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$/.exec(lines[i]);
    const setext =
      i + 1 < lines.length && /^\s*(?:=+|-+)\s*$/.test(lines[i + 1])
        ? lines[i].trim()
        : null;
    const title = heading ? stripInlineMarkdown(heading[1]) : setext;
    if (!title) continue;

    const slug = slugifyAnchor(title);
    const occurrence = seenSlugs.get(slug) ?? 0;
    seenSlugs.set(slug, occurrence + 1);
    if (title === decodedAnchor || slug === wantedSlug) {
      if (occurrence === 0) return i;
    }
  }
  return 0;
}

async function ensureLinkDocument(
  workspace: WorkspaceState,
  path: string,
): Promise<{
  id: string;
  path: string;
  loaded: boolean;
  content: string;
} | null> {
  const existing = workspace.documents.find((doc) =>
    samePath(getDocumentPath(doc), path),
  );
  if (existing) {
    return {
      id: existing.id,
      path: getDocumentPath(existing),
      loaded: existing.loaded,
      content: existing.content,
    };
  }
  const loaded = await workspace.ensureDocumentByPath(path);
  if (!loaded) return null;
  return {
    id: loaded.id,
    path: getDocumentPath(loaded),
    loaded: loaded.loaded,
    content: loaded.content,
  };
}

function basename(path: string): string {
  return path.split("/").pop() ?? path;
}

function buildSuffixCandidates(target: string): string[] {
  const norm = target.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (!norm) return [];
  const baseName = norm.split("/").pop() ?? "";
  const dot = baseName.lastIndexOf(".");
  const hasExtension = dot > 0 && dot < baseName.length - 1;
  const raw = hasExtension
    ? [norm]
    : [norm, ...LINK_EXTENSIONS.map((extension) => `${norm}${extension}`)];
  return raw.map((candidate) =>
    isCaseInsensitiveFs() ? candidate.toLowerCase() : candidate,
  );
}

function matchesSuffixCandidates(
  filePath: string,
  candidates: readonly string[],
): boolean {
  const norm = isCaseInsensitiveFs() ? filePath.toLowerCase() : filePath;
  return candidates.some(
    (candidate) => norm === candidate || norm.endsWith(`/${candidate}`),
  );
}

async function findLoadedDocumentBySuffix(
  workspace: WorkspaceState,
  target: string,
  preferredDir: string,
): Promise<string | null> {
  const candidates = buildSuffixCandidates(target);
  if (candidates.length === 0) return null;
  const matches = workspace.documents
    .filter((doc) => matchesSuffixCandidates(getDocumentPath(doc), candidates))
    .sort((a, b) => {
      const aDir = a.folder;
      const bDir = b.folder;
      const aPreferred = samePath(aDir, preferredDir) ? 0 : 1;
      const bPreferred = samePath(bDir, preferredDir) ? 0 : 1;
      return (
        aPreferred - bPreferred ||
        getDocumentPath(a).length - getDocumentPath(b).length ||
        getDocumentPath(a).localeCompare(getDocumentPath(b))
      );
    });
  return matches[0] ? getDocumentPath(matches[0]) : null;
}

async function findWorkspaceDocumentBySuffix(
  workspace: WorkspaceState,
  target: string,
  preferredDir: string,
): Promise<string | null> {
  const rootPath = workspace.rootPath();
  if (!rootPath) return null;

  const loaded = await findLoadedDocumentBySuffix(
    workspace,
    target,
    preferredDir,
  );
  if (loaded) return loaded;

  if (typeof window === "undefined" || !window.celestite?.listDir) {
    return null;
  }

  const candidates = buildSuffixCandidates(target);
  if (candidates.length === 0) return null;

  const queue = [""];
  const visited = new Set<string>();
  let searched = 0;

  while (queue.length > 0 && searched < LINK_SEARCH_MAX_DIRS) {
    const folder = queue.shift()!;
    if (visited.has(folder)) continue;
    visited.add(folder);
    searched += 1;

    const entries = await window.celestite.listDir(folder);
    if (workspace.rootPath() !== rootPath) return null;

    const fileMatch = entries
      .filter(
        (entry) =>
          entry.kind === "file" &&
          matchesSuffixCandidates(entry.path, candidates),
      )
      .sort((a, b) => {
        const aPreferred = samePath(a.folder, preferredDir) ? 0 : 1;
        const bPreferred = samePath(b.folder, preferredDir) ? 0 : 1;
        return (
          aPreferred - bPreferred ||
          a.path.length - b.path.length ||
          a.path.localeCompare(b.path)
        );
      })[0];
    if (fileMatch) return fileMatch.path;

    for (const entry of entries) {
      if (
        entry.kind === "folder" &&
        !LINK_SEARCH_SKIP_DIRS.has(entry.name) &&
        !visited.has(entry.path)
      ) {
        queue.push(entry.path);
      }
    }
  }
  return null;
}

async function resolveLocalLinkDocument(
  workspace: WorkspaceState,
  link: ParsedEditorLink,
  docPath: string,
): Promise<{ path: string; loaded: boolean; content: string } | null> {
  if (!link.path) return null;

  for (const candidate of localLinkPathCandidates(link)) {
    const doc = await ensureLinkDocument(workspace, candidate);
    if (doc) return doc;
    if (workspace.rootPath() === null) return null;
  }

  const suffixTarget =
    link.suffixSearch ?? (link.basenameSearch ? basename(link.path) : null);
  if (suffixTarget) {
    const slash = docPath.lastIndexOf("/");
    const preferredDir = slash >= 0 ? docPath.slice(0, slash) : "";
    const match = await findWorkspaceDocumentBySuffix(
      workspace,
      suffixTarget,
      preferredDir,
    );
    if (!match) return null;
    return ensureLinkDocument(workspace, match);
  }

  return null;
}

/** Opens an external URL or a workspace file/anchor from an editor link. */
export async function openEditorLink(
  options: OpenEditorLinkOptions,
): Promise<boolean> {
  const link = parseEditorLink(options.target, options.docPath);
  if (!link) {
    options.onError?.(`Cannot open link: ${options.target}`);
    return false;
  }

  if (link.kind === "external" && link.href) {
    window.open(link.href, "_blank", "noopener,noreferrer");
    return true;
  }

  const rootPath = options.workspace.rootPath();
  if (!rootPath) return false;

  if (options.tryLspDefinition) {
    try {
      const handled = await options.tryLspDefinition();
      if (handled) return true;
    } catch {
      // Fall back cleanly to local vault + anchor resolution if LSP fails
    }
    if (options.workspace.rootPath() !== rootPath) return false;
  }

  const resolved = await resolveLocalLinkDocument(
    options.workspace,
    link,
    options.docPath,
  );
  if (!resolved || options.workspace.rootPath() !== rootPath) {
    options.onError?.(`Link target not found: ${options.target}`);
    return false;
  }

  let content = resolved.content;
  if (
    samePath(resolved.path, options.docPath) &&
    options.currentContent !== undefined
  ) {
    content = options.currentContent;
  } else if (!resolved.loaded) {
    try {
      content = await window.celestite.readFile(resolved.path);
    } catch {
      content = "";
    }
  }

  const line = link.anchor ? findAnchorLine(content, link.anchor) : 0;
  if (options.workspace.rootPath() !== rootPath) return false;
  options.openLocation(resolved.path, line, 0);
  return true;
}
