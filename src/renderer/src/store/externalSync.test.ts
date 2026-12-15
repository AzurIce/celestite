import { afterEach, describe, expect, it } from "bun:test";
import { EditorState, Transaction } from "@codemirror/state";
import { createRoot, flush } from "solid-js";
import {
  DEFAULT_WORKSPACE_SETTINGS,
  EMPTY_WORKSPACE_SESSION_STATE,
  type CelestiteApi,
  type WorkspaceChangeEvent,
  type WorkspaceEntry,
} from "../../../shared/ipc";
import {
  computeMinimalTextChange,
  ExternalReloadAnnotation,
  isProgrammaticDocSync,
  RemoteSyncAnnotation,
} from "../editors/cm/extensions";
import { getLspClient, relPathToFileUri } from "../lsp/client";
import { getNotistClient } from "../notist/client";
import type { EditorProviderDefinition } from "../workbench/types";
import { createEditorResolver } from "../workbench/resolver";
import { createTabManager } from "../workbench/tabs";
import {
  buildPrioritizedWatchedDirs,
  collectParentDirChain,
  decideExternalReconcile,
  isDocPathAffectedByEvent,
} from "./externalSync";
import {
  buildTree,
  createWorkspaceState,
  isDocDirty,
  type DocChangeBroadcast,
} from "./workspace";

describe("externalSync pure helpers", () => {
  it("decides reload, noop, clean reconcile, and conflict accurately", () => {
    // Clean doc, disk changed -> reload
    expect(
      decideExternalReconcile(
        { loaded: true, content: "v1", savedContent: "v1" },
        "v2",
      ),
    ).toEqual({ action: "reload", content: "v2" });

    // Clean doc, disk unchanged -> noop
    expect(
      decideExternalReconcile(
        { loaded: true, content: "v1", savedContent: "v1" },
        "v1",
      ),
    ).toEqual({ action: "noop", clearDeleted: false, clearConflict: false });

    // Dirty doc, disk matches saved baseline (self-save echo) -> noop (no false conflict)
    expect(
      decideExternalReconcile(
        { loaded: true, content: "v1 + typing", savedContent: "v1" },
        "v1",
      ),
    ).toEqual({ action: "noop", clearDeleted: false, clearConflict: false });

    // Dirty doc, disk matches live buffer (e.g. external revert/sync) -> reconcile-clean
    expect(
      decideExternalReconcile(
        { loaded: true, content: "v2", savedContent: "v1" },
        "v2",
      ),
    ).toEqual({ action: "reconcile-clean", content: "v2" });

    // Dirty doc, disk diverged -> conflict preserving user edits
    expect(
      decideExternalReconcile(
        { loaded: true, content: "local edit", savedContent: "v1" },
        "external edit",
      ),
    ).toEqual({ action: "conflict", diskContent: "external edit" });
  });

  it("matches affected paths by direct file, ancestor dir, or unknown event", () => {
    const targeted: WorkspaceChangeEvent = {
      changes: [{ path: "notes/a.md", kind: "changed" }],
      hasUnknownChanges: false,
    };
    expect(isDocPathAffectedByEvent("notes/a.md", targeted)).toBe(true);
    expect(isDocPathAffectedByEvent("notes/b.md", targeted)).toBe(false);

    const dirChange: WorkspaceChangeEvent = {
      changes: [{ path: "notes", kind: "changed" }],
      hasUnknownChanges: false,
    };
    expect(isDocPathAffectedByEvent("notes/sub/a.md", dirChange)).toBe(true);
    expect(isDocPathAffectedByEvent("other/a.md", dirChange)).toBe(false);

    const broad: WorkspaceChangeEvent = {
      changes: [],
      hasUnknownChanges: true,
    };
    expect(isDocPathAffectedByEvent("anything.md", broad)).toBe(true);
    expect(isDocPathAffectedByEvent("anything.md", undefined)).toBe(true);
  });

  it("prioritizes open-document parent dirs and ancestor chains ahead of expanded folders", () => {
    expect(collectParentDirChain("a/b/c/file.md")).toEqual([
      "a/b/c",
      "a/b",
      "a",
    ]);
    expect(collectParentDirChain("root.md")).toEqual([]);

    const dirs = buildPrioritizedWatchedDirs({
      openDocPaths: ["deep/sub/note.md", "root.md"],
      expandedFolders: { z: true, deep: true },
      activeScopePath: "scope/inner",
    });
    expect(dirs).toEqual(["deep/sub", "deep", "scope", "scope/inner", "z"]);
  });

  it("computes minimal CM6 diff and applies ExternalReloadAnnotation without marking dirty", () => {
    expect(computeMinimalTextChange("same", "same")).toBeNull();

    const prev = "line1\nline2\nline3\n";
    const next = "line1\nline2-edited\nline3\n";
    const diff = computeMinimalTextChange(prev, next);
    expect(diff).toEqual({ from: 11, to: 11, insert: "-edited" });

    // Apply via CM6 EditorState and verify cursor mapping & programmatic sync detection
    const state = EditorState.create({
      doc: prev,
      selection: { anchor: prev.indexOf("line3") },
    });
    const changeSet = state.changes(diff!);
    const mappedPos = changeSet.mapPos(state.selection.main.anchor, 1);
    const tr = state.update({
      changes: diff!,
      selection: { anchor: mappedPos },
      annotations: [
        ExternalReloadAnnotation.of(true),
        Transaction.addToHistory.of(false),
      ],
    });

    expect(tr.state.doc.toString()).toBe(next);
    expect(tr.state.selection.main.anchor).toBe(next.indexOf("line3"));
    expect(isProgrammaticDocSync([tr])).toBe(true);

    // User transaction without annotation is NOT programmatic sync
    const userTr = tr.state.update({
      changes: { from: 0, to: 0, insert: "x" },
    });
    expect(isProgrammaticDocSync([userTr])).toBe(false);
    expect(
      isProgrammaticDocSync([
        tr.state.update({
          changes: { from: 0, to: 0, insert: "y" },
          annotations: RemoteSyncAnnotation.of(true),
        }),
      ]),
    ).toBe(true);
  });
});

