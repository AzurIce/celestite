import { EditorSelection, EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { describe, expect, test } from "bun:test";
import {
  buildPushContextHeader,
  createAutoSelectionChipFromEditor,
} from "../../orca/contextBuilder";
import {
  activeEditorSnapshot,
  buildActiveEditorSnapshot,
  clearActiveEditorSnapshotIfDoc,
  updateActiveEditorSnapshot,
} from "../../orca/editorSnapshot";
import {
  embeddedSelectionField,
  hasEmbeddedSelectionEffect,
  setEmbeddedSelectionEffect,
} from "./embeddedSelection";
import { computeTextMetrics } from "./extensions";
import { createTablePreviewExtension } from "./tablePreview";

class MockElement {
  tagName: string;
  className = "";
  dataset: Record<string, string> = {};
  children: MockElement[] = [];
  parentNode: MockElement | null = null;
  style: Record<string, string> & {
    setProperty: (k: string, v: string) => void;
    removeProperty: (k: string) => void;
  };
  title = "";
  type = "";
  rows = 1;
  spellcheck = false;
  value = "";
  selectionStart = 0;
  selectionEnd = 0;
  selectionDirection: "forward" | "backward" | "none" = "forward";
  scrollHeight = 22;
  isConnected = true;
  private _textContent = "";
  private listeners = new Map<string, Array<(e: unknown) => void>>();
  private classes = new Set<string>();
  classList: {
    add: (...names: string[]) => void;
    remove: (...names: string[]) => void;
    contains: (name: string) => boolean;
  };

  constructor(tag: string) {
    this.tagName = tag.toUpperCase();
    const styleObj: Record<string, string> = {};
    this.style = Object.assign(styleObj, {
      setProperty: (k: string, v: string) => {
        styleObj[k] = v;
      },
      removeProperty: (k: string) => {
        delete styleObj[k];
      },
    });
    this.classList = {
      add: (...names: string[]) => {
        for (const n of names) this.classes.add(n);
      },
      remove: (...names: string[]) => {
        for (const n of names) this.classes.delete(n);
      },
      contains: (name: string) => this.classes.has(name),
    };
  }

  get textContent(): string {
    if (this.children.length === 0) return this._textContent;
    return this.children.map((c) => c.textContent).join("");
  }

  set textContent(v: string) {
    this._textContent = v;
    this.children = [];
  }

  set innerHTML(v: string) {
    this._textContent = v;
  }

  hasChildNodes(): boolean {
    return this.children.length > 0 || this._textContent.length > 0;
  }

  appendChild<T extends MockElement>(child: T): T {
    child.parentNode = this;
    this.children.push(child);
    return child;
  }

  prepend<T extends MockElement>(child: T): T {
    child.parentNode = this;
    this.children.unshift(child);
    return child;
  }

  remove(): void {
    if (!this.parentNode) return;
    this.parentNode.children = this.parentNode.children.filter(
      (c) => c !== this,
    );
    this.parentNode = null;
  }

  addEventListener(type: string, fn: (e: unknown) => void): void {
    const arr = this.listeners.get(type) ?? [];
    arr.push(fn);
    this.listeners.set(type, arr);
  }

  dispatchEvent(ev: {
    type: string;
    target?: unknown;
    [k: string]: unknown;
  }): void {
    const event = {
      preventDefault() {},
      stopPropagation() {},
      target: ev.target ?? this,
      ...ev,
    };
    for (const fn of this.listeners.get(ev.type) ?? []) {
      fn(event);
    }
  }

  focus(): void {
    (
      globalThis as unknown as { document: { activeElement: unknown } }
    ).document.activeElement = this;
    this.dispatchEvent({ type: "focus" });
  }

  select(): void {
    this.selectionStart = 0;
    this.selectionEnd = this.value.length;
  }

  setSelectionRange(
    start: number,
    end: number,
    dir: "forward" | "backward" | "none" = "forward",
  ): void {
    this.selectionStart = start;
    this.selectionEnd = end;
    this.selectionDirection = dir;
  }

  closest(selector: string): MockElement | null {
    const parts = selector.split(",").map((s) => s.trim());
    let cur: MockElement | null = this;
    while (cur) {
      for (const p of parts) {
        if (p.toUpperCase() === cur.tagName) return cur;
      }
      cur = cur.parentNode;
    }
    return null;
  }

  querySelector(selector: string): MockElement | null {
    const match = (el: MockElement): boolean => {
      if (selector === "textarea.cm-md-table-cell-input") {
        return (
          el.tagName === "TEXTAREA" &&
          el.className.includes("cm-md-table-cell-input")
        );
      }
      if (selector.startsWith(".")) {
        const cls = selector.slice(1);
        return (
          el.className.split(/\s+/).includes(cls) || el.classList.contains(cls)
        );
      }
      if (selector.startsWith("[data-row=")) {
        const m = /\[data-row="(\d+)"\]\[data-col="(\d+)"\]/.exec(selector);
        if (m) return el.dataset.row === m[1] && el.dataset.col === m[2];
      }
      if (selector === "table.cm-md-table") {
        return el.tagName === "TABLE" && el.className.includes("cm-md-table");
      }
      if (selector === "img") return el.tagName === "IMG";
      return false;
    };

    const walk = (el: MockElement): MockElement | null => {
      for (const child of el.children) {
        if (match(child)) return child;
        const nested = walk(child);
        if (nested) return nested;
      }
      return null;
    };
    return walk(this);
  }
}

describe("embeddedSelectionField state machine", () => {
  test("updates without touching CM6 state.selection, preserves across docChanged & blur, clears on explicit outer tr.selection", () => {
    let state = EditorState.create({
      doc: "Intro\n| A | B |\n| --- | --- |\n| hello | a \\| b |",
      selection: EditorSelection.cursor(0),
      extensions: [embeddedSelectionField],
    });

    expect(state.field(embeddedSelectionField)).toBeNull();

    // 1. Set embedded selection -> CM6 selection stays at 0 (zero focus stealing!)
    const targetFrom = state.doc.toString().indexOf("a \\| b");
    const targetTo = targetFrom + "a \\| b".length;
    const trSet = state.update({
      effects: setEmbeddedSelectionEffect.of({
        from: targetFrom,
        to: targetTo,
        anchor: targetFrom,
        head: targetTo,
        text: "a | b",
      }),
    });
    expect(hasEmbeddedSelectionEffect([trSet])).toBe(true);
    state = trSet.state;

    expect(state.selection.main.from).toBe(0);
    expect(state.selection.main.to).toBe(0);
    expect(state.field(embeddedSelectionField)).toEqual({
      from: targetFrom,
      to: targetTo,
      anchor: targetFrom,
      head: targetTo,
      text: "a | b",
    });

    // 2. Doc change before selection preserves and maps embedded offsets faithfully
    const trDocBefore = state.update({
      changes: { from: 0, to: 5, insert: "Prefix!" },
    });
    state = trDocBefore.state;
    const delta = "Prefix!".length - "Intro".length;
    expect(state.field(embeddedSelectionField)).toEqual({
      from: targetFrom + delta,
      to: targetTo + delta,
      anchor: targetFrom + delta,
      head: targetTo + delta,
      text: "a | b",
    });

    // 3. Non-selection transaction (e.g. simulated blur / unrelated effect) keeps embedded selection alive
    const trBlur = state.update({});
    state = trBlur.state;
    expect(state.field(embeddedSelectionField)).not.toBeNull();
    expect(state.field(embeddedSelectionField)?.text).toBe("a | b");

    // 4. Explicit outer CM6 selection clears embedded selection to null
    const trOuterSel = state.update({
      selection: EditorSelection.cursor(2),
    });
    state = trOuterSel.state;
    expect(state.field(embeddedSelectionField)).toBeNull();
  });

  test("computeTextMetrics and buildActiveEditorSnapshot prioritize embeddedSelectionField", () => {
    const doc = "Intro\n| Col1 | Col2 |\n| --- | --- |\n| val | a \\| b |";
    const cellStart = doc.indexOf("a \\| b");
    const cellEnd = cellStart + "a \\| b".length;

    let state = EditorState.create({
      doc,
      selection: EditorSelection.cursor(0),
      extensions: [embeddedSelectionField],
    });
    state = state.update({
      effects: setEmbeddedSelectionEffect.of({
        from: cellStart,
        to: cellEnd,
        anchor: cellStart,
        head: cellEnd,
        text: "a | b",
      }),
    }).state;

    const metrics = computeTextMetrics(state);
    expect(metrics.line).toBe(4);
    expect(metrics.selectionChars).toBe(5);

    const snap = buildActiveEditorSnapshot(state, {
      docId: "doc-table",
      relPath: "notes/table.md",
      language: "notist_markdown",
      dirty: false,
      readOnly: false,
    });
    expect(snap.cursor).toEqual({
      line: 4,
      column: cellEnd - state.doc.line(4).from + 1,
    });
    expect(snap.selections).toEqual([
      {
        startLine: 4,
        startColumn: cellStart - state.doc.line(4).from + 1,
        endLine: 4,
        endColumn: cellEnd - state.doc.line(4).from + 1,
        text: "a | b",
        isEmpty: false,
      },
    ]);
  });
});

describe("tablePreview cell selection -> activeEditorSnapshot -> Orca contextBuilder", () => {
  test("publishes cell selection, atomic edits, and survives blur to Orca sidebar", async () => {
    const prevDocument = (globalThis as unknown as { document?: unknown })
      .document;
    const mockDoc = {
      activeElement: null as unknown,
      createElement: (tag: string) => new MockElement(tag),
      createTextNode: (text: string) => {
        const el = new MockElement("#text");
        el.textContent = text;
        return el;
      },
    };
    (globalThis as unknown as { document: unknown }).document = mockDoc;

    try {
      const source = [
        "# Report",
        "",
        "| Metric | Formula |",
        "| --- | --- |",
        "| Ratio | a \\| b |",
      ].join("\n");

      const tableExt = createTablePreviewExtension({
        docPath: "notes/report.md",
      });
      let state = EditorState.create({
        doc: source,
        selection: EditorSelection.cursor(0),
        extensions: [embeddedSelectionField, tableExt],
      });

      const meta = {
        docId: "doc-report",
        relPath: "notes/report.md",
        language: "notist_markdown",
        dirty: false,
        readOnly: false,
      };

      const publishIfChanged = (tr: ReturnType<EditorState["update"]>) => {
        if (tr.docChanged || tr.selection || hasEmbeddedSelectionEffect([tr])) {
          updateActiveEditorSnapshot(buildActiveEditorSnapshot(tr.state, meta));
        }
      };

      const mockView = {
        get state() {
          return state;
        },
        hasFocus: false,
        dispatch(spec: Parameters<EditorState["update"]>[0]) {
          const tr = state.update(spec);
          state = tr.state;
          publishIfChanged(tr);
        },
        focus() {},
      } as unknown as EditorView;

      // Extract the InteractiveTableWidget from the table decorations
      const decoFacets = state.facet(
        (await import("@codemirror/view")).EditorView.decorations,
      );
      let tableWidget: { toDOM: (v: EditorView) => MockElement } | null = null;
      for (const provider of decoFacets) {
        const decoSet =
          typeof provider === "function" ? provider(mockView) : provider;
        const cur = decoSet.iter();
        while (cur.value) {
          const spec = (cur.value as unknown as { spec?: { widget?: unknown } })
            .spec;
          if (
            spec?.widget &&
            typeof (spec.widget as { toDOM?: unknown }).toDOM === "function"
          ) {
            tableWidget = spec.widget as {
              toDOM: (v: EditorView) => MockElement;
            };
            break;
          }
          cur.next();
        }
      }
      expect(tableWidget).not.toBeNull();

      const dom = tableWidget!.toDOM(mockView);
      const cell = dom.querySelector('[data-row="1"][data-col="1"]');
      expect(cell).not.toBeNull();

      // Click cell (1, 1) containing `a \| b` (unescaped `a | b`)
      cell!.dispatchEvent({ type: "mousedown", target: cell });
      const ta = cell!.querySelector("textarea.cm-md-table-cell-input");
      expect(ta).not.toBeNull();
      expect(ta!.value).toBe("a | b");

      // Select `"a | b"` inside textarea and fire `select`
      ta!.setSelectionRange(0, 5, "forward");
      ta!.dispatchEvent({ type: "select" });

      // Outer CM6 selection must remain untouched at offset 0 (zero focus stealing)
      expect(state.selection.main.anchor).toBe(0);
      expect(state.selection.main.head).toBe(0);

      // activeEditorSnapshot must reflect line 5 and `"a | b"`
      const snap = activeEditorSnapshot();
      expect(snap).not.toBeNull();
      expect(snap!.cursor.line).toBe(5);
      expect(snap!.selections).toHaveLength(1);
      expect(snap!.selections[0]!.startLine).toBe(5);
      expect(snap!.selections[0]!.endLine).toBe(5);
      expect(snap!.selections[0]!.text).toBe("a | b");

      // Simulate user clicking the Orca sidebar chat input -> textarea blurs
      mockDoc.activeElement = new MockElement("textarea"); // Orca input
      ta!.dispatchEvent({ type: "blur" });
      await Promise.resolve();

      // Selection MUST survive blur so Orca chip and [Celestite Context] stay intact
      expect(state.field(embeddedSelectionField)).not.toBeNull();
      expect(activeEditorSnapshot()?.selections[0]?.text).toBe("a | b");

      const chip = createAutoSelectionChipFromEditor(activeEditorSnapshot());
      expect(chip).not.toBeNull();
      expect(chip!.label).toBe("report.md L5");
      expect(chip!.text).toBe("a | b");

      const header = buildPushContextHeader({
        vaultRoot: "/vault",
        chips: [chip!],
      });
      expect(header).toContain("[Celestite Context]");
      expect(header).toContain("active_file: notes/report.md");
      expect(header).toContain("selection (L5, 5 chars):");
      expect(header).toContain("a | b");

      // Now edit inside the cell again -> atomic changes + setEmbeddedSelectionEffect
      cell!.dispatchEvent({ type: "mousedown", target: cell });
      const ta2 = cell!.querySelector("textarea.cm-md-table-cell-input")!;
      ta2.value = "x | y";
      ta2.setSelectionRange(2, 5, "forward"); // `"| y"`
      ta2.dispatchEvent({ type: "input" });

      expect(state.doc.line(5).text).toBe("| Ratio | x \\| y |");
      expect(activeEditorSnapshot()?.selections[0]?.text).toBe("| y");
      expect(state.selection.main.anchor).toBe(0);

      // Clicking back into outer CM6 editor clears embedded selection
      mockView.dispatch({ selection: { anchor: 3 } });
      expect(state.field(embeddedSelectionField)).toBeNull();
      expect(activeEditorSnapshot()?.cursor).toEqual({ line: 1, column: 4 });
      expect(activeEditorSnapshot()?.selections[0]?.isEmpty).toBe(true);
    } finally {
      clearActiveEditorSnapshotIfDoc("doc-report");
      (globalThis as unknown as { document?: unknown }).document = prevDocument;
    }
  });
});
