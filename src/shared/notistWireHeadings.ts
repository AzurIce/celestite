export interface WireHeadingSummary {
  level: number;
  id: string;
  text: string;
  line?: number;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

function readAttrString(attrs: unknown, key: string): string | null {
  if (!Array.isArray(attrs)) return null;
  let found: string | null = null;
  for (const item of attrs) {
    if (
      !isRecord(item) ||
      item.type !== "dict" ||
      !Array.isArray(item.entries)
    ) {
      continue;
    }
    for (const entry of item.entries) {
      if (!Array.isArray(entry) || entry.length < 2) continue;
      if (
        entry[0] === key &&
        isRecord(entry[1]) &&
        entry[1].type === "string"
      ) {
        if (typeof entry[1].value === "string") {
          found = entry[1].value;
        }
      }
    }
  }
  return found;
}

function slugifyHeading(text: string): string {
  let out = "";
  let prevDash = false;
  for (const ch of text.trim().toLowerCase()) {
    if (/[\p{L}\p{N}]/u.test(ch)) {
      out += ch;
      prevDash = false;
    } else if (!prevDash && out.length > 0) {
      out += "-";
      prevDash = true;
    }
  }
  return out.replace(/-+$/, "");
}

function extractInlinePlainText(node: unknown): string {
  if (!isRecord(node)) return "";
  switch (node.kind) {
    case "text":
    case "raw":
    case "math":
      return typeof node.value === "string" ? node.value : "";
    case "fragment":
      return Array.isArray(node.children)
        ? node.children.map(extractInlinePlainText).join("")
        : "";
    case "strong":
    case "emph":
    case "strike":
    case "underline":
      return extractInlinePlainText(node.child);
    case "link":
    case "wikiLink":
    case "linkPath":
      return extractInlinePlainText(node.label);
    case "custom": {
      if (isRecord(node.defaultSlot)) {
        return extractCustomValuePlainText(node.defaultSlot);
      }
      return "";
    }
    default:
      return "";
  }
}

function extractCustomValuePlainText(val: unknown): string {
  if (!isRecord(val)) return "";
  if (val.kind === "inline") return extractInlinePlainText(val.value);
  if (val.kind === "dataList" || val.kind === "contentList") {
    return Array.isArray(val.items)
      ? val.items.map(extractCustomValuePlainText).join("")
      : "";
  }
  return "";
}

function byteOffsetToLine0(source: string, byteOffset: number): number {
  const enc = new TextEncoder();
  const target = Math.max(0, byteOffset);
  let bytes = 0;
  let line = 0;
  for (let i = 0; i < source.length; i += 1) {
    if (bytes >= target) break;
    const code = source.charCodeAt(i);
    if (code === 0x0a) {
      line += 1;
      bytes += 1;
    } else if (code <= 0x7f) {
      bytes += 1;
    } else if (code <= 0x7ff) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < source.length) {
      const next = source.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  void enc;
  return line;
}

/**
 * Extracts ordered headings (`level`, `id`, `text`, optional 0-based `line`)
 * directly from a lossless evaluated `BlockWire` IR without requiring WASM.
 * Used by Node/server paths (`/api/outline`, `mcpServer` `render_summary`).
 */
export function extractHeadingsFromWireIr(
  root: unknown,
  source?: string,
): WireHeadingSummary[] {
  if (!isRecord(root)) return [];

  const usedIds = new Set<string>();
  const collectExplicitIds = (node: unknown): void => {
    if (!isRecord(node)) return;
    const explicit = readAttrString(node.attrs, "id");
    if (explicit) usedIds.add(explicit);
    switch (node.kind) {
      case "document":
      case "callout":
      case "listItem":
      case "quote":
      case "div":
      case "sectionBox":
        collectExplicitIds(node.body);
        break;
      case "section":
        collectExplicitIds(node.heading);
        collectExplicitIds(node.body);
        break;
      case "fragment":
        if (Array.isArray(node.children)) {
          for (const child of node.children) collectExplicitIds(child);
        }
        break;
      case "list":
        if (Array.isArray(node.items)) {
          for (const item of node.items) collectExplicitIds(item);
        }
        break;
      case "custom":
        if (isRecord(node.defaultSlot)) {
          walkCustomValue(node.defaultSlot, collectExplicitIds);
        }
        break;
    }
  };

  const walkCustomValue = (
    val: Record<string, unknown>,
    visitBlock: (b: unknown) => void,
  ): void => {
    if (val.kind === "block") {
      visitBlock(val.value);
    } else if (
      (val.kind === "contentList" || val.kind === "dataList") &&
      Array.isArray(val.items)
    ) {
      for (const item of val.items) {
        if (isRecord(item)) walkCustomValue(item, visitBlock);
      }
    }
  };

  collectExplicitIds(root);

  const headings: WireHeadingSummary[] = [];

  const allocSlug = (base: string): string => {
    if (!base) return "";
    if (!usedIds.has(base)) {
      usedIds.add(base);
      return base;
    }
    let suffix = 1;
    while (usedIds.has(`${base}-${suffix}`)) {
      suffix += 1;
    }
    const next = `${base}-${suffix}`;
    usedIds.add(next);
    return next;
  };

  const visit = (node: unknown, sectionId?: string | null): void => {
    if (!isRecord(node)) return;
    switch (node.kind) {
      case "heading": {
        const level =
          typeof node.level === "number" && Number.isFinite(node.level)
            ? Math.max(1, Math.min(6, Math.floor(node.level)))
            : 1;
        const text = extractInlinePlainText(node.title).trim();
        const explicitId = sectionId || readAttrString(node.attrs, "id");
        const id = explicitId || allocSlug(slugifyHeading(text));
        const spanStart =
          isRecord(node.span) && typeof node.span.start === "number"
            ? node.span.start
            : undefined;
        headings.push({
          level,
          id,
          text,
          ...(source !== undefined && spanStart !== undefined
            ? { line: byteOffsetToLine0(source, spanStart) }
            : {}),
        });
        break;
      }
      case "section": {
        const ownId = readAttrString(node.attrs, "id");
        visit(node.heading, ownId);
        visit(node.body);
        break;
      }
      case "document":
      case "callout":
      case "listItem":
      case "quote":
      case "div":
      case "sectionBox":
        visit(node.body);
        break;
      case "fragment":
        if (Array.isArray(node.children)) {
          for (const child of node.children) visit(child);
        }
        break;
      case "list":
        if (Array.isArray(node.items)) {
          for (const item of node.items) visit(item);
        }
        break;
      case "custom":
        if (isRecord(node.defaultSlot)) {
          walkCustomValue(node.defaultSlot, (b) => visit(b));
        }
        break;
    }
  };

  visit(root);
  return headings;
}