interface MockDiskHarness {
  files: Map<string, string>;
  lspNotifications: Array<{
    serverId: string;
    method: string;
    params: unknown;
  }>;
  api: CelestiteApi;
}

function createMockDiskHarness(
  rootPath: string,
  initialFiles: Record<string, string>,
): MockDiskHarness {
  const files = new Map<string, string>(Object.entries(initialFiles));
  const lspNotifications: Array<{
    serverId: string;
    method: string;
    params: unknown;
  }> = [];

  const listDir = (relFolder: string): WorkspaceEntry[] => {
    const prefix = relFolder ? `${relFolder}/` : "";
    const folders = new Set<string>();
    const entries: WorkspaceEntry[] = [];
    for (const fullPath of files.keys()) {
      if (!fullPath.startsWith(prefix)) continue;
      const rest = fullPath.slice(prefix.length);
      const slashIdx = rest.indexOf("/");
      if (slashIdx === -1) {
        entries.push({
          kind: "file",
          path: fullPath,
          name: rest,
          folder: relFolder,
        });
      } else {
        const childFolder = rest.slice(0, slashIdx);
        const childPath = prefix ? `${prefix}${childFolder}` : childFolder;
        if (!folders.has(childPath)) {
          folders.add(childPath);
          entries.push({
            kind: "folder",
            path: childPath,
            name: childFolder,
            folder: relFolder,
          });
        }
      }
    }
    return entries;
  };

  const notFoundError = (relPath: string) => {
    const err = new Error(
      `ENOENT: no such file or directory, open '${relPath}'`,
    ) as NodeJS.ErrnoException;
    err.code = "ENOENT";
    return err;
  };

  const api = {
    getInitialWorkspace: async () => ({ workspace: null, recent: [] }),
    openWorkspace: async () => ({
      rootPath,
      name: "vault",
      displayPath: rootPath,
      entries: listDir(""),
      git: { isRepo: false, statuses: {}, ignoredDirs: [], untrackedDirs: [] },
      settings: { ...DEFAULT_WORKSPACE_SETTINGS },
      sessionState: { ...EMPTY_WORKSPACE_SESSION_STATE },
      recent: [],
    }),
    getGitStatus: async () => ({
      isRepo: false,
      statuses: {},
      ignoredDirs: [],
      untrackedDirs: [],
    }),
    listDir: async (relFolder: string) => listDir(relFolder),
    statFile: async (relPath: string) => {
      const content = files.get(relPath);
      if (content === undefined) throw notFoundError(relPath);
      return { size: content.length, mtimeMs: Date.now() };
    },
    readFile: async (relPath: string) => {
      const content = files.get(relPath);
      if (content === undefined) throw notFoundError(relPath);
      return content;
    },
    writeFile: async (relPath: string, content: string) => {
      files.set(relPath, content);
    },
    onWorkspaceChanged: () => () => undefined,
    onGitChanged: () => () => undefined,
    setWatchedDirs: async () => undefined,
    lsp: {
      listStatus: async () => [],
      ensureStarted: async (serverId: string) => ({
        serverId,
        label: serverId,
        command: serverId,
        enabled: true,
        state: "ready" as const,
        capabilities: {
          textDocumentSync: { change: 2, save: { includeText: true } },
        },
      }),
      request: async () => null,
      notify: async (serverId: string, method: string, params?: unknown) => {
        lspNotifications.push({ serverId, method, params });
      },
      restart: async () => {
        throw new Error("unused");
      },
      stop: async () => undefined,
      getLogs: async () => [],
      clearLogs: async () => undefined,
      onNotification: () => () => undefined,
      onStatusChanged: () => () => undefined,
      onLog: () => () => undefined,
    },
  } as unknown as CelestiteApi;

  return { files, lspNotifications, api };
}

