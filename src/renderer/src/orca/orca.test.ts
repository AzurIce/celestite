import { describe, expect, test } from "bun:test";
import { EditorSelection, EditorState } from "@codemirror/state";
import type { OrcaTurnUpdateEvent } from "@shared/orca";
import {
  buildPushContextHeader,
  composeOutgoingMessage,
  createChipsFromEditor,
  extractSourceReferences,
  splitPushContextPrefix,
  truncateSelectionText,
} from "./contextBuilder";
import { createOrcaController, type OrcaBridgeApi } from "./controller";
import {
  activeEditorSnapshot,
  buildActiveEditorSnapshot,
  clearActiveEditorSnapshotIfDoc,
  extractSelectionRanges,
  updateActiveEditorSnapshot,
} from "./editorSnapshot";

describe("Editor snapshot extraction", () => {
  test("extracts 1-based cursor and multi-selection ranges from CM6 EditorState", () => {
    const state = EditorState.create({
      doc: "first line\nsecond line\nthird line",
      extensions: [EditorState.allowMultipleSelections.of(true)],
      selection: EditorSelection.create([
        EditorSelection.range(0, 5),
        EditorSelection.range(11, 17),
      ]),
    });

    const ranges = extractSelectionRanges(state);
    expect(ranges).toHaveLength(2);
    expect(ranges[0]).toEqual({
      startLine: 1,
      startColumn: 1,
      endLine: 1,
      endColumn: 6,
      text: "first",
      isEmpty: false,
    });
    expect(ranges[1]).toEqual({
      startLine: 2,
      startColumn: 1,
      endLine: 2,
      endColumn: 7,
      text: "second",
      isEmpty: false,
    });

    const snap = buildActiveEditorSnapshot(state, {
      docId: "doc-1",
      relPath: "notes/arch.md",
      language: "notist_markdown",
      dirty: true,
      readOnly: false,
    });
    expect(snap.cursor).toEqual({ line: 1, column: 6 });
    expect(snap.totalLines).toBe(3);

    updateActiveEditorSnapshot(snap);
    expect(activeEditorSnapshot()?.relPath).toBe("notes/arch.md");
    clearActiveEditorSnapshotIfDoc("other-doc");
    expect(activeEditorSnapshot()?.docId).toBe("doc-1");
    clearActiveEditorSnapshotIfDoc("doc-1");
    expect(activeEditorSnapshot()).toBeNull();
  });
});

describe("Push context builder & truncation", () => {
  test("builds compact [Celestite Context] header and round-trips with splitPushContextPrefix", () => {
    const chips = createChipsFromEditor(
      {
        docId: "doc-1",
        relPath: "notes/research/arch.md",
        language: "notist_markdown",
        dirty: true,
        readOnly: false,
        cursor: { line: 42, column: 15 },
        selections: [
          {
            startLine: 38,
            startColumn: 1,
            endLine: 40,
            endColumn: 10,
            text: "fn hello() {\n  return 1;\n}",
            isEmpty: false,
          },
        ],
        totalLines: 100,
        updatedAt: 1,
      },
      {
        errors: 1,
        warnings: 2,
        nearestSummary: "L40 [notist] undefined symbol `foo`",
      },
    );

    expect(chips).toHaveLength(2);
    expect(chips[0]?.kind).toBe("selection");
    expect(chips[1]?.kind).toBe("diagnostics");

    const header = buildPushContextHeader({
      vaultRoot: "/vault/main",
      activeScope: "notes/research",
      chips,
    });
    expect(header).toContain("[Celestite Context]");
    expect(header).toContain("vault: /vault/main (scope: notes/research)");
    expect(header).toContain(
      "active_file: notes/research/arch.md (language: notist_markdown, dirty: true, cursor: L42:C15)",
    );
    expect(header).toContain("diagnostics: 1 error, 2 warnings");
    expect(header).toContain("selection (L38-L40,");
    expect(header).toContain("celestite_*");

    const composed = composeOutgoingMessage("Why is foo undefined?", header);
    const split = splitPushContextPrefix(composed);
    expect(split.contextBlock).toBe(header);
    expect(split.contextBadge).toBe("arch.md L38-L40");
    expect(split.body).toBe("Why is foo undefined?");
  });

  test("truncates oversized selections by line and byte limits with MCP hint", () => {
    const manyLines = Array.from(
      { length: 200 },
      (_, i) => `line ${i + 1}`,
    ).join("\n");
    const truncLines = truncateSelectionText(manyLines, 120, 6144);
    expect(truncLines.truncated).toBe(true);
    expect(truncLines.originalLines).toBe(200);
    expect(truncLines.text.split("\n").length).toBe(120);

    const hugeLine = "x".repeat(8000);
    const truncBytes = truncateSelectionText(hugeLine, 120, 1024);
    expect(truncBytes.truncated).toBe(true);
    expect(
      new TextEncoder().encode(truncBytes.text).length,
    ).toBeLessThanOrEqual(1024);

    const header = buildPushContextHeader({
      vaultRoot: "/vault",
      chips: [
        {
          id: "sel:1",
          kind: "selection",
          label: "big.md L1-200",
          relPath: "big.md",
          language: "markdown",
          dirty: false,
          startLine: 1,
          endLine: 200,
          text: manyLines,
          charCount: manyLines.length,
        },
      ],
    });
    expect(header).toContain("celestite_read_buffer");
    expect(buildPushContextHeader({ vaultRoot: "/vault", chips: [] })).toBe("");
  });

  test("extractSourceReferences parses vault file:line and Notist virtual URIs", () => {
    const refs = extractSourceReferences(
      "Check `notes/arch.md:42:5`, src/main/lsp.ts:10, and notist-builtin:///std/lib.not:7.",
    );
    expect(refs).toHaveLength(3);
    expect(refs[0]).toEqual({
      label: "lib.not:7",
      virtualUri: "notist-builtin:///std/lib.not",
      line: 7,
      character: 1,
    });
    expect(refs[1]).toEqual({
      label: "arch.md:42",
      relPath: "notes/arch.md",
      line: 42,
      character: 5,
    });
    expect(refs[2]).toEqual({
      label: "lsp.ts:10",
      relPath: "src/main/lsp.ts",
      line: 10,
      character: 1,
    });
  });
});

