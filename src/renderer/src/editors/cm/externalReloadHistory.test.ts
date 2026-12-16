import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { history, redo, undo } from "@codemirror/commands";
import {
  Compartment,
  EditorState,
  type Transaction,
  type TransactionSpec,
} from "@codemirror/state";
import {
  createExternalReloadTransactionSpec,
  isProgrammaticDocSync,
} from "./extensions";

/**
 * Lightweight headless CM6 editor harness mirroring CodeMirrorSurface's
 * transaction, compartment, and onChange/dirty semantics without needing a DOM.
 */
function createHeadlessEditor(initialDoc: string) {
  let featureCompartment = new Compartment();
  let listenerCompartment = new Compartment();
  let savedContent = initialDoc;
  let onChangeEvents: string[] = [];

  let state = EditorState.create({
    doc: initialDoc,
    extensions: [
      history(),
      featureCompartment.of([]),
      listenerCompartment.of([]),
    ],
  });

  const dispatch = (spec: TransactionSpec): Transaction => {
    const tr = state.update(spec);
    state = tr.state;
    if (tr.docChanged && !isProgrammaticDocSync([tr])) {
      onChangeEvents.push(state.doc.toString());
    }
    return tr;
  };

  const applyExternalReload = (nextContent: string): Transaction | null => {
    const spec = createExternalReloadTransactionSpec(state, nextContent);
    if (!spec) return null;
    const tr = dispatch(spec);
    savedContent = nextContent;
    return tr;
  };

  const runUndo = (): boolean => {
    return undo({
      state,
      dispatch: (tr) => {
        state = tr.state;
        if (tr.docChanged && !isProgrammaticDocSync([tr])) {
          onChangeEvents.push(state.doc.toString());
        }
      },
    });
  };

  const runRedo = (): boolean => {
    return redo({
      state,
      dispatch: (tr) => {
        state = tr.state;
        if (tr.docChanged && !isProgrammaticDocSync([tr])) {
          onChangeEvents.push(state.doc.toString());
        }
      },
    });
  };

  return {
    get state() {
      return state;
    },
    get doc() {
      return state.doc.toString();
    },
    get dirty() {
      return state.doc.toString() !== savedContent;
    },
    get savedContent() {
      return savedContent;
    },
    get onChangeEvents() {
      return onChangeEvents;
    },
    get compartments() {
      return { featureCompartment, listenerCompartment };
    },
    save() {
      savedContent = state.doc.toString();
    },
    clearOnChangeEvents() {
      onChangeEvents = [];
    },
    dispatch,
    applyExternalReload,
    undo: runUndo,
    redo: runRedo,
    snapshot() {
      return {
        state,
        featureCompartment,
        listenerCompartment,
      };
    },
    restoreFromSnapshot(
      snap: {
        state: EditorState;
        featureCompartment: Compartment;
        listenerCompartment: Compartment;
      },
      latestDiskContent: string,
    ) {
      // Mirrors CodeMirrorSurface onSettled restoration:
      // 1. Always restore cached state (preserving full undo/redo history)
      // 2. Rebind compartments
      // 3. Dispatch isolated external-reload diff if content changed while inactive
      state = snap.state;
      featureCompartment = snap.featureCompartment;
      listenerCompartment = snap.listenerCompartment;

      dispatch({
        effects: [
          featureCompartment.reconfigure([]),
          listenerCompartment.reconfigure([]),
        ],
      });

      const catchUpSpec = createExternalReloadTransactionSpec(
        state,
        latestDiskContent,
      );
      if (catchUpSpec) {
        dispatch(catchUpSpec);
      }
      savedContent = latestDiskContent;
    },
  };
}

