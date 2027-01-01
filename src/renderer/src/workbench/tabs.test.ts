import { describe, expect, test } from "bun:test";
import { createRoot, flush } from "solid-js";
import type { WorkspaceState } from "../store/workspace";
import type { NoteDocument } from "../types";
import { getMultiViewDocIds } from "./editorLayout";
import { createEditorResolver } from "./resolver";
import { createTabManager } from "./tabs";
import type {
  DynamicEditorProviderSource,
  EditorProviderDefinition,
} from "./types";

const MOCK_PROVIDERS: readonly EditorProviderDefinition[] = [
  {
    id: "notist",
    label: "Notist",
    role: "default",
    extensions: ["md"],
    render: () =>
      null as unknown as ReturnType<EditorProviderDefinition["render"]>,
  },
  {
    id: "markdown",
    label: "Markdown",
    role: "option",
    extensions: ["md"],
    render: () =>
      null as unknown as ReturnType<EditorProviderDefinition["render"]>,
  },
  {
    id: "notist-ir",
    label: "Notist IR",
    role: "option",
    isTextEditor: false,
    extensions: ["md"],
    render: () =>
      null as unknown as ReturnType<EditorProviderDefinition["render"]>,
  },
  {
    id: "plain-text",
    label: "Plain text",
    role: "fallback",
    render: () =>
      null as unknown as ReturnType<EditorProviderDefinition["render"]>,
  },
];

function makeDoc(id: string, name: string, folder = ""): NoteDocument {
  return {
    id,
    name,
    folder,
    content: `# ${name}\n`,
    savedContent: `# ${name}\n`,
    loaded: true,
    updatedAt: 0,
  };
}

function makeMockWorkspace(docs: NoteDocument[]) {
  const byId = new Map(docs.map((d) => [d.id, d]));
  const removedOrphans: string[] = [];
  const workspace = {
    documents: docs,
    rootPath: () => "/mock-vault",
    getDocument: (id: string) => byId.get(id),
    ensureDocumentByPath: async (relPath: string) =>
      docs.find(
        (d) => (d.folder ? `${d.folder}/${d.name}` : d.name) === relPath,
      ),
    ensureDocumentLoaded: async () => {},
    reconcileDocumentFromDisk: async () => {},
    removeOrphanedDocument: (id: string) => {
      removedOrphans.push(id);
    },
    hasUnsavedDraft: () => false,
  } as unknown as WorkspaceState;
  return { workspace, removedOrphans };
}

function withTabManager(
  docs: NoteDocument[],
  fn: (
    tabs: ReturnType<typeof createTabManager>,
    ctx: { removedOrphans: string[]; workspace: WorkspaceState },
  ) => void,
) {
  const { workspace, removedOrphans } = makeMockWorkspace(docs);
  const resolver = createEditorResolver(MOCK_PROVIDERS);
  createRoot((dispose) => {
    try {
      const tabs = createTabManager(resolver, workspace);
      fn(tabs, { removedOrphans, workspace });
    } finally {
      dispose();
    }
  });
}

