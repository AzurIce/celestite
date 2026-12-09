import PostalMime, {
  type Address,
  type Attachment,
  type Email,
  type Header,
} from "postal-mime";

export interface ParsedAddress {
  name: string;
  address: string;
  groupName?: string;
}

export interface ParsedHeader {
  key: string;
  originalKey: string;
  value: string;
}

export interface ParsedAttachment {
  id: string;
  filename: string;
  mimeType: string;
  size: number;
  disposition: string | null;
  contentId: string | null;
  related: boolean;
  description: string | null;
  bytes: Uint8Array<ArrayBuffer>;
  blobUrl: string;
  isImage: boolean;
  isNestedEml: boolean;
  isText: boolean;
  isPdf: boolean;
}

export interface ParsedEmail {
  subject: string;
  from: ParsedAddress[];
  sender: ParsedAddress | null;
  to: ParsedAddress[];
  cc: ParsedAddress[];
  bcc: ParsedAddress[];
  replyTo: ParsedAddress[];
  dateIso: string | null;
  dateObj: Date | null;
  rawDate: string | null;
  messageId: string | null;
  inReplyTo: string | null;
  headers: ParsedHeader[];
  html: string | null;
  text: string | null;
  allParts: ParsedAttachment[];
  cidMap: Map<string, ParsedAttachment>;
  dispose: () => void;
}

const IMAGE_MIME_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/gif",
  "image/webp",
  "image/svg+xml",
  "image/bmp",
  "image/x-icon",
  "image/avif",
]);

const TEXT_MIME_PREFIXES = ["text/"];
const TEXT_MIME_TYPES = new Set([
  "application/json",
  "application/xml",
  "application/javascript",
  "application/x-yaml",
  "application/yaml",
  "application/toml",
]);

const MIME_TO_EXT: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/svg+xml": "svg",
  "application/pdf": "pdf",
  "message/rfc822": "eml",
  "text/plain": "txt",
  "text/html": "html",
  "text/csv": "csv",
  "text/calendar": "ics",
  "application/json": "json",
  "application/zip": "zip",
};

export function normalizeContentId(
  raw: string | undefined | null,
): string | null {
  if (!raw) return null;
  const cleaned = raw.trim().replace(/^<|>$/g, "").trim().toLowerCase();
  return cleaned.length > 0 ? cleaned : null;
}

function flattenAddresses(
  input: Address | Address[] | undefined,
): ParsedAddress[] {
  if (!input) return [];
  const list = Array.isArray(input) ? input : [input];
  const result: ParsedAddress[] = [];
  for (const item of list) {
    if ("group" in item && Array.isArray(item.group)) {
      for (const member of item.group) {
        if (member.address || member.name) {
          result.push({
            name: member.name?.trim() ?? "",
            address: member.address?.trim() ?? "",
            groupName: item.name?.trim() || undefined,
          });
        }
      }
    } else if (item.address || item.name) {
      result.push({
        name: item.name?.trim() ?? "",
        address: item.address?.trim() ?? "",
      });
    }
  }
  return result;
}

function toUint8Array(content: Attachment["content"]): Uint8Array<ArrayBuffer> {
  if (content instanceof Uint8Array) {
    const copy = new Uint8Array(new ArrayBuffer(content.byteLength));
    copy.set(content);
    return copy;
  }
  if (content instanceof ArrayBuffer) {
    const copy = new Uint8Array(new ArrayBuffer(content.byteLength));
    copy.set(new Uint8Array(content));
    return copy;
  }
  const encoded = new TextEncoder().encode(content);
  const copy = new Uint8Array(new ArrayBuffer(encoded.byteLength));
  copy.set(encoded);
  return copy;
}

function inferFilename(att: Attachment, index: number): string {
  const raw = att.filename?.trim();
  if (raw) {
    // Strip path separators for safety when downloading
    const base = raw.split(/[\\/]/).pop()?.trim();
    if (base) return base;
  }
  const mime = (att.mimeType || "application/octet-stream").toLowerCase();
  const ext = MIME_TO_EXT[mime];
  if (mime === "message/rfc822") {
    return `forwarded-message-${index + 1}.eml`;
  }
  if (mime === "text/calendar") {
    return `invite-${index + 1}.ics`;
  }
  return ext ? `attachment-${index + 1}.${ext}` : `attachment-${index + 1}`;
}

function isNestedEmlAttachment(mimeType: string, filename: string): boolean {
  const mime = mimeType.toLowerCase();
  if (mime === "message/rfc822") return true;
  return filename.toLowerCase().endsWith(".eml");
}

function isTextAttachment(mimeType: string): boolean {
  const mime = mimeType.toLowerCase();
  if (TEXT_MIME_TYPES.has(mime)) return true;
  return TEXT_MIME_PREFIXES.some((prefix) => mime.startsWith(prefix));
}

