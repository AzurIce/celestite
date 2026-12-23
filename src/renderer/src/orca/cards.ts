import type {
  OrcaChatMessage,
  OrcaMessageCardSlot,
  OrcaNotistCardRecord,
} from "@shared/orca";

const CARD_ID_MENTION_RE = /\b(card_[A-Za-z0-9_-]{4,64})\b/g;

function normalizeRoot(root: string | null | undefined): string {
  if (!root) return "";
  return root.trim().replace(/\\/g, "/").replace(/\/+$/, "");
}

export interface ResolveMessageRenderCardsInput {
  messages: readonly OrcaChatMessage[];
  trailingCardSlots?: readonly OrcaMessageCardSlot[];
  cards: readonly OrcaNotistCardRecord[];
  sessionId: string | null;
  vaultRoot: string | null;
  limited?: boolean;
  /** Live card IDs pushed via IPC during the active session */
  liveCardIds?: ReadonlySet<string>;
}

export interface ResolvedMessageRenderCards {
  cardsByMessageId: Map<string, OrcaNotistCardRecord[]>;
  trailingCards: OrcaNotistCardRecord[];
}

/**
 * Associates persisted and live `celestite_render_card` records with their
 * corresponding assistant messages / trailing tool steps in the Orca chat stream.
 *
 * Resolution priority:
 * 1. Explicit `cardId` found in tool slots (`renderCardSlots` / `trailingCardSlots`)
 *    or referenced directly in an assistant message.
 * 2. Exact `(sessionId, turnIndex)` binding for turns containing `celestite_render_card`
 *    tool calls (handles failed-then-retried tool calls and multiple cards in one turn).
 * 3. Chronological fallback matching remaining `celestite_render_card` tool turns to
 *    persisted cards for `sessionId` (or unattached vault cards when `sessionId` was unknown).
 * 4. Newly arrived live cards for the current session/turn before polling catches up.
 */
