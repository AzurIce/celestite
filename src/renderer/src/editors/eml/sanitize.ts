import { normalizeContentId, type ParsedAttachment } from "./parser";

export interface PrepareEmailHtmlOptions {
  allowRemoteImages: boolean;
  darkMode: boolean;
  zoom: number;
}

export interface SanitizedHtmlResult {
  srcdoc: string;
  hasRemoteResources: boolean;
  referencedCids: Set<string>;
}

const STRIPPED_TAGS = new Set([
  "script",
  "iframe",
  "frame",
  "frameset",
  "object",
  "embed",
  "applet",
  "base",
  "meta",
  "title",
]);

const SAFE_BODY_ATTRS = new Set([
  "bgcolor",
  "text",
  "link",
  "vlink",
  "alink",
  "dir",
  "class",
  "lang",
  "style",
]);

function normalizeUrlScheme(raw: string): string {
  // Strip ASCII control characters and whitespace before scheme check
  // eslint-disable-next-line no-control-regex
  return raw.replace(/[\u0000-\u0020]+/g, "").toLowerCase();
}

function isRemoteUrl(raw: string): boolean {
  const normalized = normalizeUrlScheme(raw);
  return (
    normalized.startsWith("http://") ||
    normalized.startsWith("https://") ||
    normalized.startsWith("//")
  );
}

function isSafeDataImageUrl(raw: string): boolean {
  const normalized = normalizeUrlScheme(raw);
  return normalized.startsWith("data:image/");
}

function isCidUrl(raw: string): boolean {
  return normalizeUrlScheme(raw).startsWith("cid:");
}

function resolveCidUrl(
  raw: string,
  cidMap: Map<string, ParsedAttachment>,
  referencedCids: Set<string>,
): string | null {
  const afterScheme = raw.trim().slice(4);
  const directKey = normalizeContentId(afterScheme);
  if (directKey) {
    const directHit = cidMap.get(directKey);
    if (directHit) {
      referencedCids.add(directKey);
      return directHit.blobUrl;
    }
  }
  try {
    const decoded = decodeURIComponent(afterScheme);
    const decodedKey = normalizeContentId(decoded);
    if (decodedKey) {
      const decodedHit = cidMap.get(decodedKey);
      if (decodedHit) {
        referencedCids.add(decodedKey);
        return decodedHit.blobUrl;
      }
    }
  } catch {
    // Ignore malformed URI encoding
  }
  return null;
}