describe("CM6 external reload undo/redo history preservation", () => {
  it("preserves full undo/redo stack across foreground external reload without marking tab dirty", () => {
    const editor = createHeadlessEditor("hello\nworld\n");

    // User makes an edit and saves
    editor.dispatch({
      changes: { from: 5, to: 5, insert: " user" },
      selection: { anchor: 10 },
    });
    expect(editor.doc).toBe("hello user\nworld\n");
    expect(editor.dirty).toBe(true);

    editor.save();
    editor.clearOnChangeEvents();
    expect(editor.dirty).toBe(false);

    // Foreground external reload replaces a large region of the document
    const reloadTr = editor.applyExternalReload(
      "completely rewritten\nfrom external tool\n",
    );
    expect(reloadTr).not.toBeNull();
    expect(isProgrammaticDocSync([reloadTr!])).toBe(true);
    expect(editor.onChangeEvents).toEqual([]);
    expect(editor.dirty).toBe(false);
    expect(editor.doc).toBe("completely rewritten\nfrom external tool\n");

    // 1st Undo reverts the external reload back to pre-reload text and marks dirty
    expect(editor.undo()).toBe(true);
    expect(editor.doc).toBe("hello user\nworld\n");
    expect(editor.dirty).toBe(true);
    expect(editor.onChangeEvents).toEqual(["hello user\nworld\n"]);

    // 2nd Undo continues undoing the user's pre-reload edit intact
    expect(editor.undo()).toBe(true);
    expect(editor.doc).toBe("hello\nworld\n");
    expect(editor.dirty).toBe(true);

    // Redo restores user's edit, then external reload cleanly
    expect(editor.redo()).toBe(true);
    expect(editor.doc).toBe("hello user\nworld\n");

    expect(editor.redo()).toBe(true);
    expect(editor.doc).toBe("completely rewritten\nfrom external tool\n");
    expect(editor.dirty).toBe(false);
  });

  it("allows undoing manual Reload from disk to recover unsaved user edits", () => {
    const editor = createHeadlessEditor("baseline text");

    // User makes unsaved edits (dirty)
    editor.dispatch({
      changes: { from: 13, to: 13, insert: " + precious unsaved notes" },
    });
    expect(editor.doc).toBe("baseline text + precious unsaved notes");
    expect(editor.dirty).toBe(true);
    editor.clearOnChangeEvents();

    // User clicks "Reload from disk"
    editor.applyExternalReload("external disk version");
    expect(editor.doc).toBe("external disk version");
    expect(editor.dirty).toBe(false);
    expect(editor.onChangeEvents).toEqual([]);

    // Undo recovers the user's pre-reload unsaved edits!
    expect(editor.undo()).toBe(true);
    expect(editor.doc).toBe("baseline text + precious unsaved notes");
    expect(editor.dirty).toBe(true);

    // Second undo returns to baseline
    expect(editor.undo()).toBe(true);
    expect(editor.doc).toBe("baseline text");

    // Redo back to unsaved edits and disk reload
    expect(editor.redo()).toBe(true);
    expect(editor.doc).toBe("baseline text + precious unsaved notes");
    expect(editor.redo()).toBe(true);
    expect(editor.doc).toBe("external disk version");
    expect(editor.dirty).toBe(false);
  });

  it("preserves cached EditorState undo history when a background tab changes externally on disk", () => {
    const editor = createHeadlessEditor("line1\nline2\nline3\n");

    // User performs two distinct edits (separated by >500ms or isolated) and saves
    editor.dispatch({
      changes: { from: 5, to: 5, insert: "-a" },
      selection: { anchor: 7 },
    });
    // Force a new history group via timestamp gap
    editor.dispatch({
      changes: { from: 13, to: 13, insert: "-b" },
      selection: { anchor: 15 },
      annotations: [],
      // Ensure separate undo group by moving selection / non-adjacent edit
    });
    expect(editor.doc).toBe("line1-a\nline2-b\nline3\n");
    editor.save();

    // Tab becomes inactive -> snapshot cached
    const cachedSnapshot = editor.snapshot();

    // File changes externally on disk while tab is inactive
    const externalDiskText = "line1-a\nline2-external-update\nline3\nline4\n";

    // Tab becomes active again -> mount restores cached state + catch-up reload
    editor.clearOnChangeEvents();
    editor.restoreFromSnapshot(cachedSnapshot, externalDiskText);

    // Zero spurious onChange / dirty flags during mount catch-up
    expect(editor.onChangeEvents).toEqual([]);
    expect(editor.dirty).toBe(false);
    expect(editor.doc).toBe(externalDiskText);
    expect(editor.state.selection.main.anchor).toBeGreaterThanOrEqual(0);
    expect(editor.state.selection.main.anchor).toBeLessThanOrEqual(
      externalDiskText.length,
    );

    // 1st Undo reverts the background external change
    expect(editor.undo()).toBe(true);
    expect(editor.doc).toBe("line1-a\nline2-b\nline3\n");
    expect(editor.dirty).toBe(true);

    // 2nd & 3rd Undo continue through the pre-deactivation undo history intact!
    expect(editor.undo()).toBe(true);
    expect(editor.doc).toBe("line1-a\nline2\nline3\n");

    expect(editor.undo()).toBe(true);
    expect(editor.doc).toBe("line1\nline2\nline3\n");

    // Redo steps back forward all the way to the external reload
    expect(editor.redo()).toBe(true);
    expect(editor.doc).toBe("line1-a\nline2\nline3\n");
    expect(editor.redo()).toBe(true);
    expect(editor.doc).toBe("line1-a\nline2-b\nline3\n");
    expect(editor.redo()).toBe(true);
    expect(editor.doc).toBe(externalDiskText);
    expect(editor.dirty).toBe(false);
  });

  it("isolates external reload on both sides so adjacent rapid typing never merges into it", () => {
    const editor = createHeadlessEditor("abc");

    // Rapid typing right before reload (adjacent at end of doc)
    editor.dispatch({ changes: { from: 3, to: 3, insert: "d" } });
    expect(editor.doc).toBe("abcd");

    // External reload immediately after (adjacent at end of doc)
    editor.applyExternalReload("abcde");
    expect(editor.doc).toBe("abcde");

    // Rapid typing immediately after reload (adjacent at end of doc)
    editor.dispatch({ changes: { from: 5, to: 5, insert: "f" } });
    expect(editor.doc).toBe("abcdef");

    // Three separate undo steps: post-reload typing, external reload, pre-reload typing
    expect(editor.undo()).toBe(true);
    expect(editor.doc).toBe("abcde");
    expect(editor.undo()).toBe(true);
    expect(editor.doc).toBe("abcd");
    expect(editor.undo()).toBe(true);
    expect(editor.doc).toBe("abc");
  });

  it("enforces CodeMirrorSurface invariants for isolated external reload and cached state restoration", () => {
    const surfaceSrc = readFileSync(
      resolve(import.meta.dir, "CodeMirrorSurface.tsx"),
      "utf-8",
    );
    expect(surfaceSrc).toContain("createExternalReloadTransactionSpec");
    expect(surfaceSrc).not.toContain(
      "ExternalReloadAnnotation.of(true),\n        Transaction.addToHistory.of(false)",
    );
    expect(surfaceSrc).not.toContain(
      "cached!.state.doc.toString() === props.content",
    );
    expect(surfaceSrc).toContain("view.composing");
  });
});
