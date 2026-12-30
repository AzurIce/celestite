import { describe, expect, test } from "bun:test";
import { EditorSelection, EditorState } from "@codemirror/state";
import type { OrcaTurnUpdateEvent } from "@shared/orca";
import {
  buildAttachedImagesBlock,
  buildPushContextHeader,
  composeOutgoingMessage,
  consumeOneShotChipsAfterSend,
  createChipsFromEditor,
  deriveAttachmentPreviewUrl,
  extractSourceReferences,
  filterAndSortBotChats,
  formatElapsedDuration,
  parseInlineCodePathReference,
  parseUserMessagePayload,
  resolvePushContextForSend,
  resolveVaultRelativeFromHref,
  resolveWorkspacePathCandidates,
  splitPushContextPrefix,
  stripProtocolFromPreview,
  truncateSelectionText,
  withChipDirtyState,
} from "./contextBuilder";
import {
  areToolActivitiesEqual,
  buildBotFilterOptions,
  canonicalizeUserMessageForMatch,
  createOrcaController,
  doUserMessagesMatchForReconciliation,
  filterAndSortAllBotChats,
  isNearBottom,
  isWorkingWorkState,
  matchWorkersForChat,
  reconcileChatMessages,
  resolveCreateTargetBot,
  resolveOrcaConnectionState,
  shouldSendOnComposerKeyDown,
  type OrcaBridgeApi,
} from "./controller";
import {
  activeEditorSnapshot,
  buildActiveEditorSnapshot,
  clearActiveEditorSnapshotIfDoc,
  extractSelectionRanges,
  syncActiveEditorSnapshotMeta,
  updateActiveEditorSnapshot,
} from "./editorSnapshot";
import { parseMarkdownBlocks } from "./markdown";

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
          command: "bun bridge.mjs",
          message: "Connected",
        };
      },
      unregisterMcpBridge: async () => {
        registered = false;
        return {
          ok: true,
          registered: false,
          toolName: "celestite",
          command: "bun bridge.mjs",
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
        command: "bun bridge.mjs",
        message: "Registered 'celestite' MCP bridge on Life",
      }),
      unregisterMcpBridge: async () => ({
        ok: true,
        registered: false,
        toolName: "celestite",
        command: "bun bridge.mjs",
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
        command: "bun bridge.mjs",
        message: "Registered 'celestite' MCP bridge on Life",
      }),
      unregisterMcpBridge: async () => ({
        ok: true,
        registered: false,
        toolName: "celestite",
        command: "bun bridge.mjs",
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

  test("image attachment protocol, user bubble payload stripping, chat search, elapsed timer, and Markdown tables", () => {
    const imgBlock = buildAttachedImagesBlock([
      { path: "/home/user/.config/celestite/orca-attachments/1700-abcd.png" },
      { path: "/tmp/external.jpg" },
    ]);
    expect(imgBlock).toContain("[Attached Images]");
    expect(imgBlock).toContain("read_file");

    const ctxHeader = buildPushContextHeader({
      vaultRoot: "/vault",
      chips: [
        {
          id: "file:a.md",
          kind: "file",
          label: "a.md",
          relPath: "a.md",
          language: "markdown",
          dirty: false,
        },
      ],
    });

    const composed = composeOutgoingMessage(
      "Look at this screenshot",
      ctxHeader,
      imgBlock,
    );
    const parsed = parseUserMessagePayload(composed);
    expect(parsed.contextBadge).toBe("a.md");
    expect(parsed.attachedImages).toHaveLength(2);
    expect(parsed.attachedImages[0]).toEqual({
      path: "/home/user/.config/celestite/orca-attachments/1700-abcd.png",
      filename: "1700-abcd.png",
      previewUrl: "celestite-file://orca-attachment/1700-abcd.png",
    });
    expect(parsed.attachedImages[1]?.previewUrl).toBeNull();
    expect(parsed.body).toBe("Look at this screenshot");
    expect(stripProtocolFromPreview(composed)).toBe("Look at this screenshot");

    // Image-only message & single-line [Attached Image: ...] format
    const imageOnly = parseUserMessagePayload(
      "[Attached Image: /data/orca-attachments/99-beef.webp]\n",
    );
    expect(imageOnly.attachedImages).toHaveLength(1);
    expect(imageOnly.attachedImages[0]?.previewUrl).toBe(
      "celestite-file://orca-attachment/99-beef.webp",
    );
    expect(imageOnly.body).toBe("");
    expect(
      deriveAttachmentPreviewUrl("/opt/orca-attachments/123-abc.gif"),
    ).toBe("celestite-file://orca-attachment/123-abc.gif");

    // Chat search & sorting
    const chats = [
      {
        id: "c1",
        title: "Vault & notist",
        lastActivityAt: 100,
        lastSaid: "updated math renderer",
        home: false,
        closed: false,
      },
      {
        id: "c2",
        title: "Home Chat",
        lastActivityAt: 300,
        lastSaid: "welcome",
        home: true,
        closed: false,
      },
      {
        id: "c3",
        title: "Tomestone RL",
        lastActivityAt: 200,
        lastSaid: "recipe solver ready",
        home: false,
        closed: false,
      },
    ];
    expect(filterAndSortBotChats(chats, "").map((c) => c.id)).toEqual([
      "c2",
      "c3",
      "c1",
    ]);
    expect(filterAndSortBotChats(chats, "notist").map((c) => c.id)).toEqual([
      "c1",
    ]);
    expect(filterAndSortBotChats(chats, "home").map((c) => c.id)).toEqual([
      "c2",
    ]);
    expect(filterAndSortBotChats(chats, "solver").map((c) => c.id)).toEqual([
      "c3",
    ]);

    // Elapsed duration formatting
    expect(formatElapsedDuration(0)).toBe("0s");
    expect(formatElapsedDuration(14_400)).toBe("14s");
    expect(formatElapsedDuration(68_000)).toBe("1m 08s");
    expect(formatElapsedDuration(3_900_000)).toBe("1h 05m");

    // Markdown parser tables, quotes, hr, code
    const blocks = parseMarkdownBlocks(
      [
        "## Summary",
        "",
        "| Name | Status |",
        "| :--- | ---: |",
        "| A | Done |",
        "",
        "> Quoted note",
        "",
        "---",
        "",
        "```ts",
        "const x = 1;",
        "```",
      ].join("\n"),
    );
    expect(blocks.map((b) => b.kind)).toEqual([
      "heading",
      "table",
      "blockquote",
      "hr",
      "code",
    ]);
    const tableBlock = blocks[1];
    expect(tableBlock?.kind === "table" && tableBlock.alignments).toEqual([
      "left",
      "right",
    ]);
  });

  test("smart context lifecycle: one-shot selection/images, Pin retention, same-session dedupe, and arbitrary bot chat selection", async () => {
    const sentCalls: Array<{
      sessionId: string;
      text: string;
      ensureOpen?: boolean;
    }> = [];
    const savedLastSelected: Array<{
      botName: string;
      vaultRoot: string;
      sessionId: string | null;
    }> = [];

    const mockApi: OrcaBridgeApi = {
      getStatus: async () => ({
        available: true,
        running: true,
        cliCommand: "orca-ide",
        bots: [{ name: "Life", agent: "antigravity" }],
        defaultBot: "Life",
      }),
      resolveBot: async (botName) => ({
        botName,
        agent: "antigravity",
        workspace: "folder:life-1",
        mcpRegistered: true,
        mcpMatchesCurrentBridge: true,
      }),
      listSessions: async () => [],
      listBotChats: async () => [
        {
          id: "existing-home",
          title: "Home Chat",
          lastActivityAt: 1000,
          home: true,
          closed: false,
        },
        {
          id: "existing-vault",
          title: "Vault & notist",
          lastActivityAt: 2000,
          home: false,
          closed: false,
        },
      ],
      getLastSelectedSession: async () => "existing-home",
      setLastSelectedSession: async (botName, vaultRoot, sessionId) => {
        savedLastSelected.push({ botName, vaultRoot, sessionId });
      },
      createSession: async () => {
        throw new Error("should not auto-create when existing chat selected");
      },
      deleteLocalSession: async () => {},
      readSession: async (sessionId) => ({
        sessionId,
        state: "idle",
        messages: [],
        activeTools: [],
        limited: false,
      }),
      sendMessage: async (sessionId, text, options) => {
        sentCalls.push({ sessionId, text, ensureOpen: options?.ensureOpen });
        return { sessionId, requestId: "req-smart", state: "working" };
      },
      openInOrca: async () => {},
      saveAttachment: async (input) => ({
        id: "att-1",
        path: "/tmp/orca-attachments/1-abc.png",
        filename: "1-abc.png",
        mime: input.mime || "image/png",
        size: input.bytes.byteLength,
        previewUrl: "celestite-file://orca-attachment/1-abc.png",
      }),
      registerMcpBridge: async () => ({
        ok: true,
        registered: true,
        toolName: "celestite",
        command: "bun bridge.mjs",
      }),
      unregisterMcpBridge: async () => ({
        ok: true,
        registered: false,
        toolName: "celestite",
        command: "bun bridge.mjs",
      }),
      onTurnUpdate: () => () => {},
    };

    const ctrl = createOrcaController({ api: () => mockApi });
    ctrl.setVaultRoot("/vault/main");
    await ctrl.refreshStatus();

    // Auto-selected remembered session from listBotChats
    expect(ctrl.activeSessionId()).toBe("existing-home");
    expect(ctrl.botChats()).toHaveLength(2);

    // 1. Live editor selection auto-syncs WITHOUT stealing focus
    const initialFocusTick = ctrl.focusInputTick();
    const selSnapshot = {
      docId: "d1",
      relPath: "notes/arch.md",
      language: "markdown",
      dirty: false,
      readOnly: false,
      cursor: { line: 12, column: 1 },
      selections: [
        {
          startLine: 10,
          startColumn: 1,
          endLine: 12,
          endColumn: 5,
          text: "selected block",
          isEmpty: false,
        },
      ],
      totalLines: 50,
      updatedAt: 1,
    };
    ctrl.syncFromActiveEditor(selSnapshot);
    expect(ctrl.focusInputTick()).toBe(initialFocusTick);
    expect(ctrl.chips().some((c) => c.kind === "selection")).toBe(true);

    // Attach an image too
    const savedAtt = await ctrl.addImageAttachment({
      mime: "image/png",
      bytes: new Uint8Array([1, 2, 3]),
    });
    expect(savedAtt?.filename).toBe("1-abc.png");
    expect(ctrl.attachments()).toHaveLength(1);

    // Send turn 1: wakes existing chat (ensureOpen: true), includes context + image, then consumes BOTH
    ctrl.setDraft("Explain this block");
    expect(await ctrl.sendMessage()).toBe(true);
    expect(sentCalls[0]?.sessionId).toBe("existing-home");
    expect(sentCalls[0]?.ensureOpen).toBe(true);
    expect(sentCalls[0]?.text).toContain("[Celestite Context]");
    expect(sentCalls[0]?.text).toContain("selected block");
    expect(sentCalls[0]?.text).toContain("[Attached Images]");
    expect(ctrl.attachments()).toHaveLength(0);
    expect(ctrl.chips().some((c) => c.kind === "selection")).toBe(false);

    // 2. Same-session dedupe: collapse selection -> auto-file chip for unchanged notes/arch.md
    ctrl.syncFromActiveEditor({ ...selSnapshot, selections: [] });
    expect(ctrl.chips()).toHaveLength(1);
    expect(ctrl.chips()[0]?.kind).toBe("file");
    expect(ctrl.isAutoFileChipDeduped()).toBe(true);

    // Send turn 2 on same unchanged file -> skips [Celestite Context] header!
    ctrl.setDraft("Follow up question");
    expect(await ctrl.sendMessage()).toBe(true);
    expect(sentCalls[1]?.ensureOpen).toBeUndefined();
    expect(sentCalls[1]?.text).toBe("Follow up question");

    // 3. Changing dirty state re-sends context
    ctrl.syncFromActiveEditor({
      ...selSnapshot,
      dirty: true,
      selections: [],
    });
    expect(ctrl.isAutoFileChipDeduped()).toBe(false);
    ctrl.setDraft("Check unsaved edit");
    expect(await ctrl.sendMessage()).toBe(true);
    expect(sentCalls[2]?.text).toContain("dirty: true");

    // 4. Pinning a chip retains it across sends and tab switches
    const fileChipId = ctrl.chips()[0]!.id;
    ctrl.togglePinChip(fileChipId);
    expect(ctrl.chips()[0]?.pinned).toBe(true);
    // Switching editor to another file does not remove pinned chip
    ctrl.syncFromActiveEditor({
      ...selSnapshot,
      docId: "d2",
      relPath: "notes/other.md",
      selections: [],
    });
    expect(ctrl.chips().some((c) => c.id === fileChipId && c.pinned)).toBe(
      true,
    );
    ctrl.setDraft("Still about arch.md");
    expect(await ctrl.sendMessage()).toBe(true);
    expect(sentCalls[3]?.text).toContain("active_file: notes/arch.md");
    expect(ctrl.chips().some((c) => c.id === fileChipId && c.pinned)).toBe(
      true,
    );

    // 5. Switching to another bot chat persists lastSelected and sends context fresh for new session
    await ctrl.selectSession("existing-vault");
    expect(savedLastSelected[0]?.sessionId).toBe("existing-vault");
    ctrl.setDraft("Hello new chat");
    expect(await ctrl.sendMessage()).toBe(true);
    expect(sentCalls[4]?.sessionId).toBe("existing-vault");
    expect(sentCalls[4]?.ensureOpen).toBe(true);

    // Direct pure helper check for resolvePushContextForSend & consumeOneShotChipsAfterSend
    const resDedup = resolvePushContextForSend({
      vaultRoot: "/v",
      activeScope: "",
      chips: [
        {
          id: "auto-file:a.md",
          kind: "file",
          label: "a.md",
          relPath: "a.md",
          language: "markdown",
          dirty: false,
          autoSynced: true,
        },
      ],
      lastSentFileContext: {
        vaultRoot: "/v",
        activeScope: "",
        targetPath: "a.md",
        dirty: false,
      },
    });
    expect(resDedup.deduped).toBe(true);
    expect(resDedup.header).toBe("");

    const remaining = consumeOneShotChipsAfterSend([
      {
        id: "sel:1",
        kind: "selection",
        label: "a.md L1",
        relPath: "a.md",
        language: null,
        dirty: false,
        startLine: 1,
        endLine: 1,
        text: "x",
        charCount: 1,
      },
      {
        id: "sel:pinned",
        kind: "selection",
        label: "b.md L2",
        relPath: "b.md",
        language: null,
        dirty: false,
        startLine: 2,
        endLine: 2,
        text: "y",
        charCount: 1,
        pinned: true,
      },
      {
        id: "auto-file:a.md",
        kind: "file",
        label: "a.md",
        relPath: "a.md",
        language: null,
        dirty: false,
        autoSynced: true,
      },
      {
        id: "diag:active",
        kind: "diagnostics",
        label: "1 err",
        errors: 1,
        warnings: 0,
      },
    ]);
    expect(remaining.map((c) => c.id)).toEqual([
      "sel:pinned",
      "auto-file:a.md",
    ]);

    ctrl.dispose();
  });

  test("optimistic reconciliation absorbs context-chip message across virtual/host vault rewrite, CRLF, attachments, duplicate WS/SSE events, and repeat turns without duplicate You bubbles", async () => {
    let emitTurn: ((ev: OrcaTurnUpdateEvent) => void) | null = null;
    const sentPayloads: string[] = [];

    const priorUser = {
      id: "sess:1:user",
      role: "user" as const,
      text: "先帮我解释一下 1.2 节",
      turnIndex: 1,
    };
    const priorAssistant = {
      id: "sess:2:assistant",
      role: "assistant" as const,
      text: "已整理好 1.2 节公式。",
      turnIndex: 1,
    };

    const mockApi: OrcaBridgeApi = {
      getStatus: async () => ({
        available: true,
        running: true,
        cliCommand: "orca-ide",
        bots: [{ name: "Life", agent: "antigravity" }],
        defaultBot: "Life",
      }),
      resolveBot: async (botName) => ({
        botName,
        agent: "antigravity",
        workspace: "folder:life-1",
        mcpRegistered: true,
        mcpMatchesCurrentBridge: true,
      }),
      listSessions: async () => [
        {
          sessionId: "sess-dup-repro",
          botName: "Life",
          vaultRoot: "/vault",
          title: "Celestite · Vault",
          createdAt: 1,
          updatedAt: 1,
        },
      ],
      createSession: async () => {
        throw new Error("unexpected createSession");
      },
      deleteLocalSession: async () => {},
      readSession: async (sessionId) => ({
        sessionId,
        state: "idle",
        messages: [priorUser, priorAssistant],
        activeTools: [],
        limited: false,
      }),
      sendMessage: async (sessionId, text) => {
        sentPayloads.push(text);
        return { sessionId, requestId: "req-repro-1", state: "working" };
      },
      openInOrca: async () => {},
      registerMcpBridge: async () => ({
        ok: true,
        registered: true,
        toolName: "celestite",
        command: "bun bridge.mjs",
      }),
      unregisterMcpBridge: async () => ({
        ok: true,
        registered: false,
        toolName: "celestite",
        command: "bun bridge.mjs",
      }),
      onTurnUpdate: (listener) => {
        emitTurn = listener;
        return () => {
          emitTurn = null;
        };
      },
    };

    const ctrl = createOrcaController({ api: () => mockApi });
    ctrl.setVaultRoot("/vault");
    await ctrl.refreshStatus();
    expect(ctrl.messages()).toHaveLength(2);

    // Real reproduction: selection chip with leading blank lines, math block & backslashes
    const selectionText = [
      "",
      "",
      "$$",
      'P_"req" &= floor("Difficulty" dot.c "DifficultyFactor" / 100) \\',
      'Q_"max" &= floor("Quality" dot.c "QualityFactor" / 100) \\',
      'D_"max" &= floor("Durability" dot.c "DurabilityFactor" / 100)',
      "$$",
      "",
      "（宇宙探索等等级同步配方按当前职业等级动态查 `rLvl`，模板基准耐久固定 `80`。）",
    ].join("\n");

    ctrl.syncFromActiveEditor({
      docId: "readme-1",
      relPath: "scopes/default/projects/icexiv/expert-crafting-rl/README.md",
      language: "notist_markdown",
      dirty: false,
      readOnly: false,
      cursor: { line: 65, column: 291 },
      selections: [
        {
          startLine: 65,
          startColumn: 1,
          endLine: 73,
          endColumn: 42,
          text: selectionText,
          isEmpty: false,
        },
      ],
      totalLines: 200,
      updatedAt: 10,
    });

    const userQuestion =
      "然后你这块我还是没有感受到这个“再乘三项百分比微调因子”它是 Recipe 的属性还是 RecipeLevelTable 的？不能 pele 花个图什么的么？";
    ctrl.setDraft(userQuestion);
    expect(await ctrl.sendMessage({ activeScope: "scopes/default" })).toBe(
      true,
    );
    expect(sentPayloads).toHaveLength(1);
    expect(sentPayloads[0]).toContain("vault: /vault (scope: scopes/default)");
    // Optimistic bubble inserted immediately
    expect(ctrl.messages()).toHaveLength(3);
    expect(ctrl.messages()[2]?.id).toMatch(/^local-/);

    // Poll 1 before Orca persists the user message -> optimistic bubble is preserved
    emitTurn?.({
      sessionId: "sess-dup-repro",
      phase: "working",
      state: "working",
      messages: [priorUser, priorAssistant],
    });
    expect(ctrl.messages()).toHaveLength(3);
    expect(ctrl.messages()[2]?.id).toMatch(/^local-/);

    // Poll 2 after Orca persists with host realpath rewritten by remote server + CRLF variation
    const serverRewrittenText = sentPayloads[0]!
      .replace(
        "vault: /vault (scope: scopes/default)",
        "vault: /home/azurice/Files/Vault (scope: scopes/default)",
      )
      .replace(/\n/g, "\r\n");

    expect(
      doUserMessagesMatchForReconciliation(
        sentPayloads[0]!,
        serverRewrittenText,
      ),
    ).toBe(true);

    const serverUserMsg = {
      id: "sess:39:user",
      role: "user" as const,
      text: serverRewrittenText,
      turnIndex: 2,
    };
    const workingEvent: OrcaTurnUpdateEvent = {
      sessionId: "sess-dup-repro",
      phase: "working",
      state: "working",
      messages: [priorUser, priorAssistant, serverUserMsg],
      activeTools: [{ name: "edit_file", state: "running" }],
    };

    emitTurn?.(workingEvent);
    // Must absorb optimistic bubble — NEVER show two identical You bubbles!
    expect(ctrl.messages()).toHaveLength(3);
    expect(ctrl.messages()[2]?.id).toBe("sess:39:user");
    expect(
      ctrl.messages().filter((m) => m.text.includes(userQuestion)),
    ).toHaveLength(1);

    // Duplicate WS / SSE delivery of the exact same turn-update event must stay idempotent
    const refAfterPoll = ctrl.messages();
    emitTurn?.(workingEvent);
    emitTurn?.({
      ...workingEvent,
      messages: workingEvent.messages!.map((m) => ({ ...m })),
    });
    expect(ctrl.messages()).toBe(refAfterPoll);
    expect(ctrl.messages()).toHaveLength(3);

    // Turn finishes with assistant reply
    const finalAssistant = {
      id: "sess:45:assistant",
      role: "assistant" as const,
      text: "加好了！在 1.2 节开头直接放了一张 Pele 流程图。",
      turnIndex: 2,
    };
    emitTurn?.({
      sessionId: "sess-dup-repro",
      phase: "done",
      state: "idle",
      messages: [priorUser, priorAssistant, serverUserMsg, finalAssistant],
    });
    expect(ctrl.messages()).toHaveLength(4);
    expect(
      ctrl.messages().filter((m) => m.text.includes(userQuestion)),
    ).toHaveLength(1);

    // Legitimate repeated identical short message ("继续") & queued follow-up
    ctrl.setFollowActiveFile(false);
    ctrl.clearChips();
    ctrl.setDraft("继续");
    expect(await ctrl.sendMessage()).toBe(true);
    ctrl.setDraft("继续");
    expect(await ctrl.sendMessage({ now: true })).toBe(true);
    expect(ctrl.messages()).toHaveLength(6);

    // Only the first "继续" persisted so far -> keep second optimistic bubble
    const cont1 = {
      id: "sess:46:user",
      role: "user" as const,
      text: "继续",
      turnIndex: 3,
    };
    emitTurn?.({
      sessionId: "sess-dup-repro",
      phase: "working",
      state: "working",
      messages: [
        priorUser,
        priorAssistant,
        serverUserMsg,
        finalAssistant,
        cont1,
      ],
    });
    expect(ctrl.messages()).toHaveLength(6);
    expect(ctrl.messages()[4]?.id).toBe("sess:46:user");
    expect(ctrl.messages()[5]?.id).toMatch(/^local-/);

    // Both "继续" persisted -> both optimistic bubbles absorbed cleanly
    const cont2 = {
      id: "sess:47:user",
      role: "user" as const,
      text: "继续",
      turnIndex: 4,
    };
    emitTurn?.({
      sessionId: "sess-dup-repro",
      phase: "working",
      state: "working",
      messages: [
        priorUser,
        priorAssistant,
        serverUserMsg,
        finalAssistant,
        cont1,
        cont2,
      ],
    });
    expect(ctrl.messages()).toHaveLength(6);
    expect(ctrl.messages()[5]?.id).toBe("sess:47:user");

    // Verify canonicalizer also handles attachment directory differences & vault paths with spaces
    const attOpt = [
      "[Celestite Context]",
      "vault: /vault (scope: my notes)",
      "active_file: a.md (dirty: false)",
      "(Use `celestite_*` MCP tools to inspect unsaved buffers, LSP symbols/references, or Notist AST/IR.)",
      "",
      "[Attached Images]",
      "- /client/orca-attachments/1700-abcd.png",
      "(Please inspect attached image file(s) with read_file.)",
      "",
      "看下这张图",
    ].join("\n");
    const attSrv = [
      "[Celestite Context]",
      "vault: /Users/me/My Vault (scope: my notes)",
      "active_file: a.md (dirty: false)",
      "(Use `celestite_*` MCP tools to inspect unsaved buffers, LSP symbols/references, or Notist AST/IR.)",
      "",
      "[Attached Images]",
      "- /home/azurice/.config/celestite/orca-attachments/1700-abcd.png",
      "(Please inspect attached image file(s) with read_file.)",
      "",
      "看下这张图  ",
    ].join("\r\n");
    expect(canonicalizeUserMessageForMatch(attOpt)).toBe(
      canonicalizeUserMessageForMatch(attSrv),
    );

    ctrl.dispose();
  });

  test("IME Enter guard and in-flight send lock prevent accidental or double-click duplicate sends", async () => {
    // 1. Composer Enter key guard (IME composing, post-compositionend race, keyCode 229, repeat, Shift+Enter)
    const baseKey = {
      key: "Enter",
      shiftKey: false,
      altKey: false,
      isComposing: false,
      repeat: false,
      keyCode: 13,
    };
    expect(shouldSendOnComposerKeyDown(baseKey, false)).toBe(true);
    expect(
      shouldSendOnComposerKeyDown({ ...baseKey, isComposing: true }, false),
    ).toBe(false);
    expect(shouldSendOnComposerKeyDown(baseKey, true)).toBe(false);
    expect(
      shouldSendOnComposerKeyDown({ ...baseKey, keyCode: 229 }, false),
    ).toBe(false);
    expect(
      shouldSendOnComposerKeyDown({ ...baseKey, repeat: true }, false),
    ).toBe(false);
    expect(
      shouldSendOnComposerKeyDown({ ...baseKey, shiftKey: true }, false),
    ).toBe(false);
    expect(
      shouldSendOnComposerKeyDown({ ...baseKey, altKey: true }, false),
    ).toBe(false);
    expect(
      shouldSendOnComposerKeyDown({ ...baseKey, key: "a", keyCode: 65 }, false),
    ).toBe(false);

    // 2. Concurrent double-submit while createSession / sendMessage is in-flight
    let createCalls = 0;
    const sentCalls: string[] = [];
    let releaseCreate!: () => void;
    let releaseSend!: () => void;

    const mockApi: OrcaBridgeApi = {
      getStatus: async () => ({
        available: true,
        running: true,
        cliCommand: "orca-ide",
        bots: [{ name: "Life" }],
        defaultBot: "Life",
      }),
      resolveBot: async (botName) => ({
        botName,
        agent: "antigravity",
        workspace: "folder:life-1",
        mcpRegistered: true,
        mcpMatchesCurrentBridge: true,
      }),
      listSessions: async () => [],
      createSession: async (botName, vaultRoot) => {
        createCalls += 1;
        await new Promise<void>((resolve) => {
          releaseCreate = resolve;
        });
        return {
          sessionId: "sess-lock-1",
          botName,
          vaultRoot,
          title: "New",
          createdAt: 1,
          updatedAt: 1,
        };
      },
      deleteLocalSession: async () => {},
      readSession: async (sessionId) => ({
        sessionId,
        state: "idle",
        messages: [],
        activeTools: [],
        limited: false,
      }),
      sendMessage: async (sessionId, text) => {
        sentCalls.push(text);
        await new Promise<void>((resolve) => {
          releaseSend = resolve;
        });
        return { sessionId, requestId: "req-lock-1", state: "working" };
      },
      openInOrca: async () => {},
      registerMcpBridge: async () => ({
        ok: true,
        registered: true,
        toolName: "celestite",
        command: "bun bridge.mjs",
      }),
      unregisterMcpBridge: async () => ({
        ok: true,
        registered: false,
        toolName: "celestite",
        command: "bun bridge.mjs",
      }),
      onTurnUpdate: () => () => {},
    };

    const ctrl = createOrcaController({ api: () => mockApi });
    ctrl.setVaultRoot("/vault");
    await ctrl.refreshStatus();

    ctrl.setDraft("只发一次");
    const firstSend = ctrl.sendMessage();
    expect(ctrl.sending()).toBe(true);
    // Rapid second click / Enter while createSession is still awaiting
    const secondSend = ctrl.sendMessage();
    expect(await secondSend).toBe(false);

    releaseCreate();
    // Wait a microtask so sendMessage reaches api.sendMessage
    await new Promise((r) => setTimeout(r, 10));
    expect(ctrl.sending()).toBe(true);
    // Rapid third submit while api.sendMessage is still awaiting
    ctrl.setDraft("重复点击");
    expect(await ctrl.sendMessage()).toBe(false);

    releaseSend();
    expect(await firstSend).toBe(true);
    expect(ctrl.sending()).toBe(false);
    expect(createCalls).toBe(1);
    expect(sentCalls).toEqual(["只发一次"]);
    expect(ctrl.messages()).toHaveLength(1);

    ctrl.dispose();
  });

  test("matchWorkersForChat and filterAndSortAllBotChats match accurately by source.title, isHome, and state", () => {
    const now = 1_800_000_000_000;
    const items = [
      {
        id: "w1",
        botName: "Life",
        title: "Active refactor",
        state: "working",
        workspace: "celestite-orca-pins",
        startedAt: now - 45_000,
        source: { source: "app", title: "Vault & notist" },
      },
      {
        id: "w2",
        botName: "Life",
        title: "Just finished",
        state: "completed",
        workspace: "main",
        startedAt: now - 120_000,
        source: { source: "app", title: "Vault & notist" },
      },
      {
        id: "w3",
        botName: "Life",
        title: "Old finished",
        state: "completed",
        workspace: "main",
        startedAt: now - 20 * 60_000,
        source: { source: "app", title: "Vault & notist" },
      },
      {
        id: "w4",
        botName: "Life",
        title: "Other chat worker",
        state: "running",
        workspace: "other",
        startedAt: now - 10_000,
        source: { source: "app", title: "craft-helper" },
      },
      {
        id: "w5",
        botName: "Life",
        title: "Home task",
        state: "working",
        startedAt: now - 30_000,
        source: { source: "home" },
      },
    ];

    expect(isWorkingWorkState("working")).toBe(true);
    expect(isWorkingWorkState("running")).toBe(true);
    expect(isWorkingWorkState("completed")).toBe(false);
    expect(isWorkingWorkState("failed")).toBe(false);

    const matchedVault = matchWorkersForChat(items, {
      chatTitle: "Vault & notist",
      isHome: false,
      nowMs: now,
      recentWindowMs: 5 * 60_000,
    });
    expect(matchedVault.active.map((w) => w.id)).toEqual(["w1"]);
    expect(matchedVault.recent.map((w) => w.id)).toEqual(["w2"]);

    const matchedHome = matchWorkersForChat(items, {
      chatTitle: "Home",
      isHome: true,
      nowMs: now,
    });
    expect(matchedHome.active.map((w) => w.id)).toEqual(["w5"]);

    const filtered = filterAndSortAllBotChats(
      [
        {
          botName: "Life",
          sessionId: "s1",
          title: "Vault & notist",
          updatedAt: 200,
          isHome: false,
          isWorking: false,
        },
        {
          botName: "运营",
          sessionId: "s2",
          title: "首发视频",
          updatedAt: 300,
          isHome: false,
          isWorking: true,
        },
      ],
      "运营",
    );
    expect(filtered.map((c) => c.sessionId)).toEqual(["s2"]);
  });

  test("Bot filter pills filter allBotChats, combine with query, and link create target bot", () => {
    const chats = [
      {
        botName: "Life",
        sessionId: "l1",
        title: "Vault & notist",
        updatedAt: 500,
        isHome: false,
        isWorking: false,
      },
      {
        botName: "ranim",
        sessionId: "r1",
        title: "Home",
        updatedAt: 400,
        isHome: true,
        isWorking: false,
      },
      {
        botName: "ranim",
        sessionId: "r2",
        title: "拓扑与渲染架构",
        updatedAt: 600,
        isHome: false,
        isWorking: true,
      },
      {
        botName: "icexiv",
        sessionId: "i1",
        title: "market-analyze",
        updatedAt: 300,
        isHome: false,
        isWorking: false,
      },
      {
        botName: "ranim",
        sessionId: "r-closed",
        title: "Archived",
        updatedAt: 900,
        isHome: false,
        isWorking: false,
        closed: true,
      },
    ];

    // Selecting "全部" (null) returns all open chats across bots
    expect(
      filterAndSortAllBotChats(chats, "", null).map((c) => c.sessionId),
    ).toEqual(["r2", "l1", "r1", "i1"]);

    // Selecting a concrete bot immediately filters to only that bot's open chats
    expect(
      filterAndSortAllBotChats(chats, "", "ranim").map((c) => c.sessionId),
    ).toEqual(["r2", "r1"]);

    // Bot filter composes cleanly with search query
    expect(
      filterAndSortAllBotChats(chats, "渲染", "ranim").map((c) => c.sessionId),
    ).toEqual(["r2"]);
    expect(
      filterAndSortAllBotChats(chats, "Vault", "ranim").map((c) => c.sessionId),
    ).toEqual([]);

    // buildBotFilterOptions preserves bot order and appends extra bots from open chats
    const botList = buildBotFilterOptions(
      [{ name: "Life" }, { name: "ranim" }],
      chats,
    );
    expect(botList).toEqual(["Life", "ranim", "icexiv"]);

    // Target create bot auto-links to active filterBot when selected
    expect(
      resolveCreateTargetBot({
        filterBot: "ranim",
        manualBot: "Life",
        availableBots: botList,
        defaultBot: "Life",
      }),
    ).toBe("ranim");

    // When "全部" (null), uses manualBot if valid, otherwise defaultBot, otherwise first available bot
    expect(
      resolveCreateTargetBot({
        filterBot: null,
        manualBot: "icexiv",
        availableBots: botList,
        defaultBot: "Life",
      }),
    ).toBe("icexiv");
    expect(
      resolveCreateTargetBot({
        filterBot: null,
        manualBot: "removed-bot",
        availableBots: botList,
        defaultBot: "Life",
      }),
    ).toBe("Life");
    expect(
      resolveCreateTargetBot({
        filterBot: null,
        manualBot: "",
        availableBots: ["ranim", "icexiv"],
        defaultBot: "Life",
      }),
    ).toBe("ranim");
  });

  test("multi-bot pinned chats switching, unpin without deleting, working pulse dots, and worker completion auto-sync", async () => {
    let pinnedState = {
      vaultRoot: "/vault/test",
      pinnedChats: [
        {
          botName: "Life",
          sessionId: "sess-life-1",
          title: "Vault & notist",
          addedAt: 1000,
        },
        {
          botName: "运营",
          sessionId: "sess-ops-1",
          title: "首发视频",
          addedAt: 2000,
        },
      ],
      activeChat: { botName: "Life", sessionId: "sess-life-1" } as {
        botName: string;
        sessionId: string;
      } | null,
    };

    let workerRunning = true;
    const readCounts = new Map<string, number>();
    let deleteLocalCalls = 0;

    const mockApi: OrcaBridgeApi = {
      getStatus: async () => ({
        available: true,
        running: true,
        cliCommand: "orca-ide",
        bots: [{ name: "Life" }, { name: "运营" }],
        defaultBot: "Life",
      }),
      resolveBot: async (botName) => ({
        botName,
        agent: "antigravity",
        workspace: `folder:${botName}`,
        mcpRegistered: true,
        mcpMatchesCurrentBridge: true,
      }),
      listSessions: async () => [],
      listAllBotChats: async () => [
        {
          botName: "Life",
          sessionId: "sess-life-1",
          title: "Vault & notist",
          updatedAt: 5000,
          isHome: false,
          isWorking: false,
        },
        {
          botName: "运营",
          sessionId: "sess-ops-1",
          title: "首发视频",
          updatedAt: 4000,
          isHome: false,
          isWorking: false,
        },
      ],
      listPinnedChats: async () => ({
        ...pinnedState,
        pinnedChats: [...pinnedState.pinnedChats],
      }),
      addPinnedChat: async (_root, input) => {
        pinnedState = {
          ...pinnedState,
          pinnedChats: [
            ...pinnedState.pinnedChats,
            {
              botName: input.botName,
              sessionId: input.sessionId,
              title: input.title,
              addedAt: Date.now(),
            },
          ],
          activeChat:
            input.activate !== false
              ? { botName: input.botName, sessionId: input.sessionId }
              : pinnedState.activeChat,
        };
        return {
          ...pinnedState,
          pinnedChats: [...pinnedState.pinnedChats],
        };
      },
      removePinnedChat: async (_root, botName, sessionId) => {
        const next = pinnedState.pinnedChats.filter(
          (p) => !(p.botName === botName && p.sessionId === sessionId),
        );
        pinnedState = {
          ...pinnedState,
          pinnedChats: next,
          activeChat:
            pinnedState.activeChat?.botName === botName &&
            pinnedState.activeChat?.sessionId === sessionId
              ? next[0]
                ? { botName: next[0].botName, sessionId: next[0].sessionId }
                : null
              : pinnedState.activeChat,
        };
        return {
          ...pinnedState,
          pinnedChats: [...pinnedState.pinnedChats],
        };
      },
      setActivePinnedChat: async (_root, activeChat) => {
        pinnedState = { ...pinnedState, activeChat };
        return {
          ...pinnedState,
          pinnedChats: [...pinnedState.pinnedChats],
        };
      },
      listBotWork: async (botName) =>
        botName === "Life"
          ? [
              {
                id: "worker-1",
                botName: "Life",
                title: "Refactor pinned bar",
                state: workerRunning ? "working" : "completed",
                workspace: "celestite-orca-pins",
                startedAt: Date.now() - 30_000,
                source: { source: "app", title: "Vault & notist" },
              },
            ]
          : [],
      createSession: async (botName, vaultRoot, title) => ({
        sessionId: "sess-created-1",
        botName,
        vaultRoot,
        title: title ?? "New Chat",
        createdAt: 6000,
        updatedAt: 6000,
      }),
      deleteLocalSession: async () => {
        deleteLocalCalls += 1;
      },
      readSession: async (sessionId) => {
        readCounts.set(sessionId, (readCounts.get(sessionId) ?? 0) + 1);
        return {
          sessionId,
          state: "idle",
          messages: [
            {
              id: `${sessionId}-m1`,
              role: "assistant",
              text:
                sessionId === "sess-life-1" && !workerRunning
                  ? "Worker finished summary!"
                  : `Hello from ${sessionId}`,
            },
          ],
          activeTools: [],
          limited: false,
        };
      },
      sendMessage: async (sessionId) => ({ sessionId, state: "working" }),
      openInOrca: async () => {},
      registerMcpBridge: async () => ({
        ok: true,
        registered: true,
        toolName: "celestite",
        command: "bun bridge.mjs",
      }),
      unregisterMcpBridge: async () => ({
        ok: true,
        registered: false,
        toolName: "celestite",
        command: "bun bridge.mjs",
      }),
      onTurnUpdate: () => () => {},
    };

    const ctrl = createOrcaController({
      api: () => mockApi,
      workActivePollIntervalMs: 5000,
      workIdlePollIntervalMs: 15000,
    });
    ctrl.setVaultRoot("/vault/test");
    await ctrl.refreshStatus();

    // Loads active pinned chat (Life / Vault & notist) and sees active worker
    expect(ctrl.pinnedChats()).toHaveLength(2);
    expect(ctrl.selectedBot()).toBe("Life");
    expect(ctrl.activeSessionId()).toBe("sess-life-1");
    expect(ctrl.activeChatWorkers().active).toHaveLength(1);
    expect(ctrl.isPinnedChatWorking(ctrl.pinnedChats()[0]!)).toBe(true);
    expect(ctrl.hasAnyWorkingChat()).toBe(true);

    // Switching to another bot's pinned chat updates selectedBot + activeSessionId,
    // while background worker on Life still keeps Life's pill & rail pulsing!
    await ctrl.selectPinnedChat("运营", "sess-ops-1");
    expect(ctrl.selectedBot()).toBe("运营");
    expect(ctrl.activeSessionId()).toBe("sess-ops-1");
    expect(ctrl.messages()[0]?.text).toBe("Hello from sess-ops-1");
    expect(ctrl.activeChatWorkers().active).toHaveLength(0);
    expect(ctrl.isPinnedChatWorking(ctrl.pinnedChats()[0]!)).toBe(true);
    expect(ctrl.hasAnyWorkingChat()).toBe(true);

    // Switch back to Life and simulate worker completing -> triggers readSession refresh
    await ctrl.selectPinnedChat("Life", "sess-life-1");
    const readsBeforeComplete = readCounts.get("sess-life-1") ?? 0;
    workerRunning = false;
    await ctrl.refreshBotWork();
    await new Promise((r) => setTimeout(r, 15));
    expect(ctrl.activeChatWorkers().active).toHaveLength(0);
    expect(ctrl.hasAnyWorkingChat()).toBe(false);
    expect(readCounts.get("sess-life-1") ?? 0).toBeGreaterThan(
      readsBeforeComplete,
    );
    expect(ctrl.messages()[0]?.text).toBe("Worker finished summary!");

    // Unpinning never calls deleteLocalSession
    await ctrl.unpinChat("Life", "sess-life-1");
    expect(deleteLocalCalls).toBe(0);
    expect(ctrl.pinnedChats()).toHaveLength(1);
    expect(ctrl.selectedBot()).toBe("运营");
    expect(ctrl.activeSessionId()).toBe("sess-ops-1");

    ctrl.dispose();
  });

  test("cold-start fast path renders pinned chats and active messages before slow listAllBotChats finishes, and deduplicates in-flight listAllBotChats", async () => {
    let allBotChatsCalls = 0;
    let releaseAllBotChats!: () => void;

    const mockApi: OrcaBridgeApi = {
      getStatus: async () => ({
        state: "ready",
        available: true,
        running: true,
        cliCommand: "orca-ide",
        bots: [],
        defaultBot: "Life",
      }),
      resolveBot: async (botName) => ({
        botName,
        agent: "antigravity",
        workspace: `folder:${botName}`,
        mcpRegistered: true,
        mcpMatchesCurrentBridge: true,
      }),
      listSessions: async () => [],
      listPinnedChats: async (vaultRoot) => ({
        vaultRoot,
        pinnedChats: [
          {
            botName: "Life",
            sessionId: "sess-fast-1",
            title: "Cached Title",
            addedAt: 1000,
          },
        ],
        activeChat: { botName: "Life", sessionId: "sess-fast-1" },
      }),
      listAllBotChats: async () => {
        allBotChatsCalls += 1;
        await new Promise<void>((resolve) => {
          releaseAllBotChats = resolve;
        });
        return [
          {
            botName: "Life",
            sessionId: "sess-fast-1",
            title: "Fresh Title From Orca",
            updatedAt: 9000,
            isHome: false,
            isWorking: true,
          },
          {
            botName: "运营",
            sessionId: "sess-ops-2",
            title: "Campaign",
            updatedAt: 8000,
            isHome: false,
            isWorking: false,
          },
        ];
      },
      listBotWork: async () => [],
      createSession: async () => {
        throw new Error("unused");
      },
      deleteLocalSession: async () => {},
      readSession: async (sessionId) => ({
        sessionId,
        state: "idle",
        messages: [
          { id: "m1", role: "user", text: "Hello" },
          { id: "m2", role: "assistant", text: "Fast path reply" },
        ],
        activeTools: [],
        limited: false,
      }),
      sendMessage: async (sessionId) => ({ sessionId }),
      openInOrca: async () => {},
      registerMcpBridge: async () => ({
        ok: true,
        registered: true,
        toolName: "celestite",
        command: "bun bridge.mjs",
      }),
      unregisterMcpBridge: async () => ({
        ok: true,
        registered: false,
        toolName: "celestite",
        command: "bun bridge.mjs",
      }),
      onTurnUpdate: () => () => {},
    };

    const ctrl = createOrcaController({ api: () => mockApi });
    ctrl.setVaultRoot("/vault/fast");

    // Initial state before probe resolves is cleanly 'connecting' with zero error
    expect(ctrl.connectionState()).toBe("connecting");
    expect(ctrl.error()).toBeNull();

    // refreshStatus resolves as soon as pinned chats + active session history finish,
    // without waiting for the slow background listAllBotChats!
    await ctrl.refreshStatus();

    expect(ctrl.connectionState()).toBe("ready");
    expect(ctrl.checkingStatus()).toBe(false);
    expect(ctrl.pinnedChats()).toHaveLength(1);
    expect(ctrl.activeSessionId()).toBe("sess-fast-1");
    expect(ctrl.messages()).toHaveLength(2);
    expect(ctrl.messages()[1]?.text).toBe("Fast path reply");
    expect(ctrl.getPinnedChatTitle(ctrl.pinnedChats()[0]!)).toBe(
      "Cached Title",
    );
    expect(ctrl.loadingAllBotChats()).toBe(true);
    expect(allBotChatsCalls).toBe(1);

    // Opening the '+' popover while background listAllBotChats is still in-flight
    // reuses the same promise instead of triggering a duplicate CLI call
    const dedupedCall = ctrl.refreshAllBotChats();
    expect(allBotChatsCalls).toBe(1);

    // Release slow background metadata fetch -> title & working state update seamlessly
    const msgRefBefore = ctrl.messages();
    releaseAllBotChats();
    await dedupedCall;

    expect(ctrl.loadingAllBotChats()).toBe(false);
    expect(ctrl.allBotChats()).toHaveLength(2);
    expect(ctrl.getPinnedChatTitle(ctrl.pinnedChats()[0]!)).toBe(
      "Fresh Title From Orca",
    );
    expect(ctrl.isPinnedChatWorking(ctrl.pinnedChats()[0]!)).toBe(true);
    expect(ctrl.messages()).toBe(msgRefBefore);

    ctrl.dispose();
  });

  test("connection state machine covers connecting/not_running/cli_missing/error and auto-reprobes on window focus when not_running", async () => {
    expect(resolveOrcaConnectionState(null, false)).toBe("connecting");
    expect(resolveOrcaConnectionState(null, true)).toBe("connecting");
    expect(
      resolveOrcaConnectionState(
        {
          state: "cli_missing",
          available: false,
          running: false,
          cliCommand: null,
          bots: [],
          defaultBot: "Life",
        },
        false,
      ),
    ).toBe("cli_missing");
    expect(
      resolveOrcaConnectionState(
        {
          state: "error",
          available: true,
          running: false,
          cliCommand: "orca-ide",
          bots: [],
          defaultBot: "Life",
          error: "timeout",
        },
        false,
      ),
    ).toBe("error");
    expect(
      resolveOrcaConnectionState(
        {
          state: "not_running",
          available: true,
          running: false,
          cliCommand: "orca-ide",
          bots: [],
          defaultBot: "Life",
        },
        true,
      ),
    ).toBe("connecting");

    let statusCalls = 0;
    let orcaStarted = false;
    let releaseFirstStatus!: () => void;

    const mockApi: OrcaBridgeApi = {
      getStatus: async () => {
        statusCalls += 1;
        if (statusCalls === 1) {
          await new Promise<void>((resolve) => {
            releaseFirstStatus = resolve;
          });
        }
        return orcaStarted
          ? {
              state: "ready",
              available: true,
              running: true,
              cliCommand: "orca-ide",
              bots: [],
              defaultBot: "Life",
            }
          : {
              state: "not_running",
              available: true,
              running: false,
              cliCommand: "orca-ide",
              bots: [],
              defaultBot: "Life",
              error: "Orca is not running",
            };
      },
      resolveBot: async (botName) => ({
        botName,
        agent: "antigravity",
        workspace: "folder:life-1",
        mcpRegistered: true,
        mcpMatchesCurrentBridge: true,
      }),
      listSessions: async () => [],
      listPinnedChats: async (vaultRoot) => ({
        vaultRoot,
        pinnedChats: [
          {
            botName: "Life",
            sessionId: "sess-reconnected",
            title: "Main Chat",
            addedAt: 1000,
          },
        ],
        activeChat: { botName: "Life", sessionId: "sess-reconnected" },
      }),
      listAllBotChats: async () => [],
      listBotWork: async () => [],
      createSession: async () => {
        throw new Error("unused");
      },
      deleteLocalSession: async () => {},
      readSession: async (sessionId) => ({
        sessionId,
        state: "idle",
        messages: [{ id: "m1", role: "assistant", text: "Back online" }],
        activeTools: [],
        limited: false,
      }),
      sendMessage: async (sessionId) => ({ sessionId }),
      openInOrca: async () => {},
      registerMcpBridge: async () => ({
        ok: true,
        registered: true,
        toolName: "celestite",
        command: "bun bridge.mjs",
      }),
      unregisterMcpBridge: async () => ({
        ok: true,
        registered: false,
        toolName: "celestite",
        command: "bun bridge.mjs",
      }),
      onTurnUpdate: () => () => {},
    };

    const ctrl = createOrcaController({
      api: () => mockApi,
      focusSyncDebounceMs: 0,
      offlineProbeThrottleMs: 40,
    });
    ctrl.setVaultRoot("/vault/reconnect");
    ctrl.setViewActive(true);
    ctrl.setPageVisible(true);
    ctrl.ensureInitialized();

    // While initial probe is pending: connecting with zero error banner
    expect(ctrl.connectionState()).toBe("connecting");
    expect(ctrl.checkingStatus()).toBe(true);
    expect(ctrl.error()).toBeNull();

    releaseFirstStatus();
    await new Promise((r) => setTimeout(r, 15));
    expect(ctrl.connectionState()).toBe("not_running");
    expect(ctrl.checkingStatus()).toBe(false);
    expect(statusCalls).toBe(1);

    // Window focus triggers silent auto-reprobe when not_running
    ctrl.notifyWindowFocus();
    await new Promise((r) => setTimeout(r, 15));
    expect(statusCalls).toBe(2);
    expect(ctrl.connectionState()).toBe("not_running");

    // Immediate second focus within throttle window is skipped
    ctrl.notifyWindowFocus();
    await new Promise((r) => setTimeout(r, 10));
    expect(statusCalls).toBe(2);

    // After throttle expires and Orca starts, returning to window auto-connects
    await new Promise((r) => setTimeout(r, 45));
    orcaStarted = true;
    ctrl.setPageVisible(false);
    ctrl.setPageVisible(true);
    await new Promise((r) => setTimeout(r, 25));

    expect(statusCalls).toBe(3);
    expect(ctrl.connectionState()).toBe("ready");
    expect(ctrl.activeSessionId()).toBe("sess-reconnected");
    expect(ctrl.messages()[0]?.text).toBe("Back online");

    ctrl.dispose();
  });

  test("context chip dirty state syncs immediately on edit -> unsaved -> save -> clean for auto-synced and pinned chips", async () => {
    const sentTexts: string[] = [];
    const mockApi: OrcaBridgeApi = {
      getStatus: async () => ({
        available: true,
        running: true,
        cliCommand: "orca-ide",
        bots: [{ name: "Life", agent: "antigravity" }],
        defaultBot: "Life",
      }),
      resolveBot: async (botName) => ({
        botName,
        agent: "antigravity",
        workspace: "folder:life-1",
        mcpRegistered: true,
        mcpMatchesCurrentBridge: true,
      }),
      listSessions: async () => [
        {
          sessionId: "sess-dirty-sync",
          botName: "Life",
          vaultRoot: "/vault",
          title: "Dirty Sync",
          createdAt: 1,
          updatedAt: 1,
        },
      ],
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
      sendMessage: async (sessionId, text) => {
        sentTexts.push(text);
        return { sessionId, requestId: "req-1", state: "working" };
      },
      openInOrca: async () => {},
      registerMcpBridge: async () => ({
        ok: true,
        registered: true,
        toolName: "celestite",
        command: "bun bridge.mjs",
      }),
      unregisterMcpBridge: async () => ({
        ok: true,
        registered: false,
        toolName: "celestite",
        command: "bun bridge.mjs",
      }),
      onTurnUpdate: () => () => {},
    };

    // 1. syncActiveEditorSnapshotMeta updates dirty/relPath in place without losing cursor/selection
    const state = EditorState.create({
      doc: "# Roadmap\n\n- item 1\n- item 2",
      selection: EditorSelection.single(11, 19),
    });
    const initialSnap = buildActiveEditorSnapshot(state, {
      docId: "doc-roadmap",
      relPath: "Roadmap.md",
      language: "markdown",
      dirty: true,
      readOnly: false,
    });
    updateActiveEditorSnapshot(initialSnap);
    expect(activeEditorSnapshot()?.dirty).toBe(true);

    // Other docId does not clobber active snapshot
    syncActiveEditorSnapshotMeta({
      docId: "doc-other",
      relPath: "Other.md",
      language: "markdown",
      dirty: false,
      readOnly: false,
    });
    expect(activeEditorSnapshot()?.docId).toBe("doc-roadmap");
    expect(activeEditorSnapshot()?.dirty).toBe(true);

    // Matching docId clears dirty on save while preserving cursor & selection
    syncActiveEditorSnapshotMeta({
      docId: "doc-roadmap",
      relPath: "Roadmap.md",
      language: "markdown",
      dirty: false,
      readOnly: false,
    });
    const syncedSnap = activeEditorSnapshot();
    expect(syncedSnap?.dirty).toBe(false);
    expect(syncedSnap?.selections[0]?.text).toBe("- item 1");
    expect(syncedSnap?.cursor).toEqual(initialSnap.cursor);

    // No-op metadata call preserves exact snapshot reference
    syncActiveEditorSnapshotMeta({
      docId: "doc-roadmap",
      relPath: "Roadmap.md",
      language: "markdown",
      dirty: false,
      readOnly: false,
    });
    expect(activeEditorSnapshot()).toBe(syncedSnap);
    clearActiveEditorSnapshotIfDoc("doc-roadmap");

    // 2. withChipDirtyState preserves reference when unchanged and toggles suffix cleanly
    const cleanChip = {
      id: "auto-file:Roadmap.md",
      kind: "file" as const,
      label: "Roadmap.md",
      relPath: "Roadmap.md",
      language: "markdown",
      dirty: false,
      autoSynced: true,
    };
    expect(withChipDirtyState(cleanChip, false)).toBe(cleanChip);
    const dirtyChip = withChipDirtyState(cleanChip, true);
    expect(dirtyChip.dirty).toBe(true);
    expect(dirtyChip.label).toBe("Roadmap.md · unsaved");
    expect(withChipDirtyState(dirtyChip, false)).toEqual(cleanChip);

    // 3. Auto-synced file chip: clean -> edit dirty -> save clean -> immediately clears unsaved
    const ctrl = createOrcaController({ api: () => mockApi });
    ctrl.setVaultRoot("/vault");
    await ctrl.refreshStatus();

    const baseRoadmapSnap = {
      docId: "doc-roadmap",
      relPath: "Roadmap.md",
      language: "markdown",
      dirty: false,
      readOnly: false,
      cursor: { line: 1, column: 1 },
      selections: [],
      totalLines: 4,
      updatedAt: 1,
    };
    ctrl.syncFromActiveEditor(baseRoadmapSnap);
    expect(ctrl.chips()).toHaveLength(1);
    expect(ctrl.chips()[0]?.label).toBe("Roadmap.md");
    expect(ctrl.chips()[0]?.kind === "file" && ctrl.chips()[0]?.dirty).toBe(
      false,
    );

    // Edit makes Roadmap.md dirty
    ctrl.syncDirtyPaths(new Set(["Roadmap.md"]));
    expect(ctrl.chips()[0]?.label).toBe("Roadmap.md · unsaved");
    expect(ctrl.chips()[0]?.kind === "file" && ctrl.chips()[0]?.dirty).toBe(
      true,
    );

    // Redundant syncDirtyPaths with unchanged dirty set does not replace chips array
    const chipsRefWhileDirty = ctrl.chips();
    ctrl.syncDirtyPaths(new Set(["Roadmap.md"]));
    expect(ctrl.chips()).toBe(chipsRefWhileDirty);

    // Save clears Roadmap.md dirty immediately
    ctrl.syncDirtyPaths(new Set());
    expect(ctrl.chips()[0]?.label).toBe("Roadmap.md");
    expect(ctrl.chips()[0]?.kind === "file" && ctrl.chips()[0]?.dirty).toBe(
      false,
    );

    // Re-enabling Follow file after removing auto chip and saving never resurrects stale unsaved
    ctrl.syncDirtyPaths(new Set(["Roadmap.md"]));
    expect(ctrl.chips()[0]?.label).toBe("Roadmap.md · unsaved");
    ctrl.removeChip(ctrl.chips()[0]!.id);
    expect(ctrl.followActiveFile()).toBe(false);
    ctrl.syncDirtyPaths(new Set());
    ctrl.setFollowActiveFile(true);
    expect(ctrl.chips()[0]?.label).toBe("Roadmap.md");
    expect(ctrl.chips()[0]?.kind === "file" && ctrl.chips()[0]?.dirty).toBe(
      false,
    );

    // 4. Pinned file chip: edit dirty -> pin -> save clean (both active & background tab)
    ctrl.syncDirtyPaths(new Set(["Roadmap.md"]));
    expect(ctrl.chips()[0]?.label).toBe("Roadmap.md · unsaved");
    const roadmapChipId = ctrl.chips()[0]!.id;
    ctrl.togglePinChip(roadmapChipId);
    expect(ctrl.chips()[0]?.pinned).toBe(true);
    expect(ctrl.chips()[0]?.label).toBe("Roadmap.md · unsaved");

    // Save while Roadmap.md is active via syncFromActiveEditor also updates pinned chip
    ctrl.syncFromActiveEditor({ ...baseRoadmapSnap, dirty: false });
    expect(ctrl.chips()[0]?.pinned).toBe(true);
    expect(ctrl.chips()[0]?.label).toBe("Roadmap.md");
    expect(ctrl.chips()[0]?.kind === "file" && ctrl.chips()[0]?.dirty).toBe(
      false,
    );

    // Edit Roadmap.md again -> switch active tab to Other.md -> save Roadmap.md in background
    ctrl.syncDirtyPaths(new Set(["Roadmap.md"]));
    expect(ctrl.chips()[0]?.label).toBe("Roadmap.md · unsaved");
    ctrl.syncFromActiveEditor({
      docId: "doc-other",
      relPath: "Other.md",
      language: "markdown",
      dirty: false,
      readOnly: false,
      cursor: { line: 1, column: 1 },
      selections: [],
      totalLines: 1,
      updatedAt: 2,
    });
    expect(ctrl.chips()[0]?.id).toBe(roadmapChipId);
    expect(ctrl.chips()[0]?.label).toBe("Roadmap.md · unsaved");

    // Background save of Roadmap.md immediately clears unsaved on pinned chip
    ctrl.syncDirtyPaths(new Set());
    expect(ctrl.chips()[0]?.pinned).toBe(true);
    expect(ctrl.chips()[0]?.label).toBe("Roadmap.md");
    expect(ctrl.chips()[0]?.kind === "file" && ctrl.chips()[0]?.dirty).toBe(
      false,
    );

    // Sending message with pinned Roadmap.md reports live dirty: false
    ctrl.setDraft("Summarize roadmap");
    expect(await ctrl.sendMessage()).toBe(true);
    expect(sentTexts[0]).toContain("active_file: Roadmap.md");
    expect(sentTexts[0]).toContain("dirty: false");

    // 5. Pinned selection chip also syncs dirty -> clean on save
    ctrl.clearChips();
    ctrl.syncFromActiveEditor({
      ...baseRoadmapSnap,
      dirty: true,
      selections: [
        {
          startLine: 2,
          startColumn: 1,
          endLine: 4,
          endColumn: 8,
          text: "- item 1\n- item 2",
          isEmpty: false,
        },
      ],
    });
    expect(ctrl.chips()[0]?.label).toBe("Roadmap.md L2-4 · unsaved");
    ctrl.togglePinChip(ctrl.chips()[0]!.id);
    ctrl.syncDirtyPaths(new Set());
    expect(ctrl.chips()[0]?.pinned).toBe(true);
    expect(ctrl.chips()[0]?.label).toBe("Roadmap.md L2-4");
    expect(
      ctrl.chips()[0]?.kind === "selection" && ctrl.chips()[0]?.dirty,
    ).toBe(false);

    ctrl.dispose();
  });
});
