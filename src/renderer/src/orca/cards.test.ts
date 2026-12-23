import { describe, expect, test } from "bun:test";
import type {
  OrcaChatMessage,
  OrcaNotistCardRecord,
  OrcaTurnUpdateEvent,
} from "@shared/orca";
import { parseAgentReadResponse } from "../../../main/orcaBridge";
import { resolveMessageRenderCards } from "./cards";
import { createOrcaController, type OrcaBridgeApi } from "./controller";

describe("Layer-2 Notist render card association & restart replay", () => {
  test("parses celestite_render_card tool steps and binds persisted cards across restarts", () => {
    const sessionId = "sess-replay-1";
    const vaultRoot = "/home/user/Vault";

    // Simulate realistic `orca agent read --json` payload where tool entries
    // omit arguments/outputs and include a failed-then-retried attempt in turn 1
    const read = parseAgentReadResponse(sessionId, {
      ok: true,
      result: {
        state: "idle",
        limited: false,
        entries: [
          {
            kind: "message",
            role: "user",
            text: "Render a Typst formula card",
          },
          {
            kind: "tool",
            name: "mcp__celestite__celestite_render_card",
            state: "completed",
          },
          {
            kind: "tool",
            name: "mcp__celestite__celestite_render_card",
            state: "completed",
          },
          {
            kind: "message",
            role: "assistant",
            text: "Done! Here is standard prose with $\\psi$.",
          },
          { kind: "message", role: "user", text: "Just a plain math question" },
          {
            kind: "message",
            role: "assistant",
            text: "Sure: $\\mathbf{p}_{\\text{cond}} \\in \\Delta^9$.",
          },
          { kind: "message", role: "user", text: "Render two Notist cards" },
          {
            kind: "tool",
            name: "celestite_render_card",
            state: "completed",
          },
          {
            kind: "tool",
            name: "celestite:celestite_render_card",
            state: "completed",
          },
          {
            kind: "message",
            role: "assistant",
            text: "Rendered both cards below.",
          },
        ],
      },
    });

    expect(read.messages).toHaveLength(6);
    const asst1 = read.messages[1]!;
    const asst2 = read.messages[3]!;
    const asst3 = read.messages[5]!;
    expect(asst1.turnIndex).toBe(1);
    expect(asst1.renderCardSlots).toHaveLength(2);
    expect(asst2.turnIndex).toBe(2);
    expect(asst2.renderCardSlots).toBeUndefined();
    expect(asst3.turnIndex).toBe(3);
    expect(asst3.renderCardSlots).toHaveLength(2);

    // Persisted cards reloaded from userData/orca-cards/ after Celestite restart:
    // Turn 1 had 1 failed call (not persisted) + 1 succeeded card; Turn 3 had 2 succeeded cards.
    const persistedCards: OrcaNotistCardRecord[] = [
      {
        cardId: "card_1111aaaa2222bbbb",
        title: "Typst Equation",
        source: '$bold(p)_("cond") in Delta^9$',
        relPath: ".celestite-chat-card.md",
        vaultRoot,
        createdAt: 1000,
        sessionId,
        turnIndex: 1,
      },
      {
        cardId: "card_3333cccc4444dddd",
        title: "Card A",
        source: "# Heading A\n$psi$",
        relPath: ".celestite-chat-card.md",
        vaultRoot,
        createdAt: 2000,
        sessionId,
        turnIndex: 3,
      },
      {
        cardId: "card_5555eeee6666ffff",
        title: "Card B",
        source: "# Heading B\n$alpha + beta$",
        relPath: "notes/.celestite-chat-card.md",
        vaultRoot,
        createdAt: 2005,
        sessionId,
        turnIndex: 3,
      },
      // Card from another vault must never leak into this vault
      {
        cardId: "card_9999othervault00",
        title: "Other Vault",
        source: "secret",
        relPath: ".celestite-chat-card.md",
        vaultRoot: "/home/user/OtherVault",
        createdAt: 1500,
        sessionId,
        turnIndex: 1,
      },
    ];

    const resolved = resolveMessageRenderCards({
      messages: read.messages,
      trailingCardSlots: read.trailingCardSlots,
      cards: persistedCards,
      sessionId,
      vaultRoot,
      limited: read.limited,
    });

    expect(
      resolved.cardsByMessageId.get(asst1.id)?.map((c) => c.cardId),
    ).toEqual(["card_1111aaaa2222bbbb"]);
    expect(resolved.cardsByMessageId.get(asst2.id)).toBeUndefined();
    expect(
      resolved.cardsByMessageId.get(asst3.id)?.map((c) => c.cardId),
    ).toEqual(["card_3333cccc4444dddd", "card_5555eeee6666ffff"]);
    expect(resolved.trailingCards).toEqual([]);
  });

  test("supports explicit cardId matching, live IPC push before poll catches up, and --limit fallback", () => {
    const vaultRoot = "/vault";
    const sessionId = "sess-live";

    const card1: OrcaNotistCardRecord = {
      cardId: "card_explicit00001111",
      title: "Explicit",
      source: "$psi$",
      relPath: ".celestite-chat-card.md",
      vaultRoot,
      createdAt: 100,
      sessionId,
      turnIndex: 1,
    };
    const cardLive: OrcaNotistCardRecord = {
      cardId: "card_live00002222",
      title: "Live Card",
      source: "$E = m c^2$",
      relPath: ".celestite-chat-card.md",
      vaultRoot,
      createdAt: 200,
      sessionId,
      turnIndex: 2,
    };

    const messages: OrcaChatMessage[] = [
      { id: "m1", role: "user", text: "q1", turnIndex: 1 },
      {
        id: "m2",
        role: "assistant",
        text: "reply 1",
        turnIndex: 1,
        renderCardSlots: [
          {
            cardId: card1.cardId,
            toolName: "celestite_render_card",
            state: "completed",
            turnIndex: 1,
            ordinalInSession: 0,
          },
        ],
      },
      { id: "m3", role: "user", text: "q2", turnIndex: 2 },
    ];

    // Live card arrived via IPC before poll sees tool entry or assistant text
    const liveResolved = resolveMessageRenderCards({
      messages,
      cards: [card1, cardLive],
      sessionId,
      vaultRoot,
      liveCardIds: new Set([cardLive.cardId]),
    });
    expect(
      liveResolved.cardsByMessageId.get("m2")?.map((c) => c.cardId),
    ).toEqual([card1.cardId]);
    expect(liveResolved.trailingCards.map((c) => c.cardId)).toEqual([
      cardLive.cardId,
    ]);

    // Chronological fallback when --limit truncated earlier turns (turnIndex shifted)
    const truncatedMsgs: OrcaChatMessage[] = [
      { id: "t1", role: "user", text: "later question", turnIndex: 1 },
      {
        id: "t2",
        role: "assistant",
        text: "later answer",
        turnIndex: 1,
        renderCardSlots: [
          {
            toolName: "celestite_render_card",
            state: "completed",
            turnIndex: 1,
            ordinalInSession: 0,
          },
        ],
      },
    ];
    const cardOld: OrcaNotistCardRecord = {
      cardId: "card_old00001111",
      source: "$a$",
      relPath: ".celestite-chat-card.md",
      vaultRoot,
      createdAt: 100,
      sessionId: "sess-trunc",
      turnIndex: 5,
    };
    const cardNew: OrcaNotistCardRecord = {
      cardId: "card_new00002222",
      source: "$b$",
      relPath: ".celestite-chat-card.md",
      vaultRoot,
      createdAt: 200,
      sessionId: "sess-trunc",
      turnIndex: 12,
    };
    const truncResolved = resolveMessageRenderCards({
      messages: truncatedMsgs,
      cards: [cardOld, cardNew],
      sessionId: "sess-trunc",
      vaultRoot,
      limited: true,
    });
    expect(
      truncResolved.cardsByMessageId.get("t2")?.map((c) => c.cardId),
    ).toEqual([cardNew.cardId]);
  });

  test("OrcaController loads persisted cards on startup and merges live onCardCreated events without duplicates", async () => {
    let emitCard: ((card: OrcaNotistCardRecord) => void) | null = null;
    let emitTurn: ((event: OrcaTurnUpdateEvent) => void) | null = null;

    const initialCard: OrcaNotistCardRecord = {
      cardId: "card_persisted00001",
      title: "Saved",
      source: "$psi$",
      relPath: ".celestite-chat-card.md",
      vaultRoot: "/vault",
      createdAt: 1000,
      sessionId: "s1",
      turnIndex: 1,
    };

    const mockApi: OrcaBridgeApi = {
      getStatus: async () => ({
        available: true,
        running: true,
        cliCommand: "orca",
        bots: [{ name: "Life" }],
        defaultBot: "Life",
      }),
      openApp: async () => ({ ok: true }),
      resolveBot: async () => ({
        botName: "Life",
        agent: "antigravity",
        workspace: "folder:1",
        mcpRegistered: true,
        mcpMatchesCurrentBridge: true,
      }),
      listSessions: async () => [],
      listBotChats: async () => [
        {
          id: "s1",
          title: "Chat",
          lastActivityAt: 1000,
          home: true,
          closed: false,
        },
      ],
      createSession: async () => ({
        sessionId: "s1",
        botName: "Life",
        vaultRoot: "/vault",
        title: "Chat",
        createdAt: 1000,
        updatedAt: 1000,
      }),
      deleteLocalSession: async () => {},
      readSession: async () => ({
        sessionId: "s1",
        state: "idle",
        messages: [
          { id: "u1", role: "user", text: "Hi", turnIndex: 1 },
          {
            id: "a1",
            role: "assistant",
            text: "Hello",
            turnIndex: 1,
            renderCardSlots: [
              {
                toolName: "celestite_render_card",
                state: "completed",
                turnIndex: 1,
                ordinalInSession: 0,
              },
            ],
          },
        ],
        activeTools: [],
        limited: false,
      }),
      sendMessage: async () => ({ sessionId: "s1" }),
      openInOrca: async () => {},
      registerMcpBridge: async () => ({
        ok: true,
        registered: true,
        toolName: "celestite",
        command: "node bridge",
      }),
      unregisterMcpBridge: async () => ({
        ok: true,
        registered: false,
        toolName: "celestite",
        command: "node bridge",
      }),
      onTurnUpdate: (cb) => {
        emitTurn = cb;
        return () => {
          emitTurn = null;
        };
      },
      listCards: async () => [initialCard],
      onCardCreated: (cb) => {
        emitCard = cb;
        return () => {
          emitCard = null;
        };
      },
    };

    const ctrl = createOrcaController({ api: () => mockApi });
    ctrl.setVaultRoot("/vault");
    await ctrl.refreshStatus();

    expect(ctrl.cards().map((c) => c.cardId)).toEqual(["card_persisted00001"]);
    expect(ctrl.currentTurnIndex()).toBe(1);

    const liveCard: OrcaNotistCardRecord = {
      cardId: "card_live00002",
      title: "New Live",
      source: "$alpha$",
      relPath: ".celestite-chat-card.md",
      vaultRoot: "/vault",
      createdAt: 2000,
      sessionId: "s1",
      turnIndex: 2,
    };
    emitCard?.(liveCard);
    emitCard?.(liveCard); // duplicate ignored
    expect(ctrl.cards().map((c) => c.cardId)).toEqual([
      "card_persisted00001",
      "card_live00002",
    ]);
    expect(ctrl.liveCardIds().has("card_live00002")).toBe(true);

    emitTurn?.({
      sessionId: "s1",
      phase: "done",
      state: "idle",
      messages: [
        { id: "u1", role: "user", text: "Hi", turnIndex: 1 },
        { id: "a1", role: "assistant", text: "Hello", turnIndex: 1 },
      ],
    });

    ctrl.dispose();
  });
});
