import { describe, expect, test } from "bun:test";
import { createRoot, flush } from "solid-js";
import type { WorkspaceState } from "../store/workspace";
import type { NoteDocument } from "../types";
import { getMultiViewDocIds } from "./editorLayout";
import { createEditorResolver } from "./resolver";
import { createTabManager } from "./tabs";
import type { EditorProviderDefinition } from "./types";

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