function parseDateValue(dateStr: string | undefined): {
  dateIso: string | null;
  dateObj: Date | null;
  rawDate: string | null;
} {
  if (!dateStr) {
    return { dateIso: null, dateObj: null, rawDate: null };
  }
  const trimmed = dateStr.trim();
  if (!trimmed) {
    return { dateIso: null, dateObj: null, rawDate: null };
  }
  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) {
    return { dateIso: null, dateObj: null, rawDate: trimmed };
  }
  return {
    dateIso: parsed.toISOString(),
    dateObj: parsed,
    rawDate: trimmed,
  };
}

function mapHeaders(headers: Header[]): ParsedHeader[] {
  return headers.map((h) => ({
    key: h.key,
    originalKey: h.originalKey || h.key,
    value: h.value,
  }));
}

export async function parseEmlBuffer(
  buffer: ArrayBuffer | Uint8Array,
): Promise<ParsedEmail> {
  const email: Email = await PostalMime.parse(buffer, {
    forceRfc822Attachments: true,
    attachmentEncoding: "arraybuffer",
  });

  const createdUrls: string[] = [];
  const cidMap = new Map<string, ParsedAttachment>();
  const allParts: ParsedAttachment[] = [];

  for (let i = 0; i < email.attachments.length; i++) {
    const raw = email.attachments[i]!;
    const mimeType = (raw.mimeType || "application/octet-stream").toLowerCase();
    const filename = inferFilename(raw, i);
    const bytes = toUint8Array(raw.content);
    const blob = new Blob([bytes], { type: mimeType });
    const blobUrl = URL.createObjectURL(blob);
    createdUrls.push(blobUrl);

    const contentId = normalizeContentId(raw.contentId);
    const isNestedEml = isNestedEmlAttachment(mimeType, filename);
    const parsed: ParsedAttachment = {
      id: `att-${i}`,
      filename,
      mimeType,
      size: bytes.byteLength,
      disposition: raw.disposition ?? null,
      contentId,
      related: Boolean(raw.related),
      description: raw.description?.trim() || null,
      bytes,
      blobUrl,
      isImage: IMAGE_MIME_TYPES.has(mimeType),
      isNestedEml,
      isText: !isNestedEml && isTextAttachment(mimeType),
      isPdf: mimeType === "application/pdf",
    };

    allParts.push(parsed);
    if (contentId && !cidMap.has(contentId)) {
      cidMap.set(contentId, parsed);
    }
  }

  const from = flattenAddresses(email.from);
  const senderList = flattenAddresses(email.sender);
  const { dateIso, dateObj, rawDate } = parseDateValue(email.date);

  const rawDateHeader =
    email.headers.find((h) => h.key === "date")?.value?.trim() || rawDate;

  return {
    subject: email.subject?.trim() || "",
    from,
    sender: senderList[0] ?? null,
    to: flattenAddresses(email.to),
    cc: flattenAddresses(email.cc),
    bcc: flattenAddresses(email.bcc),
    replyTo: flattenAddresses(email.replyTo),
    dateIso,
    dateObj,
    rawDate: rawDateHeader ?? null,
    messageId: email.messageId?.trim() || null,
    inReplyTo: email.inReplyTo?.trim() || null,
    headers: mapHeaders(email.headers),
    html: email.html && email.html.trim().length > 0 ? email.html : null,
    text: email.text && email.text.length > 0 ? email.text : null,
    allParts,
    cidMap,
    dispose: () => {
      for (const url of createdUrls) {
        URL.revokeObjectURL(url);
      }
      createdUrls.length = 0;
    },
  };
}

export function formatAddressDisplay(addr: ParsedAddress): string {
  if (addr.name && addr.address) {
    return `${addr.name} <${addr.address}>`;
  }
  return addr.address || addr.name;
}

export function getAvatarInitials(from: ParsedAddress[]): string {
  const first = from[0];
  if (!first) return "?";
  const source = (first.name || first.address || "").trim();
  if (!source) return "?";

  // CJK / non-Latin single character
  const firstChar = Array.from(source)[0] ?? "?";
  if (/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/.test(firstChar)) {
    return firstChar;
  }

  const words = source
    .replace(/<.*>/, "")
    .split(/[\s._@-]+/)
    .filter(Boolean);
  if (words.length >= 2) {
    return (
      (Array.from(words[0]!)[0] ?? "") + (Array.from(words[1]!)[0] ?? "")
    ).toUpperCase();
  }
  return Array.from(source).slice(0, 2).join("").toUpperCase();
}

export function formatEmailDateShort(
  dateObj: Date | null,
  rawDate: string | null,
): string {
  if (!dateObj) return rawDate ?? "";
  try {
    return new Intl.DateTimeFormat(undefined, {
      year: "numeric",
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    }).format(dateObj);
  } catch {
    return rawDate ?? dateObj.toLocaleString();
  }
}

export function formatEmailDateFull(
  dateObj: Date | null,
  rawDate: string | null,
): string {
  if (!dateObj) return rawDate ?? "";
  try {
    return new Intl.DateTimeFormat(undefined, {
      weekday: "short",
      year: "numeric",
      month: "long",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      timeZoneName: "short",
    }).format(dateObj);
  } catch {
    return rawDate ?? dateObj.toString();
  }
}