function sanitizeCssText(
  css: string,
  cidMap: Map<string, ParsedAttachment>,
  referencedCids: Set<string>,
  allowRemoteImages: boolean,
  state: { hasRemoteResources: boolean },
): string {
  // Neutralize legacy IE script vectors
  let out = css
    .replace(/expression\s*\(/gi, "blocked-expression(")
    .replace(/behavior\s*:/gi, "blocked-behavior:")
    .replace(/-moz-binding\s*:/gi, "blocked-moz-binding:")
    .replace(/<\/style/gi, "<\\/style");

  // Handle @import rules
  out = out.replace(/@import\s+([^;]+);?/gi, (full, target: string) => {
    const trimmed = target.trim();
    if (
      /https?:\/\//i.test(trimmed) ||
      /^url\(\s*['"]?\/\//i.test(trimmed) ||
      /^['"]\/\//.test(trimmed)
    ) {
      state.hasRemoteResources = true;
      return allowRemoteImages ? full : "/* blocked remote @import */";
    }
    return "/* blocked @import */";
  });

  // Handle url(...) references
  out = out.replace(
    /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)\s'"]+))\s*\)/gi,
    (full, dq?: string, sq?: string, bare?: string) => {
      const rawUrl = (dq ?? sq ?? bare ?? "").trim();
      if (!rawUrl) return full;

      if (isCidUrl(rawUrl)) {
        const resolved = resolveCidUrl(rawUrl, cidMap, referencedCids);
        return resolved ? `url("${resolved}")` : "none";
      }

      if (isSafeDataImageUrl(rawUrl)) {
        return full;
      }

      if (isRemoteUrl(rawUrl)) {
        state.hasRemoteResources = true;
        return allowRemoteImages ? full : "none";
      }

      // Block javascript:, file:, or unknown schemes in CSS url()
      const scheme = normalizeUrlScheme(rawUrl);
      if (scheme.includes(":")) {
        return "none";
      }
      return full;
    },
  );

  return out;
}

function sanitizeSrcset(
  srcset: string,
  cidMap: Map<string, ParsedAttachment>,
  referencedCids: Set<string>,
  allowRemoteImages: boolean,
  state: { hasRemoteResources: boolean },
): string | null {
  const candidates = srcset
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
  const kept: string[] = [];

  for (const entry of candidates) {
    const [rawUrl, ...descriptors] = entry.split(/\s+/);
    if (!rawUrl) continue;

    if (isCidUrl(rawUrl)) {
      const resolved = resolveCidUrl(rawUrl, cidMap, referencedCids);
      if (resolved) {
        kept.push([resolved, ...descriptors].join(" "));
      }
      continue;
    }

    if (isSafeDataImageUrl(rawUrl)) {
      kept.push(entry);
      continue;
    }

    if (isRemoteUrl(rawUrl)) {
      state.hasRemoteResources = true;
      if (allowRemoteImages) {
        kept.push(entry);
      }
    }
  }

  return kept.length > 0 ? kept.join(", ") : null;
}

function escapeAttrValue(val: string): string {
  return val
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function buildBaseStyles(darkMode: boolean, zoom: number): string {
  const clampedZoom = Math.max(0.5, Math.min(2.5, zoom));
  return `
    html {
      margin: 0;
      padding: 0;
      background: #ffffff;
      color: #18181b;
      color-scheme: light;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, "PingFang SC", "Noto Sans CJK SC", sans-serif;
      font-size: 14px;
      line-height: 1.55;
      -webkit-font-smoothing: antialiased;
      ${clampedZoom !== 1 ? `zoom: ${clampedZoom};` : ""}
    }
    body {
      margin: 0;
      padding: 24px 28px;
      overflow-wrap: break-word;
      word-wrap: break-word;
      box-sizing: border-box;
    }
    img {
      max-width: 100%;
      height: auto;
    }
    img[data-celestite-blocked="1"] {
      display: none !important;
    }
    pre {
      white-space: pre-wrap;
      overflow-x: auto;
    }
    blockquote {
      margin: 8px 0;
      padding-left: 12px;
      border-left: 2px solid #d4d4d8;
      color: #52525b;
    }
    a {
      color: #1d4ed8;
    }
    table {
      max-width: 100%;
    }
    ${
      darkMode
        ? `
    html.celestite-dark-email {
      background: #161617 !important;
      filter: invert(0.91) hue-rotate(180deg);
    }
    html.celestite-dark-email img,
    html.celestite-dark-email video,
    html.celestite-dark-email picture,
    html.celestite-dark-email svg {
      filter: invert(1) hue-rotate(180deg);
    }
    `
        : ""
    }
  `;
}

export function prepareEmailHtml(
  rawHtml: string,
  cidMap: Map<string, ParsedAttachment>,
  options: PrepareEmailHtmlOptions,
): SanitizedHtmlResult {
  const referencedCids = new Set<string>();
  const state = { hasRemoteResources: false };

  const parser = new DOMParser();
  const doc = parser.parseFromString(rawHtml, "text/html");

  const htmlDir = doc.documentElement.getAttribute("dir");

  // Collect and sanitize <style> and remote stylesheet <link> tags from the whole document
  const preservedHeadTags: string[] = [];

  for (const link of Array.from(doc.querySelectorAll("link"))) {
    const rel = (link.getAttribute("rel") ?? "").toLowerCase();
    const href = link.getAttribute("href") ?? "";
    if (rel.split(/\s+/).includes("stylesheet") && isRemoteUrl(href)) {
      state.hasRemoteResources = true;
      if (options.allowRemoteImages) {
        const normalizedHref = href.trim().startsWith("//")
          ? `https:${href.trim()}`
          : href.trim();
        preservedHeadTags.push(
          `<link rel="stylesheet" href="${escapeAttrValue(normalizedHref)}" />`,
        );
      }
    }
    link.remove();
  }

  for (const styleEl of Array.from(doc.querySelectorAll("style"))) {
    const rawCss = styleEl.textContent ?? "";
    if (rawCss.trim()) {
      const sanitized = sanitizeCssText(
        rawCss,
        cidMap,
        referencedCids,
        options.allowRemoteImages,
        state,
      );
      preservedHeadTags.push(`<style>${sanitized}</style>`);
    }
    styleEl.remove();
  }

  // Strip dangerous elements
  for (const tag of STRIPPED_TAGS) {
    for (const el of Array.from(doc.querySelectorAll(tag))) {
      el.remove();
    }
  }

  // Walk all elements in body
  const allBodyElements = Array.from(doc.body.querySelectorAll("*"));
  for (const el of allBodyElements) {
    const tagName = el.tagName.toLowerCase();

    for (const attr of Array.from(el.attributes)) {
      const name = attr.name.toLowerCase();
      const value = attr.value;

      // Strip all event handlers and dangerous form/frame attributes
      if (
        name.startsWith("on") ||
        name === "formaction" ||
        name === "srcdoc" ||
        name === "dynsrc" ||
        name === "lowsrc"
      ) {
        el.removeAttribute(attr.name);
        continue;
      }

      if (name === "style") {
        const cleaned = sanitizeCssText(
          value,
          cidMap,
          referencedCids,
          options.allowRemoteImages,
          state,
        );
        el.setAttribute("style", cleaned);
        continue;
      }

      if (name === "action") {
        el.removeAttribute(attr.name);
        continue;
      }

      if (name === "srcset") {
        const cleaned = sanitizeSrcset(
          value,
          cidMap,
          referencedCids,
          options.allowRemoteImages,
          state,
        );
        if (cleaned) {
          el.setAttribute("srcset", cleaned);
        } else {
          el.removeAttribute("srcset");
        }
        continue;
      }

      if (name === "src" || name === "background" || name === "poster") {
        if (isCidUrl(value)) {
          const resolved = resolveCidUrl(value, cidMap, referencedCids);
          if (resolved) {
            el.setAttribute(attr.name, resolved);
          } else {
            el.removeAttribute(attr.name);
          }
        } else if (isSafeDataImageUrl(value)) {
          // Keep safe inline data:image/*
        } else if (isRemoteUrl(value)) {
          state.hasRemoteResources = true;
          if (!options.allowRemoteImages) {
            el.removeAttribute(attr.name);
            if (tagName === "img") {
              el.setAttribute("data-celestite-blocked", "1");
            }
          } else if (value.trim().startsWith("//")) {
            el.setAttribute(attr.name, `https:${value.trim()}`);
          }
        } else {
          // Block javascript:, file:, or unknown schemes
          const norm = normalizeUrlScheme(value);
          if (norm.includes(":")) {
            el.removeAttribute(attr.name);
          }
        }
        continue;
      }

      if (name === "href" || name === "xlink:href") {
        const trimmed = value.trim();
        const norm = normalizeUrlScheme(trimmed);
        if (trimmed.startsWith("#")) {
          if (tagName === "a") {
            el.removeAttribute("target");
          }
        } else if (
          norm.startsWith("http://") ||
          norm.startsWith("https://") ||
          norm.startsWith("mailto:")
        ) {
          if (tagName === "a" || tagName === "area") {
            el.setAttribute("target", "_blank");
            el.setAttribute("rel", "noopener noreferrer");
          }
        } else if (norm.startsWith("//")) {
          el.setAttribute(attr.name, `https:${trimmed}`);
          if (tagName === "a" || tagName === "area") {
            el.setAttribute("target", "_blank");
            el.setAttribute("rel", "noopener noreferrer");
          }
        } else if (isCidUrl(trimmed)) {
          const resolved = resolveCidUrl(trimmed, cidMap, referencedCids);
          if (resolved) {
            el.setAttribute(attr.name, resolved);
          } else {
            el.removeAttribute(attr.name);
          }
        } else {
          // Block javascript:, vbscript:, data:, file:, etc.
          el.removeAttribute(attr.name);
        }
      }
    }
  }

  // Preserve safe attributes on <body>
  const bodyAttrs: string[] = [];
  for (const attr of Array.from(doc.body.attributes)) {
    const name = attr.name.toLowerCase();
    if (!SAFE_BODY_ATTRS.has(name)) continue;
    let val = attr.value;
    if (name === "style") {
      val = sanitizeCssText(
        val,
        cidMap,
        referencedCids,
        options.allowRemoteImages,
        state,
      );
    }
    bodyAttrs.push(`${name}="${escapeAttrValue(val)}"`);
  }

  const csp = options.allowRemoteImages
    ? "default-src 'none'; style-src 'unsafe-inline' https: http:; img-src data: blob: https: http:; font-src data: https: http:;"
    : "default-src 'none'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:;";

  const htmlClassAttr = options.darkMode ? ' class="celestite-dark-email"' : "";
  const htmlDirAttr =
    htmlDir === "rtl" || htmlDir === "ltr" ? ` dir="${htmlDir}"` : "";
  const bodyAttrStr = bodyAttrs.length > 0 ? ` ${bodyAttrs.join(" ")}` : "";

  const srcdoc = [
    "<!doctype html>",
    `<html${htmlClassAttr}${htmlDirAttr}>`,
    "<head>",
    '<meta charset="utf-8" />',
    `<meta http-equiv="Content-Security-Policy" content="${csp}" />`,
    `<style>${buildBaseStyles(options.darkMode, options.zoom)}</style>`,
    ...preservedHeadTags,
    "</head>",
    `<body${bodyAttrStr}>`,
    doc.body.innerHTML,
    "</body>",
    "</html>",
  ].join("\n");

  return {
    srcdoc,
    hasRemoteResources: state.hasRemoteResources,
    referencedCids,
  };
}