const dummyProviders: EditorProviderDefinition[] = [
  {
    id: "plain-text",
    label: "Text",
    role: "fallback",
    loadsText: true,
    render: () => null as never,
  },
];

describe("Workspace & TabManager external file sync integration", () => {
  const originalWindow = (globalThis as { window?: unknown }).window;

  afterEach(() => {
    getLspClient().resetWorkspace();
    if (originalWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = originalWindow;
    }
  });

  const mountWorkspaceAndTabs = async (
    initialFiles: Record<string, string>,
  ) => {
    const rootPath = "/tmp/celestite-sync-vault";
    const harness = createMockDiskHarness(rootPath, initialFiles);
    (globalThis as { window: { celestite: CelestiteApi } }).window = {
      celestite: harness.api,
    };

    let disposeRoot!: () => void;
    let workspace!: ReturnType<typeof createWorkspaceState>;
    let tabs!: ReturnType<typeof createTabManager>;

    createRoot((dispose) => {
      disposeRoot = dispose;
      workspace = createWorkspaceState();
      const resolver = createEditorResolver(dummyProviders);
      tabs = createTabManager(resolver, workspace);
      workspace.setOpenDocIdsProvider(() => tabs.getOpenDocIds());
    });

    await workspace.openWorkspace(rootPath);
    flush();

    return {
      rootPath,
      harness,
      workspace,
      tabs,
      dispose: disposeRoot,
    };
  };

  it("reloads active clean tab on external edit, emits externalReload broadcast, and syncs LSP + Notist", async () => {
    const { rootPath, harness, workspace, tabs, dispose } =
      await mountWorkspaceAndTabs({
        "note.not": "hello v1",
      });
    try {
      const doc = workspace.documents.find((d) => d.name === "note.not")!;
      tabs.openFile(doc.id);
      await workspace.ensureDocumentLoaded(doc.id);
      flush();

      // Simulate open document in Notist LSP
      const lsp = getLspClient();
      const server = lsp.getServerForPath("note.not", workspace.settings())!;
      await lsp.openDocument(server, rootPath, "note.not", () => doc.content);
      harness.lspNotifications.length = 0;

      const broadcasts: DocChangeBroadcast[] = [];
      workspace.onDocContentChanged((ev) => broadcasts.push(ev));

      let notistNotified = 0;
      const unsubNotist = getNotistClient().onDependencyChanged(() => {
        notistNotified += 1;
      });

      // External edit on disk
      harness.files.set("note.not", "hello v2 from external tool");
      await workspace.refreshFromDisk({
        changes: [{ path: "note.not", kind: "changed" }],
        hasUnknownChanges: false,
      });
      flush();

      const updated = workspace.getDocument(doc.id)!;
      expect(updated.content).toBe("hello v2 from external tool");
      expect(updated.savedContent).toBe("hello v2 from external tool");
      expect(isDocDirty(updated)).toBe(false);
      expect(updated.externalConflictContent).toBeNull();

      expect(broadcasts).toHaveLength(1);
      expect(broadcasts[0]).toEqual({
        docId: doc.id,
        content: "hello v2 from external tool",
        externalReload: true,
      });

      // LSP received didChange + didSave in order
      await lsp.awaitDocumentSynced(
        server.id,
        relPathToFileUri(rootPath, "note.not"),
      );
      await new Promise((r) => setTimeout(r, 10));
      const methods = harness.lspNotifications.map((n) => n.method);
      expect(methods).toContain("textDocument/didChange");
      expect(methods).toContain("textDocument/didSave");
      expect(methods.indexOf("textDocument/didChange")).toBeLessThan(
        methods.indexOf("textDocument/didSave"),
      );
      expect(notistNotified).toBeGreaterThan(0);

      unsubNotist();
    } finally {
      dispose();
    }
  });

  it("updates background clean tabs and reconciles on tab switch even without watcher events", async () => {
    const { harness, workspace, tabs, dispose } = await mountWorkspaceAndTabs({
      "a.md": "alpha v1",
      "b.md": "beta v1",
    });
    try {
      const docA = workspace.documents.find((d) => d.name === "a.md")!;
      const docB = workspace.documents.find((d) => d.name === "b.md")!;

      tabs.openFile(docA.id);
      await workspace.ensureDocumentLoaded(docA.id);
      flush();
      tabs.openFile(docB.id);
      await workspace.ensureDocumentLoaded(docB.id);
      flush();

      const pane = Object.values(tabs.layoutState().panes)[0]!;
      const tabA = pane.tabs.find((t) => t.target.docId === docA.id)!;
      const activeTab = pane.tabs.find((t) => t.id === pane.activeTabId)!;
      expect(activeTab.target.docId).toBe(docB.id);

      // 1. Background tab A changes on disk while B is active -> watcher updates A cleanly
      harness.files.set("a.md", "alpha v2 via watcher");
      await workspace.refreshFromDisk({
        changes: [{ path: "a.md", kind: "changed" }],
        hasUnknownChanges: false,
      });
      flush();
      expect(workspace.getDocument(docA.id)!.content).toBe(
        "alpha v2 via watcher",
      );
      expect(isDocDirty(workspace.getDocument(docA.id)!)).toBe(false);

      // 2. Now disk changes AGAIN with NO watcher event (simulated dropped inotify)
      harness.files.set("a.md", "alpha v3 no-watcher");
      tabs.activateTab(tabA.id);
      await new Promise((r) => setTimeout(r, 15));
      flush();

      expect(workspace.getDocument(docA.id)!.content).toBe(
        "alpha v3 no-watcher",
      );
      expect(isDocDirty(workspace.getDocument(docA.id)!)).toBe(false);
    } finally {
      dispose();
    }
  });

  it("preserves unsaved edits on dirty conflict and supports Reload vs Keep my edits", async () => {
    const { harness, workspace, tabs, dispose } = await mountWorkspaceAndTabs({
      "draft.md": "baseline",
    });
    try {
      const doc = workspace.documents.find((d) => d.name === "draft.md")!;
      tabs.openFile(doc.id);
      await workspace.ensureDocumentLoaded(doc.id);
      flush();

      // Local unsaved edit
      workspace.updateContent(doc.id, "my local unsaved text");
      flush();
      expect(isDocDirty(workspace.getDocument(doc.id)!)).toBe(true);

      // Self-save echo (disk still equals baseline) must NOT trigger conflict
      await workspace.reconcileLoadedDocumentsFromDisk();
      flush();
      expect(
        workspace.getDocument(doc.id)!.externalConflictContent,
      ).toBeFalsy();

      // External edit diverges from both baseline and local edit -> conflict!
      harness.files.set("draft.md", "external agent edit v1");
      await workspace.refreshFromDisk({
        changes: [{ path: "draft.md", kind: "changed" }],
        hasUnknownChanges: false,
      });
      flush();

      const conflicted = workspace.getDocument(doc.id)!;
      expect(conflicted.content).toBe("my local unsaved text");
      expect(conflicted.externalConflictContent).toBe("external agent edit v1");
      expect(isDocDirty(conflicted)).toBe(true);

      // User clicks "Keep my edits": conflict clears, doc stays dirty, subsequent focus check does NOT re-trigger
      workspace.keepLocalDocumentEdits(doc.id);
      flush();
      expect(workspace.getDocument(doc.id)!.externalConflictContent).toBeNull();
      expect(workspace.getDocument(doc.id)!.content).toBe(
        "my local unsaved text",
      );
      expect(isDocDirty(workspace.getDocument(doc.id)!)).toBe(true);

      await workspace.reconcileLoadedDocumentsFromDisk();
      flush();
      expect(workspace.getDocument(doc.id)!.externalConflictContent).toBeNull();

      // External tool edits AGAIN -> conflict banner appears again with new disk text
      harness.files.set("draft.md", "external agent edit v2");
      await workspace.reconcileLoadedDocumentsFromDisk();
      flush();
      expect(workspace.getDocument(doc.id)!.externalConflictContent).toBe(
        "external agent edit v2",
      );

      // User clicks "Reload from disk" -> reloads latest disk content cleanly
      const ok = await workspace.reloadDocumentFromDisk(doc.id);
      flush();
      expect(ok).toBe(true);
      expect(workspace.getDocument(doc.id)!.content).toBe(
        "external agent edit v2",
      );
      expect(workspace.getDocument(doc.id)!.savedContent).toBe(
        "external agent edit v2",
      );
      expect(workspace.getDocument(doc.id)!.externalConflictContent).toBeNull();
      expect(isDocDirty(workspace.getDocument(doc.id)!)).toBe(false);
    } finally {
      dispose();
    }
  });

  it("handles external deletion gracefully for open tabs (save to recreate & external recreation)", async () => {
    const { harness, workspace, tabs, dispose } = await mountWorkspaceAndTabs({
      "ephemeral.md": "important notes",
    });
    try {
      const doc = workspace.documents.find((d) => d.name === "ephemeral.md")!;
      tabs.openFile(doc.id);
      await workspace.ensureDocumentLoaded(doc.id);
      workspace.updateContent(doc.id, "important unsaved notes");
      flush();

      // Delete externally on disk
      harness.files.delete("ephemeral.md");
      await workspace.refreshFromDisk({
        changes: [{ path: "ephemeral.md", kind: "deleted" }],
        hasUnknownChanges: false,
      });
      flush();

      // Tab & unsaved buffer MUST survive, marked deletedOnDisk, hidden from FileTree
      const openTabs = Object.values(tabs.layoutState().panes).flatMap(
        (p) => p.tabs,
      );
      expect(openTabs).toHaveLength(1);
      const missingDoc = workspace.getDocument(doc.id)!;
      expect(missingDoc.deletedOnDisk).toBe(true);
      expect(missingDoc.content).toBe("important unsaved notes");
      expect(
        buildTree(workspace.folders(), workspace.documents, true).some(
          (n) => n.path === "ephemeral.md",
        ),
      ).toBe(false);

      // Save to recreate writes file back to disk and restores it to FileTree
      const saved = await workspace.saveDocument(doc.id);
      await new Promise((r) => setTimeout(r, 10));
      flush();
      expect(saved).toBe(true);
      expect(harness.files.get("ephemeral.md")).toBe("important unsaved notes");
      expect(workspace.getDocument(doc.id)!.deletedOnDisk).toBe(false);
      expect(
        buildTree(workspace.folders(), workspace.documents, true).some(
          (n) => n.path === "ephemeral.md",
        ),
      ).toBe(true);

      // Delete externally again, then recreate externally -> reuses same doc ID cleanly!
      harness.files.delete("ephemeral.md");
      await workspace.refreshFromDisk({
        changes: [{ path: "ephemeral.md", kind: "deleted" }],
        hasUnknownChanges: false,
      });
      flush();
      expect(workspace.getDocument(doc.id)!.deletedOnDisk).toBe(true);

      harness.files.set("ephemeral.md", "recreated externally");
      await workspace.refreshFromDisk({
        changes: [{ path: "ephemeral.md", kind: "changed" }],
        hasUnknownChanges: false,
      });
      flush();
      expect(
        workspace.documents.filter((d) => d.name === "ephemeral.md"),
      ).toHaveLength(1);
      expect(workspace.getDocument(doc.id)!.deletedOnDisk).toBe(false);
      expect(workspace.getDocument(doc.id)!.content).toBe(
        "recreated externally",
      );
    } finally {
      dispose();
    }
  });
});