export function resolveMessageRenderCards(
  input: ResolveMessageRenderCardsInput,
): ResolvedMessageRenderCards {
  const cardsByMessageId = new Map<string, OrcaNotistCardRecord[]>();
  const trailingCards: OrcaNotistCardRecord[] = [];
  if (input.cards.length === 0) {
    return { cardsByMessageId, trailingCards };
  }

  const normVault = normalizeRoot(input.vaultRoot);
  const eligibleCards = input.cards
    .filter((card) => {
      if (!normVault) return true;
      return normalizeRoot(card.vaultRoot) === normVault;
    })
    .slice()
    .sort((a, b) => {
      if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;
      return a.cardId.localeCompare(b.cardId);
    });

  if (eligibleCards.length === 0) {
    return { cardsByMessageId, trailingCards };
  }

  const cardById = new Map<string, OrcaNotistCardRecord>();
  for (const card of eligibleCards) {
    cardById.set(card.cardId, card);
  }

  const usedCardIds = new Set<string>();
  const attachToMessage = (messageId: string, card: OrcaNotistCardRecord) => {
    if (usedCardIds.has(card.cardId)) return;
    usedCardIds.add(card.cardId);
    const list = cardsByMessageId.get(messageId) ?? [];
    list.push(card);
    cardsByMessageId.set(messageId, list);
  };
  const attachTrailing = (card: OrcaNotistCardRecord) => {
    if (usedCardIds.has(card.cardId)) return;
    usedCardIds.add(card.cardId);
    trailingCards.push(card);
  };

  const trailingSlots = input.trailingCardSlots ?? [];

  // Pass 1: Explicit `cardId` in tool slots or assistant text
  for (const msg of input.messages) {
    if (msg.role !== "assistant") continue;
    if (msg.renderCardSlots) {
      for (const slot of msg.renderCardSlots) {
        if (slot.cardId) {
          const hit = cardById.get(slot.cardId);
          if (hit) attachToMessage(msg.id, hit);
        }
      }
    }
    for (const match of msg.text.matchAll(CARD_ID_MENTION_RE)) {
      const id = match[1];
      if (!id) continue;
      const hit = cardById.get(id);
      if (hit) attachToMessage(msg.id, hit);
    }
  }
  for (const slot of trailingSlots) {
    if (slot.cardId) {
      const hit = cardById.get(slot.cardId);
      if (hit) attachTrailing(hit);
    }
  }

  const sessionId = input.sessionId?.trim() || null;

  // Helper: unresolved slots on a message or trailing list
  const hasUnresolvedSlots = (
    slots: readonly OrcaMessageCardSlot[] | undefined,
  ) =>
    Boolean(slots && slots.some((s) => !s.cardId || !cardById.has(s.cardId)));

  // Pass 2: Exact `(sessionId, turnIndex)` matching for turns that invoked `celestite_render_card`
  if (sessionId) {
    for (const msg of input.messages) {
      if (msg.role !== "assistant") continue;
      if (!hasUnresolvedSlots(msg.renderCardSlots)) continue;
      if (msg.turnIndex === undefined) continue;
      const turnCards = eligibleCards.filter(
        (c) =>
          !usedCardIds.has(c.cardId) &&
          c.sessionId === sessionId &&
          c.turnIndex === msg.turnIndex,
      );
      for (const card of turnCards) {
        attachToMessage(msg.id, card);
      }
    }

    if (hasUnresolvedSlots(trailingSlots)) {
      const trailingTurn = trailingSlots[trailingSlots.length - 1]?.turnIndex;
      if (trailingTurn !== undefined) {
        const turnCards = eligibleCards.filter(
          (c) =>
            !usedCardIds.has(c.cardId) &&
            c.sessionId === sessionId &&
            c.turnIndex === trailingTurn,
        );
        for (const card of turnCards) {
          attachTrailing(card);
        }
      }
    }
  }

  // Pass 3: Chronological fallback for remaining unmatched tool turns (e.g. when `--limit`
  // shifted turn indices or card was created while another chat was selected in Celestite)
  interface UnmatchedTarget {
    kind: "message" | "trailing";
    messageId?: string;
    slotCount: number;
  }
  const unmatchedTargets: UnmatchedTarget[] = [];
  for (const msg of input.messages) {
    if (msg.role !== "assistant") continue;
    if (!hasUnresolvedSlots(msg.renderCardSlots)) continue;
    if ((cardsByMessageId.get(msg.id)?.length ?? 0) > 0) continue;
    unmatchedTargets.push({
      kind: "message",
      messageId: msg.id,
      slotCount: msg.renderCardSlots?.length ?? 1,
    });
  }
  if (hasUnresolvedSlots(trailingSlots) && trailingCards.length === 0) {
    unmatchedTargets.push({
      kind: "trailing",
      slotCount: trailingSlots.length,
    });
  }

  if (unmatchedTargets.length > 0) {
    const sessionRemaining = sessionId
      ? eligibleCards.filter(
          (c) => !usedCardIds.has(c.cardId) && c.sessionId === sessionId,
        )
      : [];
    const pool =
      sessionRemaining.length > 0
        ? sessionRemaining
        : eligibleCards.filter(
            (c) => !usedCardIds.has(c.cardId) && !c.sessionId,
          );

    if (pool.length > 0) {
      if (input.limited) {
        // Align newest target to newest card when history was truncated by --limit
        let poolIdx = pool.length - 1;
        for (
          let t = unmatchedTargets.length - 1;
          t >= 0 && poolIdx >= 0;
          t -= 1
        ) {
          const target = unmatchedTargets[t]!;
          const card = pool[poolIdx--]!;
          if (target.kind === "message" && target.messageId) {
            attachToMessage(target.messageId, card);
          } else {
            attachTrailing(card);
          }
        }
      } else {
        let poolIdx = 0;
        for (
          let t = 0;
          t < unmatchedTargets.length && poolIdx < pool.length;
          t += 1
        ) {
          const target = unmatchedTargets[t]!;
          const card = pool[poolIdx++]!;
          if (target.kind === "message" && target.messageId) {
            attachToMessage(target.messageId, card);
          } else {
            attachTrailing(card);
          }
        }
      }
    }
  }

  // Pass 4: Live cards pushed via IPC during the active turn before Orca poll returns the tool entry
  if (sessionId && input.liveCardIds && input.liveCardIds.size > 0) {
    const currentTurn = input.messages.reduce(
      (count, m) => (m.role === "user" ? count + 1 : count),
      0,
    );
    const liveUnattached = eligibleCards.filter(
      (c) =>
        !usedCardIds.has(c.cardId) &&
        input.liveCardIds!.has(c.cardId) &&
        c.sessionId === sessionId &&
        (c.turnIndex === undefined || c.turnIndex >= currentTurn),
    );
    for (const card of liveUnattached) {
      attachTrailing(card);
    }
  }

  return { cardsByMessageId, trailingCards };
}
