import { randomUUID } from "node:crypto";
import {
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import type { OrcaNotistCardRecord } from "../shared/orca";

const CARD_ID_RE = /^card_[A-Za-z0-9_-]{4,64}$/;

function normalizeRoot(root: string): string {
  return root.trim().replace(/\\/g, "/").replace(/\/+$/, "");
}

export function isValidCardId(cardId: string): boolean {
  return typeof cardId === "string" && CARD_ID_RE.test(cardId);
}

export function generateStableCardId(): string {
  return `card_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
}

function sanitizeCardRecord(raw: unknown): OrcaNotistCardRecord | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const cardId = typeof rec.cardId === "string" ? rec.cardId.trim() : "";
  const source = typeof rec.source === "string" ? rec.source : "";
  const relPath = typeof rec.relPath === "string" ? rec.relPath.trim() : "";
  const vaultRoot =
    typeof rec.vaultRoot === "string" ? rec.vaultRoot.trim() : "";
  const createdAt =
    typeof rec.createdAt === "number" && Number.isFinite(rec.createdAt)
      ? rec.createdAt
      : 0;
  if (!isValidCardId(cardId) || !source || !relPath || !vaultRoot) {
    return null;
  }
  const title =
    typeof rec.title === "string" && rec.title.trim()
      ? rec.title.trim()
      : undefined;
  const sessionId =
    typeof rec.sessionId === "string" && rec.sessionId.trim()
      ? rec.sessionId.trim()
      : undefined;
  const turnIndex =
    typeof rec.turnIndex === "number" &&
    Number.isInteger(rec.turnIndex) &&
    rec.turnIndex >= 0
      ? rec.turnIndex
      : undefined;
  const requiredComponents = Array.isArray(rec.requiredComponents)
    ? rec.requiredComponents.filter(
        (tag): tag is string =>
          typeof tag === "string" && tag.trim().length > 0,
      )
    : undefined;

  return {
    cardId,
    ...(title ? { title } : {}),
    source,
    relPath,
    vaultRoot,
    createdAt,
    ...(sessionId ? { sessionId } : {}),
    ...(turnIndex !== undefined ? { turnIndex } : {}),
    ...(requiredComponents && requiredComponents.length > 0
      ? { requiredComponents }
      : {}),
  };
}

export interface OrcaCardStoreOptions {
  onCardCreated?: (card: OrcaNotistCardRecord) => void;
}

/**
 * Isolated disk-backed store for `celestite_render_card` records under
 * `<dataDir>/orca-cards/`. Pure Bun/Node with zero Electron dependencies.
 * Never touches Vault files on disk.
 */
export class OrcaCardStore {
  private readonly dirPath: string;
  private writeQueue: Promise<void> = Promise.resolve();
  private onCardCreated?: (card: OrcaNotistCardRecord) => void;

  constructor(dirPath: string, options: OrcaCardStoreOptions = {}) {
    this.dirPath = resolve(dirPath);
    this.onCardCreated = options.onCardCreated;
  }

  setCardCreatedListener(
    listener: ((card: OrcaNotistCardRecord) => void) | undefined,
  ): void {
    this.onCardCreated = listener;
  }

  getDirPath(): string {
    return this.dirPath;
  }

  private resolveCardFilePath(cardId: string): string {
    if (!isValidCardId(cardId)) {
      throw new Error(`Invalid cardId: ${cardId}`);
    }
    const candidate = resolve(this.dirPath, `${cardId}.json`);
    if (
      candidate !== this.dirPath &&
      !candidate.startsWith(`${this.dirPath}${sep}`)
    ) {
      throw new Error("Card path escapes orca-cards directory");
    }
    return candidate;
  }

  async saveCard(record: OrcaNotistCardRecord): Promise<OrcaNotistCardRecord> {
    const clean = sanitizeCardRecord(record);
    if (!clean) {
      throw new Error("Invalid Orca Notist card record");
    }
    const filePath = this.resolveCardFilePath(clean.cardId);

    const task = this.writeQueue
      .catch(() => undefined)
      .then(async () => {
        await mkdir(this.dirPath, { recursive: true, mode: 0o700 });
        const tmp = join(this.dirPath, `.${clean.cardId}.${randomUUID()}.tmp`);
        const payload = `${JSON.stringify(clean, null, 2)}\n`;
        try {
          await writeFile(tmp, payload, { encoding: "utf8", mode: 0o600 });
          await rename(tmp, filePath);
        } catch (err) {
          await rm(tmp, { force: true }).catch(() => undefined);
          throw err;
        }
      });

    this.writeQueue = task.then(
      () => undefined,
      () => undefined,
    );
    await task;
    this.onCardCreated?.(clean);
    return clean;
  }

  async getCard(cardId: string): Promise<OrcaNotistCardRecord | null> {
    if (!isValidCardId(cardId)) return null;
    await this.writeQueue.catch(() => undefined);
    try {
      const raw = await readFile(this.resolveCardFilePath(cardId), "utf8");
      return sanitizeCardRecord(JSON.parse(raw));
    } catch {
      return null;
    }
  }

  async listCards(filter?: {
    vaultRoot?: string;
    sessionId?: string;
  }): Promise<OrcaNotistCardRecord[]> {
    await this.writeQueue.catch(() => undefined);
    let names: string[];
    try {
      names = await readdir(this.dirPath);
    } catch {
      return [];
    }

    const normVault = filter?.vaultRoot
      ? normalizeRoot(filter.vaultRoot)
      : null;
    const normSession = filter?.sessionId?.trim() || null;

    const records: OrcaNotistCardRecord[] = [];
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      const cardId = name.slice(0, -5);
      if (!isValidCardId(cardId)) continue;
      try {
        const raw = await readFile(this.resolveCardFilePath(cardId), "utf8");
        const parsed = sanitizeCardRecord(JSON.parse(raw));
        if (!parsed) continue;
        if (normVault && normalizeRoot(parsed.vaultRoot) !== normVault) {
          continue;
        }
        if (normSession && parsed.sessionId !== normSession) {
          continue;
        }
        records.push(parsed);
      } catch {
        // Skip unreadable or corrupt card files cleanly
      }
    }

    records.sort((a, b) => {
      if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;
      return a.cardId.localeCompare(b.cardId);
    });
    return records;
  }
}
