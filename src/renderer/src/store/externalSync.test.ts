import { afterEach, describe, expect, it } from "bun:test";
import { EditorState } from "@codemirror/state";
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
  createExternalReloadTransactionSpec,
  isProgrammaticDocSync,
  RemoteSyncAnnotation,
} from "../editors/cm/extensions";
import { getLspClient, relPathToFileUri } from "../lsp/client";
import { getNotistClient } from "../notist/client";
import type { EditorProviderDefinition } from "../workbench/types";
import { createEditorResolver } from "../workbench/resolver";
import { createTabManager } from "../workbench/tabs";
import {
  getDraftStorageKey,
  getUnsavedDraft,
  type DraftStorageLike,
} from "./draftStorage";
import {
  buildPrioritizedWatchedDirs,
  collectParentDirChain,
  decideExternalReconcile,
  evaluateAutomaticReloadSafety,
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
    const spec = createExternalReloadTransactionSpec(state, next);
    expect(spec).not.toBeNull();
    const tr = state.update(spec!);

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

  it("blocks automatic reload on async readFile TOCTOU race and localEditVersion advance", async () => {
    const { harness, workspace, tabs, dispose } = await mountWorkspaceAndTabs({
      "race.md": "v1",
      "edit-revert.md": "v1",
    });
    try {
      const docA = workspace.documents.find((d) => d.name === "race.md")!;
      const docB = workspace.documents.find(
        (d) => d.name === "edit-revert.md",
      )!;
      tabs.openFile(docA.id);
      await workspace.ensureDocumentLoaded(docA.id);
      tabs.openFile(docB.id);
      await workspace.ensureDocumentLoaded(docB.id);
      flush();

      const broadcasts: DocChangeBroadcast[] = [];
      workspace.onDocContentChanged((ev) => broadcasts.push(ev));

      // Intercept readFile with deferred promises to simulate slow disk I/O
      let resolveReadA!: (content: string) => void;
      let resolveReadB!: (content: string) => void;
      const origReadFile = harness.api.readFile;
      harness.api.readFile = (relPath: string) => {
        if (relPath === "race.md") {
          return new Promise<string>((resolve) => {
            resolveReadA = resolve;
          });
        }
        if (relPath === "edit-revert.md") {
          return new Promise<string>((resolve) => {
            resolveReadB = resolve;
          });
        }
        return origReadFile(relPath);
      };

      // 1. Doc A is clean when reconcile starts, then user types before readFile resolves
      const reconcileA = workspace.reconcileDocumentFromDisk(docA.id);
      workspace.updateContent(docA.id, "v1 + active typing");
      flush();
      resolveReadA("external overwrite");
      await reconcileA;
      flush();

      const afterA = workspace.getDocument(docA.id)!;
      expect(afterA.content).toBe("v1 + active typing");
      expect(afterA.savedContent).toBe("v1");
      expect(isDocDirty(afterA)).toBe(true);
      expect(afterA.externalConflictContent).toBe("external overwrite");

      // 2. Doc B is clean when reconcile starts; user types and backspaces during readFile
      //    so doc is back to "v1", yet localEditVersion advanced -> still blocks silent overwrite!
      const reconcileB = workspace.reconcileDocumentFromDisk(docB.id);
      workspace.updateContent(docB.id, "v1x");
      workspace.updateContent(docB.id, "v1");
      flush();
      resolveReadB("external overwrite B");
      await reconcileB;
      flush();

      const afterB = workspace.getDocument(docB.id)!;
      expect(afterB.content).toBe("v1");
      expect(afterB.savedContent).toBe("v1");
      expect(afterB.externalConflictContent).toBe("external overwrite B");

      // Zero automatic externalReload broadcasts occurred
      expect(broadcasts.filter((b) => b.externalReload)).toHaveLength(0);
    } finally {
      dispose();
    }
  });

  it("prevents auto-save version N watcher echo from overwriting or cleaning newer keystrokes N+1", async () => {
    const { harness, workspace, tabs, dispose } = await mountWorkspaceAndTabs({
      "autosave.md": "v0",
    });
    try {
      const doc = workspace.documents.find((d) => d.name === "autosave.md")!;
      tabs.openFile(doc.id);
      await workspace.ensureDocumentLoaded(doc.id);
      flush();

      // User types version N ("v1")
      workspace.updateContent(doc.id, "v1");
      flush();
      expect(isDocDirty(workspace.getDocument(doc.id)!)).toBe(true);

      const broadcasts: DocChangeBroadcast[] = [];
      workspace.onDocContentChanged((ev) => broadcasts.push(ev));

      // Intercept writeFile so disk receives "v1" immediately while IPC promise stays in flight
      let resolveWrite!: () => void;
      harness.api.writeFile = async (relPath: string, content: string) => {
        harness.files.set(relPath, content);
        await new Promise<void>((resolve) => {
          resolveWrite = resolve;
        });
      };

      const savePromise = workspace.saveDocument(doc.id);

      // While save of N ("v1") is in flight:
      // 1. User keeps typing N+1 ("v1 + next keystroke")
      workspace.updateContent(doc.id, "v1 + next keystroke");
      flush();

      // 2. Watcher fires for version N ("v1") on disk!
      const watcherReconcile = workspace.reconcileDocumentFromDisk(doc.id);

      // Now the in-flight save IPC resolves
      resolveWrite();
      const [saved] = await Promise.all([savePromise, watcherReconcile]);
      flush();

      expect(saved).toBe(true);
      const latest = workspace.getDocument(doc.id)!;
      expect(latest.content).toBe("v1 + next keystroke");
      expect(latest.savedContent).toBe("v1");
      expect(isDocDirty(latest)).toBe(true);
      expect(latest.externalConflictContent).toBeNull();
      expect(broadcasts.filter((b) => b.externalReload)).toHaveLength(0);
    } finally {
      dispose();
    }
  });

  it("blocks automatic reload during IME composition or when live editor text diverged from saved baseline", async () => {
    const { harness, workspace, tabs, dispose } = await mountWorkspaceAndTabs({
      "ime.md": "hello",
      "diverged.md": "base",
    });
    try {
      const imeDoc = workspace.documents.find((d) => d.name === "ime.md")!;
      const divDoc = workspace.documents.find((d) => d.name === "diverged.md")!;
      tabs.openFile(imeDoc.id);
      await workspace.ensureDocumentLoaded(imeDoc.id);
      tabs.openFile(divDoc.id);
      await workspace.ensureDocumentLoaded(divDoc.id);
      flush();

      const broadcasts: DocChangeBroadcast[] = [];
      workspace.onDocContentChanged((ev) => broadcasts.push(ev));

      // Pure helper check
      expect(
        evaluateAutomaticReloadSafety({
          dirty: false,
          editVersionBeforeRead: 0,
          editVersionAfterRead: 0,
          prevSavedContent: "hello",
          guardSnapshots: [{ composing: true, docText: "hello" }],
        }),
      ).toEqual({ allow: false, reason: "composing" });

      // 1. Mounted CM6 editor reports active IME composition (`view.composing === true`)
      let composing = true;
      const unregIme = workspace.registerExternalReloadGuard(imeDoc.id, () => ({
        composing,
        docText: "hello",
      }));

      harness.files.set("ime.md", "external during ime");
      await workspace.reconcileDocumentFromDisk(imeDoc.id);
      flush();

      const afterIme = workspace.getDocument(imeDoc.id)!;
      expect(afterIme.content).toBe("hello");
      expect(afterIme.savedContent).toBe("hello");
      expect(afterIme.externalConflictContent).toBe("external during ime");

      // 2. Mounted CM6 editor reports live text not yet equal to savedContent
      const unregDiv = workspace.registerExternalReloadGuard(divDoc.id, () => ({
        composing: false,
        docText: "base + unflushed",
      }));

      harness.files.set("diverged.md", "external disk text");
      await workspace.reconcileDocumentFromDisk(divDoc.id);
      flush();

      const afterDiv = workspace.getDocument(divDoc.id)!;
      expect(afterDiv.content).toBe("base + unflushed");
      expect(afterDiv.savedContent).toBe("base");
      expect(isDocDirty(afterDiv)).toBe(true);
      expect(afterDiv.externalConflictContent).toBe("external disk text");

      expect(broadcasts.filter((b) => b.externalReload)).toHaveLength(0);

      // Once composition finishes and user explicitly clicks Reload from disk, reload succeeds
      composing = false;
      const reloaded = await workspace.reloadDocumentFromDisk(imeDoc.id);
      flush();
      expect(reloaded).toBe(true);
      expect(workspace.getDocument(imeDoc.id)!.content).toBe(
        "external during ime",
      );
      expect(
        workspace.getDocument(imeDoc.id)!.externalConflictContent,
      ).toBeNull();
      expect(
        broadcasts.some(
          (b) => b.docId === imeDoc.id && b.externalReload && b.force,
        ),
      ).toBe(true);

      unregIme();
      unregDiv();
    } finally {
      dispose();
    }
  });

  it("preserves unsaved drafts in sessionStorage across renderer reloads (unchanged disk, changed disk, and clean-after-save)", async () => {
    const storageMap = new Map<string, string>();
    const mockSessionStorage: DraftStorageLike = {
      getItem: (k) => (storageMap.has(k) ? storageMap.get(k)! : null),
      setItem: (k, v) => {
        storageMap.set(k, v);
      },
      removeItem: (k) => {
        storageMap.delete(k);
      },
    };

    const rootPath = "/tmp/celestite-hmr-vault";
    const diskFiles: Record<string, string> = {
      "active.md": "active v1",
      "conflict.md": "conflict v1",
      "bg.md": "bg v1",
      "stale.md": "stale v1",
    };

    const mountWithSharedSession = async () => {
      const harness = createMockDiskHarness(rootPath, { ...diskFiles });
      // Wire disk reads/writes directly to shared diskFiles object
      harness.api.readFile = async (relPath: string) => {
        if (!(relPath in diskFiles)) {
          const err = new Error(`ENOENT: ${relPath}`) as NodeJS.ErrnoException;
          err.code = "ENOENT";
          throw err;
        }
        return diskFiles[relPath];
      };
      harness.api.writeFile = async (relPath: string, content: string) => {
        diskFiles[relPath] = content;
      };
      (globalThis as { window: { celestite: CelestiteApi } }).window = {
        celestite: harness.api,
      };

      let disposeRoot!: () => void;
      let workspace!: ReturnType<typeof createWorkspaceState>;
      let tabs!: ReturnType<typeof createTabManager>;

      createRoot((dispose) => {
        disposeRoot = dispose;
        workspace = createWorkspaceState({
          draftStorage: mockSessionStorage,
          draftPersistDelayMs: 5,
        });
        const resolver = createEditorResolver(dummyProviders);
        tabs = createTabManager(resolver, workspace);
        workspace.setOpenDocIdsProvider(() => tabs.getOpenDocIds());
      });

      await workspace.openWorkspace(rootPath);
      flush();

      return { workspace, tabs, dispose: disposeRoot };
    };

    // --- Session 1: User edits 4 tabs before Vite HMR / Ctrl+R reload ---
    const s1 = await mountWithSharedSession();
    try {
      for (const name of ["active.md", "conflict.md", "bg.md", "stale.md"]) {
        const doc = s1.workspace.documents.find((d) => d.name === name)!;
        s1.tabs.openFile(doc.id);
        await s1.workspace.ensureDocumentLoaded(doc.id);
      }
      flush();

      const active1 = s1.workspace.documents.find(
        (d) => d.name === "active.md",
      )!;
      const conflict1 = s1.workspace.documents.find(
        (d) => d.name === "conflict.md",
      )!;
      const bg1 = s1.workspace.documents.find((d) => d.name === "bg.md")!;
      const stale1 = s1.workspace.documents.find((d) => d.name === "stale.md")!;

      s1.workspace.updateContent(active1.id, "active v1 + unsaved typing");
      s1.workspace.updateContent(conflict1.id, "conflict v1 + unsaved typing");
      s1.workspace.updateContent(bg1.id, "bg v1 + background unsaved");
      s1.workspace.updateContent(stale1.id, "stale already synced on disk");
      flush();

      // Synchronous flush on beforeunload / pagehide / HMR dispose
      s1.workspace.flushUnsavedDraftsNow();
      expect(
        getUnsavedDraft(rootPath, "active.md", mockSessionStorage)?.content,
      ).toBe("active v1 + unsaved typing");
      expect(
        getUnsavedDraft(rootPath, "bg.md", mockSessionStorage)?.content,
      ).toBe("bg v1 + background unsaved");
    } finally {
      s1.dispose();
    }

    // While renderer is reloading:
    // - active.md & bg.md are unchanged on disk
    // - conflict.md ALSO changed externally on disk
    // - stale.md now matches the draft content on disk
    diskFiles["conflict.md"] = "conflict external v2";
    diskFiles["stale.md"] = "stale already synced on disk";

    // --- Session 2: Fresh renderer boot restores tabs & drafts ---
    const s2 = await mountWithSharedSession();
    try {
      // Restore tabs with active.md active and bg.md/conflict.md/stale.md in background
      s2.tabs.restoreTabs(
        [
          { path: "active.md", editorId: "plain-text", preview: false },
          { path: "conflict.md", editorId: "plain-text", preview: false },
          { path: "bg.md", editorId: "plain-text", preview: false },
          { path: "stale.md", editorId: "plain-text", preview: false },
        ],
        "active.md",
      );
      await new Promise((r) => setTimeout(r, 20));
      flush();

      const active2 = s2.workspace.documents.find(
        (d) => d.name === "active.md",
      )!;
      const conflict2 = s2.workspace.documents.find(
        (d) => d.name === "conflict.md",
      )!;
      const bg2 = s2.workspace.documents.find((d) => d.name === "bg.md")!;
      const stale2 = s2.workspace.documents.find((d) => d.name === "stale.md")!;

      // 1. Unchanged disk -> restored seamlessly as dirty with ZERO lost keystrokes
      expect(active2.loaded).toBe(true);
      expect(active2.content).toBe("active v1 + unsaved typing");
      expect(active2.savedContent).toBe("active v1");
      expect(isDocDirty(active2)).toBe(true);
      expect(active2.externalConflictContent).toBeNull();

      // 2. Background dirty tab -> preloaded automatically & recovered!
      expect(bg2.loaded).toBe(true);
      expect(bg2.content).toBe("bg v1 + background unsaved");
      expect(bg2.savedContent).toBe("bg v1");
      expect(isDocDirty(bg2)).toBe(true);

      // 3. Disk ALSO changed during reload -> draft preserved + conflict banner shown!
      expect(conflict2.loaded).toBe(true);
      expect(conflict2.content).toBe("conflict v1 + unsaved typing");
      expect(conflict2.savedContent).toBe("conflict v1");
      expect(isDocDirty(conflict2)).toBe(true);
      expect(conflict2.externalConflictContent).toBe("conflict external v2");

      // 4. Disk matches draft content -> stale draft cleared cleanly!
      expect(stale2.loaded).toBe(true);
      expect(stale2.content).toBe("stale already synced on disk");
      expect(isDocDirty(stale2)).toBe(false);
      expect(
        getUnsavedDraft(rootPath, "stale.md", mockSessionStorage),
      ).toBeNull();

      // 5. Saving active.md removes its draft immediately
      expect(await s2.workspace.saveDocument(active2.id)).toBe(true);
      flush();
      expect(isDocDirty(s2.workspace.getDocument(active2.id)!)).toBe(false);
      expect(
        getUnsavedDraft(rootPath, "active.md", mockSessionStorage),
      ).toBeNull();

      // 6. Reverting bg.md back to clean removes its draft immediately
      s2.workspace.updateContent(bg2.id, "bg v1");
      flush();
      expect(isDocDirty(s2.workspace.getDocument(bg2.id)!)).toBe(false);
      expect(getUnsavedDraft(rootPath, "bg.md", mockSessionStorage)).toBeNull();

      // 7. Reloading conflict.md from disk clears the last draft and removes storage key
      expect(await s2.workspace.reloadDocumentFromDisk(conflict2.id)).toBe(
        true,
      );
      flush();
      expect(
        getUnsavedDraft(rootPath, "conflict.md", mockSessionStorage),
      ).toBeNull();
      expect(storageMap.has(getDraftStorageKey(rootPath))).toBe(false);
    } finally {
      s2.dispose();
    }
  });

  it("notifies NotistClient when saveDocument saves .not, Notist.toml, or component assets, and on focus refreshFromDisk()", async () => {
    const { workspace, tabs, dispose } = await mountWorkspaceAndTabs({
      "notes/doc.md": "# plain markdown",
      "lib.not": "export const x = 1",
      "Notist.toml": '[dependencies]\ncomponents = { path = "./comp" }\n',
      "comp/components/pacing/index.js": "export default class {}",
    });
    try {
      await workspace.loadFolder("notes");
      await workspace.loadFolder("comp");
      await workspace.loadFolder("comp/components");
      await workspace.loadFolder("comp/components/pacing");
      flush();

      const mdDoc = workspace.documents.find((d) => d.name === "doc.md")!;
      const notDoc = workspace.documents.find((d) => d.name === "lib.not")!;
      const tomlDoc = workspace.documents.find(
        (d) => d.name === "Notist.toml",
      )!;
      const jsDoc = workspace.documents.find((d) => d.name === "index.js")!;

      for (const doc of [mdDoc, notDoc, tomlDoc, jsDoc]) {
        tabs.openFile(doc.id);
        await workspace.ensureDocumentLoaded(doc.id);
      }
      flush();

      let notistNotifications = 0;
      const unsub = getNotistClient().onDependencyChanged(() => {
        notistNotifications += 1;
      });

      // Saving a plain .md file does NOT trigger NotistClient dependency notification
      workspace.updateContent(mdDoc.id, "# updated markdown");
      expect(await workspace.saveDocument(mdDoc.id)).toBe(true);
      expect(notistNotifications).toBe(0);

      // Saving a .not file notifies NotistClient
      workspace.updateContent(notDoc.id, "export const x = 2");
      expect(await workspace.saveDocument(notDoc.id)).toBe(true);
      expect(notistNotifications).toBe(1);

      // Saving a component .js file notifies NotistClient
      workspace.updateContent(jsDoc.id, "export default class V2 {}");
      expect(await workspace.saveDocument(jsDoc.id)).toBe(true);
      expect(notistNotifications).toBe(2);

      // Saving Notist.toml notifies NotistClient
      workspace.updateContent(
        tomlDoc.id,
        '[dependencies]\ncomponents = { path = "./comp" }\n# edited\n',
      );
      expect(await workspace.saveDocument(tomlDoc.id)).toBe(true);
      expect(notistNotifications).toBe(3);

      // Focus fallback (refreshFromDisk with no event) triggers a lightweight notification
      await workspace.refreshFromDisk();
      expect(notistNotifications).toBe(4);

      unsub();
    } finally {
      dispose();
    }
  });
});
