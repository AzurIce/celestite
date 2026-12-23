import { describe, expect, test } from "bun:test";
import { EditorSelection, EditorState } from "@codemirror/state";
import type { OrcaTurnUpdateEvent } from "@shared/orca";
import {
  buildPushContextHeader,
  composeOutgoingMessage,
  createChipsFromEditor,
  extractSourceReferences,
  parseInlineCodePathReference,
  resolveVaultRelativeFromHref,
  resolveWorkspacePathCandidates,
  splitPushContextPrefix,
  truncateSelectionText,
} from "./contextBuilder";
import {
  areToolActivitiesEqual,
  createOrcaController,
  isNearBottom,
  reconcileChatMessages,
  type OrcaBridgeApi,
} from "./controller";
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

  test("extractSourceReferences & resolvers handle vault file:// links, workspace-relative paths, and scope candidates", () => {
    const markdown = [
      "- 新建设计文档：[expert-crafting-rl/README.md](file:///home/azurice/Files/Vault/scopes/default/projects/icexiv/expert-crafting-rl/README.md)",
      "- 已挂入索引：[projects/icexiv/README.md](file:///home/azurice/Files/Vault/scopes/default/projects/icexiv/README.md#L12-L20)",
      "- 互链：`crafting-macro-coverage/README.md` 与 `projects/other/design.md`",
      "- 外部链接：[outside](file:///etc/hosts) 和 [item](item:489) 和 [web](https://example.com/a/b.md)",
    ].join("\n");

    const refs = extractSourceReferences(markdown, {
      vaultRoot: "/home/azurice/Files/Vault",
    });

    expect(refs).toEqual([
      {
        label: "expert-crafting-rl/README.md",
        relPath: "scopes/default/projects/icexiv/expert-crafting-rl/README.md",
        line: 1,
        character: 1,
      },
      {
        label: "README.md:12",
        relPath: "scopes/default/projects/icexiv/README.md",
        line: 12,
        character: 1,
      },
      {
        label: "crafting-macro-coverage/README.md",
        relPath: "crafting-macro-coverage/README.md",
        line: 1,
        character: 1,
      },
      {
        label: "design.md",
        relPath: "projects/other/design.md",
        line: 1,
        character: 1,
      },
    ]);

    expect(
      resolveVaultRelativeFromHref(
        "file:///home/azurice/Files/Vault/notes/spec.md#L25",
        "/home/azurice/Files/Vault",
      ),
    ).toEqual({
      label: "spec.md:25",
      relPath: "notes/spec.md",
      line: 25,
      character: 1,
    });
    expect(
      resolveVaultRelativeFromHref(
        "file:///outside/Vault/spec.md",
        "/home/azurice/Files/Vault",
      ),
    ).toBeNull();
    expect(resolveVaultRelativeFromHref("item:489", "/vault")).toBeNull();

    expect(
      parseInlineCodePathReference("expert-crafting-rl/README.md"),
    ).toEqual({
      label: "expert-crafting-rl/README.md",
      relPath: "expert-crafting-rl/README.md",
      line: 1,
      character: 1,
    });
    expect(parseInlineCodePathReference("notist check --offline")).toBeNull();

    const candidates = resolveWorkspacePathCandidates(
      "expert-crafting-rl/README.md",
      {
        activeScopePath: "scopes/default",
        activeDocRelPath: "scopes/default/projects/icexiv/README.md",
        scopePaths: ["scopes/default", "scopes/work"],
        loadedDocPaths: [
          "scopes/default/projects/icexiv/expert-crafting-rl/README.md",
        ],
      },
    );
    expect(candidates).toContain("expert-crafting-rl/README.md");
    expect(candidates).toContain("scopes/default/expert-crafting-rl/README.md");
    expect(candidates).toContain(
      "scopes/default/projects/icexiv/expert-crafting-rl/README.md",
    );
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

  test("idle polling detects async wakeup (state=working), switches to fast polling, pulls Turn 2, and pauses when hidden/closed", async () => {
    let readCount = 0;
    const readTimestamps: number[] = [];

    const snapshots = [
      // 1. Initial load: Turn 1 done
      {
        state: "done",
        messages: [
          { id: "m1", role: "user" as const, text: "帮我整理 RL 思路" },
          { id: "m2", role: "assistant" as const, text: "刚去 Tomestone 捞" },
        ],
        activeTools: [],
      },
      // 2. Idle poll discovers async wakeup: state=working with Turn 2 tool
      {
        state: "working",
        messages: [
          { id: "m1", role: "user" as const, text: "帮我整理 RL 思路" },
          { id: "m2", role: "assistant" as const, text: "刚去 Tomestone 捞" },
        ],
        activeTools: [{ name: "write_file", state: "running" }],
      },
      // 3. Fast poll gets Turn 2 final reply
      {
        state: "done",
        messages: [
          { id: "m1", role: "user" as const, text: "帮我整理 RL 思路" },
          { id: "m2", role: "assistant" as const, text: "刚去 Tomestone 捞" },
          {
            id: "m3",
            role: "assistant" as const,
            text: "已整理落盘 expert-crafting-rl/README.md",
          },
        ],
        activeTools: [],
      },
    ];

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
        mcpRegistered: true,
        mcpMatchesCurrentBridge: true,
      }),
      listSessions: async () => [
        {
          sessionId: "sess-async-1",
          botName: "Life",
          vaultRoot: "/vault/demo",
          title: "Celestite · Vault",
          createdAt: 1,
          updatedAt: 1,
        },
      ],
      createSession: async () => {
        throw new Error("unexpected");
      },
      deleteLocalSession: async () => {},
      readSession: async (sessionId) => {
        readTimestamps.push(Date.now());
        const idx = Math.min(readCount, snapshots.length - 1);
        readCount += 1;
        const snap = snapshots[idx]!;
        return {
          sessionId,
          state: snap.state,
          messages: snap.messages.map((m) => ({ ...m })),
          activeTools: snap.activeTools.map((t) => ({ ...t })),
          limited: false,
        };
      },
      sendMessage: async (sessionId) => ({ sessionId }),
      openInOrca: async () => {},
      registerMcpBridge: async () => ({
        ok: true,
        registered: true,
        toolName: "celestite",
        command: "node bridge.mjs",
        message: "Registered 'celestite' MCP bridge on Life",
      }),
      unregisterMcpBridge: async () => ({
        ok: true,
        registered: false,
        toolName: "celestite",
        command: "node bridge.mjs",
        message: "Removed",
      }),
      onTurnUpdate: () => () => {},
    };

    const ctrl = createOrcaController({
      api: () => mockApi,
      idlePollIntervalMs: 70,
      fastPollIntervalMs: 20,
      mcpNoticeAutoDismissMs: 40,
      focusSyncDebounceMs: 0,
    });

    ctrl.setVaultRoot("/vault/demo");
    ctrl.setViewActive(true);
    await ctrl.refreshStatus();

    expect(ctrl.messages()).toHaveLength(2);
    expect(ctrl.working()).toBe(false);
    const firstMsgRef = ctrl.messages()[0];

    // Wait for idle poll to detect state=working -> fast poll to receive Turn 2 reply
    await new Promise((r) => setTimeout(r, 140));
    expect(ctrl.messages()).toHaveLength(3);
    expect(ctrl.messages()[2]?.text).toContain("expert-crafting-rl/README.md");
    expect(ctrl.working()).toBe(false);
    expect(ctrl.workingSource()).toBe("idle");
    // Unchanged prefix message preserves exact object reference (zero flicker)
    expect(ctrl.messages()[0]).toBe(firstMsgRef);
    // Interval between read 2 (working) and read 3 (done) should be fast (~20ms), well below idle (70ms)
    expect(readTimestamps.length).toBeGreaterThanOrEqual(3);
    expect(readTimestamps[2]! - readTimestamps[1]!).toBeLessThan(65);

    // Closing the sidebar immediately stops background polling
    ctrl.setViewActive(false);
    const countAfterClose = readCount;
    await new Promise((r) => setTimeout(r, 120));
    expect(readCount).toBe(countAfterClose);

    // Reopening the sidebar triggers an immediate silent sync
    ctrl.ensureInitialized();
    ctrl.setViewActive(true);
    await new Promise((r) => setTimeout(r, 15));
    expect(readCount).toBeGreaterThan(countAfterClose);

    // Hiding the window pauses polling
    ctrl.setPageVisible(false);
    const countAfterHide = readCount;
    await new Promise((r) => setTimeout(r, 110));
    expect(readCount).toBe(countAfterHide);

    // Restoring visibility triggers immediate sync
    ctrl.setPageVisible(true);
    await new Promise((r) => setTimeout(r, 15));
    expect(readCount).toBeGreaterThan(countAfterHide);

    ctrl.dispose();
  });

  test("MCP notice auto-dismisses and supports manual dismiss", async () => {
    const mockApi: OrcaBridgeApi = {
      getStatus: async () => ({
        available: true,
        running: true,
        cliCommand: "orca-ide",
        bots: [{ name: "Life" }],
        defaultBot: "Life",
      }),
      openApp: async () => ({ ok: true }),
      resolveBot: async (botName) => ({
        botName,
        agent: "antigravity",
        workspace: "folder:life-1",
        mcpRegistered: true,
        mcpMatchesCurrentBridge: true,
      }),
      listSessions: async () => [],
      createSession: async () => {
        throw new Error("unused");
      },
      deleteLocalSession: async () => {},
      readSession: async (sessionId) => ({
        sessionId,
        state: "idle",
        messages: [],
        activeTools: [],
        limited: false,
      }),
      sendMessage: async (sessionId) => ({ sessionId }),
      openInOrca: async () => {},
      registerMcpBridge: async () => ({
        ok: true,
        registered: true,
        toolName: "celestite",
        command: "node bridge.mjs",
        message: "Registered 'celestite' MCP bridge on Life",
      }),
      unregisterMcpBridge: async () => ({
        ok: true,
        registered: false,
        toolName: "celestite",
        command: "node bridge.mjs",
        message: "Removed 'celestite' MCP bridge from Life",
      }),
      onTurnUpdate: () => () => {},
    };

    const ctrl = createOrcaController({
      api: () => mockApi,
      mcpNoticeAutoDismissMs: 45,
    });

    await ctrl.registerMcpBridge();
    expect(ctrl.mcpNotice()).toBe("Registered 'celestite' MCP bridge on Life");

    // Auto-dismisses after timeout
    await new Promise((r) => setTimeout(r, 70));
    expect(ctrl.mcpNotice()).toBeNull();

    // Manual dismiss clears immediately
    await ctrl.unregisterMcpBridge();
    expect(ctrl.mcpNotice()).toBe("Removed 'celestite' MCP bridge from Life");
    ctrl.dismissMcpNotice();
    expect(ctrl.mcpNotice()).toBeNull();

    ctrl.dispose();
  });

  test("reconcileChatMessages, areToolActivitiesEqual, and isNearBottom enforce zero-flicker and smart scroll boundaries", () => {
    const m1 = { id: "s:0:user", role: "user" as const, text: "Hi" };
    const m2 = {
      id: "s:1:assistant",
      role: "assistant" as const,
      text: "Turn 1",
    };
    const prev = [m1, m2];

    // Identical content returns exact previous array reference
    const same = reconcileChatMessages(prev, [
      { id: "s:9:user", role: "user", text: "Hi" },
      { id: "s:10:assistant", role: "assistant", text: "Turn 1" },
    ]);
    expect(same).toBe(prev);

    // Appended Turn 2 keeps existing references intact
    const appended = reconcileChatMessages(prev, [
      { id: "s:0:user", role: "user", text: "Hi" },
      { id: "s:1:assistant", role: "assistant", text: "Turn 1" },
      { id: "s:2:assistant", role: "assistant", text: "Turn 2" },
    ]);
    expect(appended).not.toBe(prev);
    expect(appended[0]).toBe(m1);
    expect(appended[1]).toBe(m2);
    expect(appended[2]?.text).toBe("Turn 2");

    // Sliding window (oldest dropped by --limit) still preserves surviving item reference
    const shifted = reconcileChatMessages(prev, [
      { id: "s:0:assistant", role: "assistant", text: "Turn 1" },
      { id: "s:1:assistant", role: "assistant", text: "Turn 2" },
    ]);
    expect(shifted[0]).toBe(m2);
    expect(shifted[1]?.text).toBe("Turn 2");

    expect(
      areToolActivitiesEqual(
        [{ name: "read_file", state: "running" }],
        [{ name: "read_file", state: "running" }],
      ),
    ).toBe(true);
    expect(
      areToolActivitiesEqual(
        [{ name: "read_file", state: "running" }],
        [{ name: "write_file", state: "running" }],
      ),
    ).toBe(false);

    // Smart auto-scroll boundaries
    expect(
      isNearBottom({ scrollTop: 500, scrollHeight: 1000, clientHeight: 500 }),
    ).toBe(true);
    expect(
      isNearBottom({ scrollTop: 460, scrollHeight: 1000, clientHeight: 500 }),
    ).toBe(true);
    expect(
      isNearBottom({ scrollTop: 452, scrollHeight: 1000, clientHeight: 500 }),
    ).toBe(true);
    expect(
      isNearBottom({ scrollTop: 451, scrollHeight: 1000, clientHeight: 500 }),
    ).toBe(false);
    expect(
      isNearBottom({ scrollTop: 0, scrollHeight: 300, clientHeight: 500 }),
    ).toBe(true);
  });
});