describe("TabManager view-switcher drag & multi-view tabs", () => {
  test("dragging a view button to pane right splits and opens new independent view tab", () => {
    const doc = makeDoc("doc-1", "文案.md");
    withTabManager([doc], (tabs) => {
      tabs.openFile(doc.id);
      flush();
      expect(Object.keys(tabs.layoutState().panes)).toEqual(["pane-1"]);
      const initialTab = tabs.getPaneActiveTab("pane-1")!;
      expect(initialTab.editorId).toBe("notist");

      tabs.startDragView(
        {
          sourcePaneId: "pane-1",
          sourceTabId: initialTab.id,
          docId: doc.id,
          editorId: "plain-text",
          editorLabel: "Plain text",
          docName: doc.name,
        },
        { x: 640, y: 200 },
      );
      flush();

      expect(tabs.draggingView()?.editorId).toBe("plain-text");
      expect(tabs.viewDragPos()).toEqual({ x: 640, y: 200 });
      expect(tabs.canDropOnPane("pane-1", "right")).toBe(true);
      expect(tabs.canDropOnPane("pane-1", "center")).toBe(true);

      tabs.commitDrop({ kind: "pane", paneId: "pane-1", position: "right" });
      flush();

      expect(tabs.draggingView()).toBeNull();
      expect(tabs.viewDragPos()).toBeNull();
      const paneIds = Object.keys(tabs.layoutState().panes);
      expect(paneIds.length).toBe(2);
      const [leftPaneId, rightPaneId] = paneIds;
      expect(tabs.layoutState().activePaneId).toBe(rightPaneId);

      // Original tab remains Notist; new split tab is Plain text on the same document
      const leftTab = tabs.getPaneActiveTab(leftPaneId)!;
      const rightTab = tabs.getPaneActiveTab(rightPaneId)!;
      expect(leftTab.id).toBe(initialTab.id);
      expect(leftTab.editorId).toBe("notist");
      expect(leftTab.target.docId).toBe(doc.id);

      expect(rightTab.id).not.toBe(initialTab.id);
      expect(rightTab.editorId).toBe("plain-text");
      expect(rightTab.target.docId).toBe(doc.id);
      expect(getMultiViewDocIds(tabs.layoutState()).has(doc.id)).toBe(true);
    });
  });

  test("dragging the currently active view button to split opens a second pane with the same view", () => {
    const doc = makeDoc("doc-1", "notes.md");
    withTabManager([doc], (tabs) => {
      tabs.openFile(doc.id);
      flush();
      const initialTab = tabs.getPaneActiveTab("pane-1")!;

      tabs.startDragView({
        sourcePaneId: "pane-1",
        sourceTabId: initialTab.id,
        docId: doc.id,
        editorId: "notist",
        editorLabel: "Notist",
        docName: doc.name,
      });
      flush();

      // Self-center is blocked (already active pinned Notist), self-right is allowed
      expect(tabs.canDropOnPane("pane-1", "center")).toBe(false);
      expect(tabs.canDropOnPane("pane-1", "right")).toBe(true);

      tabs.commitDrop({ kind: "pane", paneId: "pane-1", position: "right" });
      flush();

      const state = tabs.layoutState();
      expect(Object.keys(state.panes).length).toBe(2);
      expect(tabs.getPaneActiveTab("pane-1")?.editorId).toBe("notist");
      expect(tabs.getPaneActiveTab(state.activePaneId)?.editorId).toBe(
        "notist",
      );
    });
  });

  test("dragging a view button to the current pane TabBar creates a new tab without mutating the original tab", () => {
    const doc = makeDoc("doc-1", "文案.md");
    withTabManager([doc], (tabs) => {
      tabs.openFile(doc.id);
      flush();
      const originalTab = tabs.getPaneActiveTab("pane-1")!;

      tabs.startDragView({
        sourcePaneId: "pane-1",
        sourceTabId: originalTab.id,
        docId: doc.id,
        editorId: "notist-ir",
        editorLabel: "Notist IR",
        docName: doc.name,
      });
      flush();

      tabs.commitDrop({ kind: "tabbar", paneId: "pane-1", insertIndex: 1 });
      flush();

      const paneTabs = tabs.getPane("pane-1")!.tabs;
      expect(paneTabs.length).toBe(2);
      expect(paneTabs[0].id).toBe(originalTab.id);
      expect(paneTabs[0].editorId).toBe("notist");
      expect(paneTabs[1].editorId).toBe("notist-ir");
      expect(paneTabs[1].target.docId).toBe(doc.id);
      expect(tabs.getPaneActiveTab("pane-1")?.id).toBe(paneTabs[1].id);

      // Dragging Plain text to index 0 inserts before Notist
      tabs.startDragView({
        sourcePaneId: "pane-1",
        sourceTabId: paneTabs[1].id,
        docId: doc.id,
        editorId: "plain-text",
        editorLabel: "Plain text",
        docName: doc.name,
      });
      flush();
      tabs.commitDrop({ kind: "tabbar", paneId: "pane-1", insertIndex: 0 });
      flush();

      const updatedTabs = tabs.getPane("pane-1")!.tabs;
      expect(updatedTabs.map((t) => t.editorId)).toEqual([
        "plain-text",
        "notist",
        "notist-ir",
      ]);
      expect(tabs.getPaneActiveTab("pane-1")?.editorId).toBe("plain-text");
    });
  });

  test("dragging a view button to pane center opens a new tab in that pane without replacing original", () => {
    const doc = makeDoc("doc-1", "notes.md");
    withTabManager([doc], (tabs) => {
      tabs.openFile(doc.id);
      flush();
      const tab1 = tabs.getPaneActiveTab("pane-1")!;

      tabs.startDragView({
        sourcePaneId: "pane-1",
        sourceTabId: tab1.id,
        docId: doc.id,
        editorId: "markdown",
        editorLabel: "Markdown",
        docName: doc.name,
      });
      flush();
      expect(tabs.canDropOnPane("pane-1", "center")).toBe(true);
      tabs.commitDrop({ kind: "pane", paneId: "pane-1", position: "center" });
      flush();

      expect(tabs.getPane("pane-1")!.tabs.map((t) => t.editorId)).toEqual([
        "notist",
        "markdown",
      ]);
      expect(tabs.getPaneActiveTab("pane-1")?.editorId).toBe("markdown");
    });
  });

  test("dragging a view button to root outer edge in multi-pane mode wraps root split", () => {
    const doc = makeDoc("doc-1", "notes.md");
    withTabManager([doc], (tabs) => {
      tabs.openFile(doc.id);
      flush();
      const tab1 = tabs.getPaneActiveTab("pane-1")!;

      tabs.startDragView({
        sourcePaneId: "pane-1",
        sourceTabId: tab1.id,
        docId: doc.id,
        editorId: "plain-text",
        editorLabel: "Plain text",
        docName: doc.name,
      });
      flush();
      expect(tabs.canDropOnRoot()).toBe(false);
      tabs.commitDrop({ kind: "pane", paneId: "pane-1", position: "right" });
      flush();

      tabs.startDragView({
        sourcePaneId: "pane-1",
        sourceTabId: tab1.id,
        docId: doc.id,
        editorId: "notist-ir",
        editorLabel: "Notist IR",
        docName: doc.name,
      });
      flush();
      expect(tabs.canDropOnRoot()).toBe(true);
      tabs.commitDrop({ kind: "root", position: "bottom" });
      flush();

      const state = tabs.layoutState();
      expect(Object.keys(state.panes).length).toBe(3);
      expect(tabs.getPaneActiveTab(state.activePaneId)?.editorId).toBe(
        "notist-ir",
      );
      expect(state.root.type).toBe("split");
      if (state.root.type === "split") {
        expect(state.root.direction).toBe("vertical");
      }
    });
  });

  test("cancelling a view drag leaves tabs and active editor untouched", () => {
    const doc = makeDoc("doc-1", "notes.md");
    withTabManager([doc], (tabs) => {
      tabs.openFile(doc.id);
      flush();
      const before = tabs.layoutState();

      tabs.startDragView({
        sourcePaneId: "pane-1",
        sourceTabId: tabs.getPaneActiveTab("pane-1")!.id,
        docId: doc.id,
        editorId: "markdown",
        editorLabel: "Markdown",
        docName: doc.name,
      });
      tabs.setDropTarget({ kind: "pane", paneId: "pane-1", position: "right" });
      tabs.endAllDrags();
      flush();

      expect(tabs.draggingView()).toBeNull();
      expect(tabs.dropTarget()).toBeNull();
      expect(tabs.layoutState()).toBe(before);
      expect(tabs.getPaneActiveTab("pane-1")?.editorId).toBe("notist");
    });
  });

  test("normal openFile preserves deduplication and keeps active view tab when clicking same file", () => {
    const docA = makeDoc("doc-a", "a.md");
    const docB = makeDoc("doc-b", "b.md");
    withTabManager([docA, docB], (tabs) => {
      tabs.openFile(docA.id);
      flush();
      const origTabId = tabs.getPaneActiveTab("pane-1")!.id;

      // Open a second view of docA via view drag
      tabs.startDragView({
        sourcePaneId: "pane-1",
        sourceTabId: origTabId,
        docId: docA.id,
        editorId: "notist-ir",
        editorLabel: "Notist IR",
        docName: docA.name,
      });
      tabs.commitDrop({ kind: "tabbar", paneId: "pane-1", insertIndex: 1 });
      flush();
      const irTabId = tabs.getPaneActiveTab("pane-1")!.id;
      expect(tabs.getPane("pane-1")!.tabs.length).toBe(2);

      // Clicking docA in FileTree while docA [Notist IR] is active stays on docA [Notist IR] and does not duplicate
      tabs.openFile(docA.id, { preview: true });
      flush();
      expect(tabs.getPane("pane-1")!.tabs.length).toBe(2);
      expect(tabs.getPaneActiveTab("pane-1")?.id).toBe(irTabId);

      // Clicking docB opens docB; clicking docA again focuses existing docA tab without creating a 3rd
      tabs.openFile(docB.id);
      flush();
      expect(tabs.getPane("pane-1")!.tabs.length).toBe(3);
      tabs.openFile(docA.id);
      flush();
      expect(tabs.getPane("pane-1")!.tabs.length).toBe(3);
      expect(tabs.getPaneActiveTab("pane-1")?.target.docId).toBe(docA.id);
    });
  });

  test("closing one view tab keeps shared document alive and persists multi-view layout", () => {
    const doc = makeDoc("doc-1", "文案.md");
    withTabManager([doc], (tabs, { removedOrphans, workspace }) => {
      tabs.openFile(doc.id);
      flush();
      const firstTabId = tabs.getPaneActiveTab("pane-1")!.id;

      tabs.startDragView({
        sourcePaneId: "pane-1",
        sourceTabId: firstTabId,
        docId: doc.id,
        editorId: "plain-text",
        editorLabel: "Plain text",
        docName: doc.name,
      });
      tabs.commitDrop({ kind: "tabbar", paneId: "pane-1", insertIndex: 1 });
      flush();
      const secondTabId = tabs.getPaneActiveTab("pane-1")!.id;

      // Serialize & restore preserves both views in the same pane
      const serialized = tabs.serializeTabs();
      const resolver = createEditorResolver(MOCK_PROVIDERS);
      createRoot((dispose) => {
        try {
          const restored = createTabManager(resolver, workspace);
          restored.restoreTabs(
            serialized.tabs,
            serialized.activeTabPath,
            serialized.editorLayout,
          );
          flush();
          const restoredActivePaneId = restored.layoutState().activePaneId;
          const restoredPane = restored.getPane(restoredActivePaneId)!;
          expect(restoredPane.tabs.map((t) => t.editorId)).toEqual([
            "notist",
            "plain-text",
          ]);
          expect(
            restored.getPaneActiveTab(restoredActivePaneId)?.editorId,
          ).toBe("plain-text");
        } finally {
          dispose();
        }
      });

      // Closing the second tab does not orphan the document while the first remains open
      expect(tabs.getUnreferencedDocIdsAfterClose([secondTabId])).toEqual([]);
      tabs.closeTab(secondTabId);
      flush();
      expect(removedOrphans).toEqual([]);
      expect(tabs.getPane("pane-1")!.tabs.map((t) => t.editorId)).toEqual([
        "notist",
      ]);

      // Closing the last remaining tab removes the orphaned document
      expect(tabs.getUnreferencedDocIdsAfterClose([firstTabId])).toEqual([
        doc.id,
      ]);
      tabs.closeTab(firstTabId);
      flush();
      expect(removedOrphans).toEqual([doc.id]);
    });
  });
});