describe("Keep-alive OrcaController", () => {
  test("preserves state, auto-creates session on send, forwards --now steer, and applies turn updates", async () => {
    let emitTurn: ((ev: OrcaTurnUpdateEvent) => void) | null = null;
    const sentCalls: Array<{
      sessionId: string;
      text: string;
      now?: boolean;
    }> = [];
    let registered = false;

    const mockApi: OrcaBridgeApi = {
      getStatus: async () => ({
        available: true,
        running: true,
        cliCommand: "orca-ide",
        bots: [{ name: "Life", agent: "antigravity" }],
        defaultBot: "Life",
      }),
      openApp: async () => ({ ok: true }),
      resolveBot: async (botName) => ({
        botName,
        agent: "antigravity",
        workspace: "folder:life-1",
        mcpRegistered: registered,
        mcpMatchesCurrentBridge: registered,
      }),
      listSessions: async () => [],
      createSession: async (botName, vaultRoot) => ({
        sessionId: "sess-100",
        botName,
        vaultRoot,
        title: "Celestite · vault",
        createdAt: 1,
        updatedAt: 1,
      }),
      deleteLocalSession: async () => {},
      readSession: async (sessionId) => ({
        sessionId,
        state: "idle",
        messages: [],
        activeTools: [],
        limited: false,
      }),
      sendMessage: async (sessionId, text, options) => {
        sentCalls.push({ sessionId, text, now: options?.now });
        return { sessionId, requestId: "req-1", state: "working" };
      },
      openInOrca: async () => {},
      registerMcpBridge: async () => {
        registered = true;
        return {
          ok: true,
          registered: true,
          toolName: "celestite",
          command: "node bridge.mjs",
          message: "Connected",
        };
      },
      unregisterMcpBridge: async () => {
        registered = false;
        return {
          ok: true,
          registered: false,
          toolName: "celestite",
          command: "node bridge.mjs",
          message: "Removed",
        };
      },
      onTurnUpdate: (listener) => {
        emitTurn = listener;
        return () => {
          emitTurn = null;
        };
      },
    };

    const ctrl = createOrcaController({ api: () => mockApi });
    ctrl.setVaultRoot("/vault/demo");
    await ctrl.refreshStatus();

    expect(ctrl.status()?.running).toBe(true);
    expect(ctrl.botResolution()?.mcpRegistered).toBe(false);

    await ctrl.registerMcpBridge();
    expect(ctrl.botResolution()?.mcpRegistered).toBe(true);

    ctrl.attachFromEditor({
      docId: "d1",
      relPath: "demo.md",
      language: "markdown",
      dirty: false,
      readOnly: false,
      cursor: { line: 1, column: 1 },
      selections: [],
      totalLines: 10,
      updatedAt: 1,
    });
    expect(ctrl.chips()).toHaveLength(1);

    ctrl.setDraft("Summarize this note");
    const ok = await ctrl.sendMessage({ activeScope: "notes" });
    expect(ok).toBe(true);
    expect(ctrl.activeSessionId()).toBe("sess-100");
    expect(ctrl.working()).toBe(true);
    expect(ctrl.draft()).toBe("");
    expect(sentCalls[0]?.text).toContain("[Celestite Context]");
    expect(sentCalls[0]?.text).toContain("Summarize this note");

    // Steer with --now while working
    ctrl.setDraft("Focus on section 2");
    await ctrl.sendMessage({ now: true });
    expect(sentCalls[1]?.now).toBe(true);

    // Simulate turn update progress & completion
    emitTurn?.({
      sessionId: "sess-100",
      phase: "working",
      state: "working",
      activeTools: [{ name: "celestite_read_buffer", state: "running" }],
    });
    expect(ctrl.activeTools()[0]?.name).toBe("celestite_read_buffer");

    emitTurn?.({
      sessionId: "sess-100",
      phase: "done",
      state: "idle",
      messages: [
        { id: "u1", role: "user", text: "Summarize this note" },
        { id: "a1", role: "assistant", text: "Here is the summary." },
      ],
    });
    expect(ctrl.working()).toBe(false);
    expect(ctrl.messages()).toHaveLength(2);
    expect(ctrl.messages()[1]?.text).toBe("Here is the summary.");

    ctrl.dispose();
  });
});