describe("TabManager per-file provider persistence", () => {
  test("remembers switched provider across close/reopen and deletes key when switched back to static default", () => {
    const doc = makeDoc("doc-1", "notes.md", "docs");
    withTabManager([doc], (tabs) => {
      tabs.openFile(doc.id);
      flush();
      const tabId = tabs.getPaneActiveTab("pane-1")!.id;
      expect(tabs.getPaneActiveTab("pane-1")?.editorId).toBe("notist");
      expect(tabs.fileProviders()).toEqual({});

      // Switch to Plain text -> remembered
      tabs.switchTabEditor(tabId, "plain-text");
      flush();
      expect(tabs.fileProviders()).toEqual({ "docs/notes.md": "plain-text" });

      // Close tab and reopen -> automatically restores Plain text
      tabs.closeTab(tabId);
      flush();
      tabs.openFile(doc.id);
      flush();
      const reopenedTab = tabs.getPaneActiveTab("pane-1")!;
      expect(reopenedTab.editorId).toBe("plain-text");

      // Close all tabs keeps vault fileProviders intact
      tabs.closeAllTabs();
      flush();
      expect(tabs.fileProviders()).toEqual({ "docs/notes.md": "plain-text" });

      // Reopen, switch back to default Notist -> key is deleted
      tabs.openFile(doc.id);
      flush();
      tabs.switchTabEditor(tabs.getPaneActiveTab("pane-1")!.id, "notist");
      flush();
      expect(tabs.fileProviders()).toEqual({});

      // Close and reopen -> opens in Notist
      tabs.closeTab(tabs.getPaneActiveTab("pane-1")!.id);
      flush();
      tabs.openFile(doc.id);
      flush();
      expect(tabs.getPaneActiveTab("pane-1")?.editorId).toBe("notist");
    });
  });

  test("split/drag view actions do not overwrite primary remembered provider, while rememberEditor does", () => {
    const doc = makeDoc("doc-1", "spec.md");
    withTabManager([doc], (tabs) => {
      // Explicit "Open as Markdown" remembers Markdown
      tabs.openFile(doc.id, { editorId: "markdown", rememberEditor: true });
      flush();
      expect(tabs.fileProviders()).toEqual({ "spec.md": "markdown" });

      // Ctrl+Click / openSplitEditor to Notist IR does NOT overwrite Markdown
      tabs.openSplitEditor(doc.id, "notist-ir", "right");
      flush();
      expect(tabs.fileProviders()).toEqual({ "spec.md": "markdown" });

      // Dragging view to TabBar / split pane does NOT overwrite Markdown
      const paneId = tabs.activePaneId();
      const activeTab = tabs.getPaneActiveTab(paneId)!;
      tabs.startDragView({
        sourcePaneId: paneId,
        sourceTabId: activeTab.id,
        docId: doc.id,
        editorId: "plain-text",
        editorLabel: "Plain text",
        docName: doc.name,
      });
      tabs.commitDrop({ kind: "pane", paneId, position: "right" });
      flush();
      expect(tabs.fileProviders()).toEqual({ "spec.md": "markdown" });

      // Closing all tabs and reopening restores Markdown
      tabs.closeAllTabs();
      flush();
      tabs.openFile(doc.id);
      flush();
      expect(tabs.getPaneActiveTab("pane-1")?.editorId).toBe("markdown");
    });
  });

  test("openLocation with preferTextEditorPane skips non-text remembered provider without overwriting it", async () => {
    const doc = makeDoc("doc-1", "timeline.md");
    const { workspace } = makeMockWorkspace([doc]);
    const resolver = createEditorResolver(MOCK_PROVIDERS);
    await new Promise<void>((resolve) => {
      createRoot((dispose) => {
        const tabs = createTabManager(resolver, workspace);
        tabs.restoreFileProviders({ "timeline.md": "notist-ir" });
        flush();

        // Jump to line with preferTextEditorPane while file is closed
        tabs.openLocation("timeline.md", 10, 2, {
          preferTextEditorPane: true,
          highlightFlash: true,
        });
        queueMicrotask(() => {
          flush();
          const opened = tabs.getPaneActiveTab(tabs.activePaneId());
          expect(opened?.editorId).toBe("notist");
          // Persisted non-text preference remains untouched
          expect(tabs.fileProviders()).toEqual({ "timeline.md": "notist-ir" });

          // If remembered provider IS a text editor (markdown), honor it
          tabs.closeAllTabs();
          tabs.restoreFileProviders({ "timeline.md": "markdown" });
          flush();
          tabs.openLocation("timeline.md", 5, 0, {
            preferTextEditorPane: true,
          });
          queueMicrotask(() => {
            flush();
            expect(tabs.getPaneActiveTab(tabs.activePaneId())?.editorId).toBe(
              "markdown",
            );
            dispose();
            resolve();
          });
        });
      });
    });
  });

  test("synchronously restores placeholder dynamic package view before discovery completes", () => {
    const doc = makeDoc("doc-1", "roadmap.md");
    const { workspace } = makeMockWorkspace([doc]);
    const dynamicSource: DynamicEditorProviderSource = {
      getProvidersForDoc: () => [],
      getProviderById: (editorId) =>
        editorId.startsWith("notist-pkg-view:")
          ? {
              id: editorId,
              label: editorId.split(":").pop() ?? editorId,
              role: "option",
              isTextEditor: false,
              canOpen: (d) => !d.virtualUri && d.name.endsWith(".md"),
              render: () =>
                null as unknown as ReturnType<
                  EditorProviderDefinition["render"]
                >,
            }
          : undefined,
    };
    const resolver = createEditorResolver(MOCK_PROVIDERS, {
      dynamicSources: [dynamicSource],
    });
    createRoot((dispose) => {
      try {
        const tabs = createTabManager(resolver, workspace);
        tabs.restoreFileProviders({
          "roadmap.md": "notist-pkg-view:view:timeline",
        });
        flush();

        // Opening before discoverDocumentViews resolves still mounts the package view placeholder
        tabs.openFile(doc.id);
        flush();
        expect(tabs.getPaneActiveTab("pane-1")?.editorId).toBe(
          "notist-pkg-view:view:timeline",
        );

        // Switching back to notist (e.g. authoritative fallback) clears stale preference
        tabs.switchTabEditor(tabs.getPaneActiveTab("pane-1")!.id, "notist");
        flush();
        expect(tabs.fileProviders()).toEqual({});
      } finally {
        dispose();
      }
    });
  });

  test("migrates and cleans fileProviders on rename, folder move, extension change, and delete", () => {
    const docA = makeDoc("doc-a", "note.md", "sub");
    const docB = makeDoc("doc-b", "renamed.txt", "sub");
    const docC = makeDoc("doc-c", "keep.md", "other");
    withTabManager([docA, docB, docC], (tabs) => {
      tabs.restoreFileProviders({
        "sub/note.md": "plain-text",
        "sub/old.md": "markdown",
        "other/keep.md": "notist-ir",
      });
      flush();

      // Extension change to .txt: "markdown" cannot open .txt -> dropped
      tabs.handlePathsRenamed("sub/old.md", "sub/renamed.txt", false);
      flush();
      expect(tabs.fileProviders()).toEqual({
        "sub/note.md": "plain-text",
        "other/keep.md": "notist-ir",
      });

      // Folder rename migrates prefix
      tabs.handlePathsRenamed("sub", "archive/sub", true);
      flush();
      expect(tabs.fileProviders()).toEqual({
        "archive/sub/note.md": "plain-text",
        "other/keep.md": "notist-ir",
      });

      // Folder delete removes prefix entries only
      tabs.handlePathsDeleted("archive", true);
      flush();
      expect(tabs.fileProviders()).toEqual({
        "other/keep.md": "notist-ir",
      });

      // Single file delete
      tabs.handlePathsDeleted("other/keep.md", false);
      flush();
      expect(tabs.fileProviders()).toEqual({});
    });
  });

  test("enforces 300-entry LRU bound and skips virtual documents", () => {
    const docs: NoteDocument[] = [];
    for (let i = 0; i < 305; i += 1) {
      docs.push(makeDoc(`doc-${i}`, `d${i}.md`));
    }
    const virtualDoc: NoteDocument = {
      ...makeDoc("v-1", "builtin.not"),
      virtualUri: "notist-builtin:///std/lib.not",
      readOnly: true,
    };
    docs.push(virtualDoc);

    withTabManager(docs, (tabs) => {
      for (let i = 0; i < 305; i += 1) {
        tabs.openFile(`doc-${i}`, {
          editorId: "plain-text",
          rememberEditor: true,
        });
        tabs.closeAllTabs();
      }
      // Virtual doc switch must not be persisted
      tabs.openFile("v-1", { editorId: "plain-text", rememberEditor: true });
      flush();

      const fp = tabs.fileProviders();
      const keys = Object.keys(fp);
      expect(keys).toHaveLength(300);
      expect(fp["d0.md"]).toBeUndefined();
      expect(fp["d4.md"]).toBeUndefined();
      expect(fp["d5.md"]).toBe("plain-text");
      expect(fp["d304.md"]).toBe("plain-text");
      expect(fp["builtin.not"]).toBeUndefined();
    });
  });
});
