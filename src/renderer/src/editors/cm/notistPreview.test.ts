import { afterEach, describe, expect, test } from "bun:test";
import {
  EditorSelection,
  EditorState,
  Text,
  type Extension,
  type TransactionSpec,
} from "@codemirror/state";
import type {
  Decoration,
  DecorationSet,
  EditorView,
  ViewPlugin,
} from "@codemirror/view";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { NotistClient } from "../../notist/client";
import type {
  EditorDecor,
  EditorDocument,
  PreviewWidgetsOutput,
} from "../../notist/types";
import {
  buildNotistDecorSet,
  createNotistLivePreviewExtension,
  NotistHtmlWidget,
} from "./notistPreview";

interface RecordedCall {
  rootPath: string;
  relPath: string;
  content: string | undefined;
}

function findFormulaRange(
  doc: string,
  needle: string,
): { from: number; to: number } {
  const from = doc.indexOf(needle);
  if (from === -1) {
    throw new Error(`Needle not found in doc: ${needle}`);
  }
  return { from, to: from + needle.length };
}

function installMockWindow() {
  const originalWindow = (globalThis as Record<string, unknown>).window;
  const originalDocument = (globalThis as Record<string, unknown>).document;
  const timers = new Map<number, () => void>();
  let nextTimerId = 1;

  const mockWindow = {
    setTimeout(fn: () => void, _ms?: number): number {
      const id = nextTimerId++;
      timers.set(id, fn);
      return id;
    },
    clearTimeout(id: number): void {
      timers.delete(id);
    },
    addEventListener(): void {},
    removeEventListener(): void {},
  };

  (globalThis as Record<string, unknown>).window = mockWindow;
  (globalThis as Record<string, unknown>).document = {
    hasFocus: () => true,
    activeElement: null,
  };

  return {
    flushTimers() {
      const pending = Array.from(timers.entries());
      timers.clear();
      for (const [, fn] of pending) {
        fn();
      }
    },
    restore() {
      timers.clear();
      if (originalWindow === undefined) {
        delete (globalThis as Record<string, unknown>).window;
      } else {
        (globalThis as Record<string, unknown>).window = originalWindow;
      }
      if (originalDocument === undefined) {
        delete (globalThis as Record<string, unknown>).document;
      } else {
        (globalThis as Record<string, unknown>).document = originalDocument;
      }
    },
  };
}

function extractCoordinatorPlugin(exts: Extension): ViewPlugin<unknown> {
  const stack: unknown[] = [exts];
  while (stack.length > 0) {
    const item = stack.pop();
    if (!item) continue;
    if (Array.isArray(item)) {
      stack.push(...item);
      continue;
    }
    if (
      typeof item === "object" &&
      "create" in item &&
      typeof (item as { create?: unknown }).create === "function"
    ) {
      return item as ViewPlugin<unknown>;
    }
  }
  throw new Error(
    "Coordinator ViewPlugin not found in notistPreview extension",
  );
}

describe("notistPreview live text & offset alignment", () => {
  let restoreWindow: (() => void) | null = null;

  afterEach(() => {
    restoreWindow?.();
    restoreWindow = null;
  });

  test("passes live CM6 document text to evalWidgets after external 200+ CJK char insertion (zero formula offset shift)", async () => {
    const env = installMockWindow();
    restoreWindow = env.restore;

    const formula = "$a^2 + b^2 = c^2$";
    const initialDoc = `# Heading\n\nFormula: ${formula}\n`;
    const cjkPrefix =
      "这是一段由外部进程在文档最前面插入的超过两百个中文字符的前缀内容，用来回归验证公式和装饰偏移绝不串位。".repeat(
        6,
      ) + "\n\n";
    expect(cjkPrefix.length).toBeGreaterThan(227);
    const updatedDoc = `${cjkPrefix}${initialDoc}`;

    const parseDecorCalls: RecordedCall[] = [];
    const evalWidgetsCalls: RecordedCall[] = [];
    let depListener: (() => void) | null = null;

    const fakeClient = {
      onDependencyChanged(cb: () => void) {
        depListener = cb;
        return () => {
          if (depListener === cb) depListener = null;
        };
      },
      async parseDecor(
        rootPath: string,
        relPath: string,
        content?: string,
      ): Promise<EditorDocument> {
        parseDecorCalls.push({ rootPath, relPath, content });
        return { version: 1, decors: [] };
      },
      async evalWidgets(
        rootPath: string,
        relPath: string,
        content?: string,
      ): Promise<PreviewWidgetsOutput> {
        evalWidgetsCalls.push({ rootPath, relPath, content });
        // Simulate real `notist lsp` behavior: if `content` is omitted, return
        // stale offsets from the old disk snapshot (`initialDoc`); when
        // `content` is provided, compute exact offsets against `content`.
        const source = content ?? initialDoc;
        const range = findFormulaRange(source, formula);
        return {
          version: 1,
          manifest: {},
          widgets: [
            {
              slotId: "math-1",
              from: range.from,
              to: range.to,
              isBlock: false,
              kind: "math",
              html: '<span class="notist-math">a^2 + b^2 = c^2</span>',
              error: null,
              stale: false,
            },
          ],
        };
      },
    } as unknown as NotistClient;

    const exts = createNotistLivePreviewExtension({
      rootPath: "/vault",
      path: "README.md",
      client: fakeClient,
      onNavigate: () => {},
    });

    const coordinatorPlugin = extractCoordinatorPlugin(exts);
    const dispatchedEffects: unknown[] = [];

    let state = EditorState.create({
      doc: initialDoc,
      extensions: exts,
    });

    const mockView = {
      get state() {
        return state;
      },
      hasFocus: false,
      dom: {
        addEventListener() {},
        removeEventListener() {},
      },
      scrollDOM: {
        clientHeight: 600,
        scrollTop: 0,
      },
      dispatch(spec: TransactionSpec) {
        if (spec.effects) {
          const list = Array.isArray(spec.effects)
            ? spec.effects
            : [spec.effects];
          dispatchedEffects.push(...list);
        }
        state = state.update(spec).state;
      },
      requestMeasure() {},
    } as unknown as EditorView;

    const pluginInstance = coordinatorPlugin.create(mockView) as {
      update: (u: unknown) => void;
      destroy: () => void;
    };

    // Initial mount fires parseDecor + immediate evalWidgets with initialDoc
    env.flushTimers();
    await Promise.resolve();
    await Promise.resolve();

    expect(parseDecorCalls).toHaveLength(1);
    expect(evalWidgetsCalls).toHaveLength(1);
    expect(evalWidgetsCalls[0]?.content).toBe(initialDoc);

    // Simulate external reload inserting 270+ CJK chars before the formula
    const prevState = state;
    const tr = state.update({
      changes: { from: 0, to: state.doc.length, insert: updatedDoc },
    });
    state = tr.state;

    pluginInstance.update({
      docChanged: true,
      selectionSet: false,
      startState: prevState,
      state,
      view: mockView,
    });

    env.flushTimers();
    await Promise.resolve();
    await Promise.resolve();

    expect(parseDecorCalls).toHaveLength(2);
    expect(evalWidgetsCalls).toHaveLength(2);
    expect(parseDecorCalls[1]?.content).toBe(updatedDoc);
    expect(evalWidgetsCalls[1]?.content).toBe(updatedDoc);

    // Verify the widget effect applied to CM6 aligns with the EXACT formula
    // slice in the updated document (zero -227 char offset drift).
    const widgetEffectValues = dispatchedEffects
      .map(
        (e) =>
          (
            e as {
              value?: {
                widgets?: Array<{ from: number; to: number; slotId: string }>;
              };
            }
          ).value,
      )
      .filter(
        (
          v,
        ): v is {
          widgets: Array<{ from: number; to: number; slotId: string }>;
        } => Boolean(v && Array.isArray(v.widgets)),
      );
    const latestWidgets = widgetEffectValues.at(-1)?.widgets ?? [];
    expect(latestWidgets).toHaveLength(1);
    const w = latestWidgets[0]!;
    expect(state.doc.sliceString(w.from, w.to)).toBe(formula);

    // Also verify dependency-triggered re-evaluation passes the live doc text
    depListener?.();
    env.flushTimers();
    await Promise.resolve();
    await Promise.resolve();
    expect(evalWidgetsCalls).toHaveLength(3);
    expect(evalWidgetsCalls[2]?.content).toBe(updatedDoc);

    pluginInstance.destroy();
  });

  test("drops stale evalWidgets results when docVersion advances before the promise resolves", async () => {
    const env = installMockWindow();
    restoreWindow = env.restore;

    const docV1 = "Line 1 $x$\n";
    const docV2 = "Inserted prefix before line 1\nLine 1 $x$\n";

    let resolveV1!: (value: PreviewWidgetsOutput) => void;
    let callCount = 0;

    const fakeClient = {
      onDependencyChanged: () => () => {},
      parseDecor: async () => ({ version: 1, decors: [] }),
      evalWidgets: async (
        _rootPath: string,
        _relPath: string,
        content?: string,
      ): Promise<PreviewWidgetsOutput> => {
        callCount += 1;
        if (callCount === 1) {
          return new Promise<PreviewWidgetsOutput>((resolve) => {
            resolveV1 = resolve;
          });
        }
        const range = findFormulaRange(content ?? "", "$x$");
        return {
          version: 2,
          manifest: {},
          widgets: [
            {
              slotId: "math-v2",
              from: range.from,
              to: range.to,
              isBlock: false,
              kind: "math",
              html: "<span>x</span>",
              error: null,
              stale: false,
            },
          ],
        };
      },
    } as unknown as NotistClient;

    const exts = createNotistLivePreviewExtension({
      rootPath: "/vault",
      path: "README.md",
      client: fakeClient,
      onNavigate: () => {},
    });
    const coordinatorPlugin = extractCoordinatorPlugin(exts);
    const appliedSlotIds: string[] = [];

    let state = EditorState.create({ doc: docV1, extensions: exts });
    const mockView = {
      get state() {
        return state;
      },
      hasFocus: false,
      dom: { addEventListener() {}, removeEventListener() {} },
      scrollDOM: { clientHeight: 600, scrollTop: 0 },
      dispatch(spec: TransactionSpec) {
        if (spec.effects) {
          const list = Array.isArray(spec.effects)
            ? spec.effects
            : [spec.effects];
          for (const eff of list) {
            const val = (
              eff as { value?: { widgets?: Array<{ slotId: string }> } }
            ).value;
            if (val?.widgets) {
              appliedSlotIds.push(...val.widgets.map((w) => w.slotId));
            }
          }
        }
        state = state.update(spec).state;
      },
      requestMeasure() {},
    } as unknown as EditorView;

    const pluginInstance = coordinatorPlugin.create(mockView) as {
      update: (u: unknown) => void;
      destroy: () => void;
    };

    // Start V1 evalWidgets (in-flight)
    env.flushTimers();
    expect(callCount).toBe(1);

    // Advance document to V2 before V1 resolves
    const prev = state;
    state = state.update({
      changes: { from: 0, to: state.doc.length, insert: docV2 },
    }).state;
    pluginInstance.update({
      docChanged: true,
      selectionSet: false,
      startState: prev,
      state,
      view: mockView,
    });
    env.flushTimers();
    await Promise.resolve();
    await Promise.resolve();

    // Now resolve stale V1 response — must be ignored!
    resolveV1({
      version: 1,
      manifest: {},
      widgets: [
        {
          slotId: "stale-v1",
          from: 7,
          to: 10,
          isBlock: false,
          kind: "math",
          html: "<span>stale</span>",
          error: null,
          stale: false,
        },
      ],
    });
    await Promise.resolve();
    await Promise.resolve();

    expect(appliedSlotIds).toEqual(["math-v2"]);
    pluginInstance.destroy();
  });
});

interface CollectedAttrDeco {
  from: number;
  to: number;
  className?: string;
  attributes?: Record<string, string>;
  isReplace: boolean;
}

function collectNotistDecorations(set: DecorationSet): CollectedAttrDeco[] {
  const out: CollectedAttrDeco[] = [];
  const cursor = set.iter();
  while (cursor.value) {
    const deco = cursor.value as Decoration & {
      spec?: {
        class?: string;
        attributes?: Record<string, string>;
      };
      point?: boolean;
    };
    out.push({
      from: cursor.from,
      to: cursor.to,
      className: deco.spec?.class,
      attributes: deco.spec?.attributes,
      isReplace: Boolean(deco.point),
    });
    cursor.next();
  }
  return out;
}

describe("notistPreview indented leading @Attr alignment", () => {
  test("applies --list-depth to multi-line indented @Attr blocks without double-counting attached list-item spans", () => {
    const doc = Text.of([
      "@Time {",
      '  at: "+0.1s",',
      "}",
      "- Top item",
      "  - Child item",
      "    @Time {",
      '      at: "+0.6s",',
      "    }",
      "    - Grandchild item",
      '    @Stack { mode: "inline" }',
      "    - Second grandchild",
    ]);
    const l = (n: number) => doc.line(n);

    // Mirror Notist LSP where `list-item.span` may begin at its leading `@Attr`
    // while `marker` sits on the `- ` line itself.
    const decors: EditorDecor[] = [
      {
        kind: { type: "notist-attr", is_doc: false },
        span: { from: l(1).from, to: l(3).to },
        markers: [],
        content: null,
      },
      {
        kind: {
          type: "list-item",
          ordered: false,
          marker: { from: l(4).from, to: l(4).from + 1 },
          checkbox: null,
        },
        span: { from: l(1).from, to: l(11).to },
        markers: [],
        content: null,
      },
      {
        kind: {
          type: "list-item",
          ordered: false,
          marker: { from: l(5).from + 2, to: l(5).from + 3 },
          checkbox: null,
        },
        span: { from: l(5).from + 2, to: l(11).to },
        markers: [],
        content: null,
      },
      {
        kind: { type: "notist-attr", is_doc: false },
        span: { from: l(6).from + 4, to: l(8).to },
        markers: [],
        content: null,
      },
      {
        kind: {
          type: "list-item",
          ordered: false,
          marker: { from: l(9).from + 4, to: l(9).from + 5 },
          checkbox: null,
        },
        span: { from: l(6).from + 4, to: l(9).to },
        markers: [],
        content: null,
      },
      {
        kind: { type: "notist-attr", is_doc: false },
        span: { from: l(10).from + 4, to: l(10).to },
        markers: [],
        content: null,
      },
      {
        kind: {
          type: "list-item",
          ordered: false,
          marker: { from: l(11).from + 4, to: l(11).from + 5 },
          checkbox: null,
        },
        span: { from: l(10).from + 4, to: l(11).to },
        markers: [],
        content: null,
      },
    ];

    const idleState = EditorState.create({
      doc,
      extensions: [EditorState.tabSize.of(2)],
    });
    const idleDecos = collectNotistDecorations(
      buildNotistDecorSet(idleState, decors, false),
    );

    // Top-level multi-line @Time (lines 1..3): depth 0 -> no --list-depth override
    for (const ln of [1, 2, 3]) {
      const attrLine = idleDecos.find(
        (d) =>
          d.from === l(ln).from &&
          d.className?.includes("cm-notist-attr-block"),
      );
      expect(attrLine).toBeDefined();
      expect(attrLine?.attributes).toBeUndefined();
    }

    // Depth-2 multi-line @Time (lines 6..8): matches grandchild depth 2 (NOT 0, NOT 3)
    for (const ln of [6, 7, 8]) {
      const attrLine = idleDecos.find(
        (d) =>
          d.from === l(ln).from &&
          d.className?.includes("cm-notist-attr-block"),
      );
      expect(attrLine).toBeDefined();
      expect(attrLine?.attributes).toEqual({ style: "--list-depth: 2" });
      // Multi-line attr block must remain excluded from `.cm-list-cont-line`
      expect(
        idleDecos.some(
          (d) => d.from === l(ln).from && d.className === "cm-list-cont-line",
        ),
      ).toBe(false);
    }
    expect(idleDecos.find((d) => d.from === l(6).from)?.className).toContain(
      "cm-notist-attr-block-start",
    );
    expect(idleDecos.find((d) => d.from === l(8).from)?.className).toContain(
      "cm-notist-attr-block-end",
    );

    // Depth-2 single-line indented @Stack (line 10): keeps cont-line + badge + hidden spaces when idle
    expect(
      idleDecos.find(
        (d) => d.from === l(10).from && d.className === "cm-list-cont-line",
      )?.attributes,
    ).toEqual({ style: "--list-cont-depth: 2" });
    expect(
      idleDecos.some(
        (d) => d.isReplace && d.from === l(10).from && d.to === l(10).from + 4,
      ),
    ).toBe(true);
    expect(
      idleDecos.some(
        (d) =>
          d.from === l(10).from + 4 &&
          d.to === l(10).to &&
          d.className === "cm-notist-attr-badge",
      ),
    ).toBe(true);

    // Active single-line indented @Stack (line 10): reveals spaces with zero-shift active compensation
    const activeState = EditorState.create({
      doc,
      selection: EditorSelection.cursor(l(10).from + 6),
      extensions: [EditorState.tabSize.of(2)],
    });
    const activeDecos = collectNotistDecorations(
      buildNotistDecorSet(activeState, decors, true),
    );
    expect(
      activeDecos.some(
        (d) => d.isReplace && d.from === l(10).from && d.to === l(10).from + 4,
      ),
    ).toBe(false);
    expect(
      activeDecos.find(
        (d) =>
          d.from === l(10).from && d.className === "cm-list-cont-line-active",
      )?.attributes,
    ).toEqual({ style: "--list-indent-spaces: 4" });
    expect(
      activeDecos.some(
        (d) =>
          d.from === l(10).from + 4 &&
          d.to === l(10).to &&
          d.className === "cm-notist-attr-inline",
      ),
    ).toBe(true);

    // Theme rule keeps `.cm-notist-attr-block` aligned with `--list-depth` like `.cm-notist-widget-source`
    const src = readFileSync(
      resolve(import.meta.dir, "notistPreview.ts"),
      "utf8",
    );
    const attrBlockRuleStart = src.indexOf('".cm-notist-attr-block": {');
    const attrBlockRuleSlice = src.slice(
      attrBlockRuleStart,
      attrBlockRuleStart + 420,
    );
    expect(attrBlockRuleSlice).toContain(
      'marginLeft: "calc(var(--list-depth, 0) * var(--list-step, 1.5em))"',
    );
  });

  test("keeps @!DocAttr blocks at depth 0 and aligns depth-1 multi-line @Attr even when child span starts at marker", () => {
    const doc = Text.of([
      "@!View {",
      '  title: "Timeline",',
      "}",
      "- Parent",
      "  @Time {",
      '    at: "+0.6s",',
      "  }",
      "  - Child",
    ]);
    const l = (n: number) => doc.line(n);

    const decors: EditorDecor[] = [
      {
        kind: { type: "notist-attr", is_doc: true },
        span: { from: l(1).from, to: l(3).to },
        markers: [],
        content: null,
      },
      {
        kind: {
          type: "list-item",
          ordered: false,
          marker: { from: l(4).from, to: l(4).from + 1 },
          checkbox: null,
        },
        span: { from: l(4).from, to: l(8).to },
        markers: [],
        content: null,
      },
      {
        kind: { type: "notist-attr", is_doc: false },
        span: { from: l(5).from + 2, to: l(7).to },
        markers: [],
        content: null,
      },
      {
        kind: {
          type: "list-item",
          ordered: false,
          marker: { from: l(8).from + 2, to: l(8).from + 3 },
          checkbox: null,
        },
        span: { from: l(8).from + 2, to: l(8).to },
        markers: [],
        content: null,
      },
    ];

    const state = EditorState.create({ doc });
    const decos = collectNotistDecorations(
      buildNotistDecorSet(state, decors, false),
    );

    expect(
      decos.find(
        (d) =>
          d.from === l(1).from && d.className?.includes("cm-notist-attr-doc"),
      )?.attributes,
    ).toBeUndefined();

    for (const ln of [5, 6, 7]) {
      expect(
        decos.find(
          (d) =>
            d.from === l(ln).from &&
            d.className?.includes("cm-notist-attr-block"),
        )?.attributes,
      ).toEqual({ style: "--list-depth: 1" });
    }
  });
});

describe("notistPreview block widget toolbar anchoring & math classification", () => {
  let restoreDom: (() => void) | null = null;

  afterEach(() => {
    restoreDom?.();
    restoreDom = null;
  });

  test("marks math-block and single block math custom elements with cm-notist-block-math without shrinking toolbar width", () => {
    const origDoc = (globalThis as Record<string, unknown>).document;
    const origWin = (globalThis as Record<string, unknown>).window;
    const setProps: Array<{ name: string; value: string }> = [];

    class MinimalEl {
      readonly children: MinimalEl[] = [];
      readonly attrs = new Map<string, string>();
      private _cls = new Set<string>();
      private _html = "";
      readonly style = {
        minHeight: "",
        setProperty: (name: string, value: string) => {
          setProps.push({ name, value });
        },
        removeProperty: () => {},
      };
      readonly classList = {
        add: (...tokens: string[]) => {
          for (const t of tokens) this._cls.add(t);
        },
        remove: (...tokens: string[]) => {
          for (const t of tokens) this._cls.delete(t);
        },
        contains: (t: string) => this._cls.has(t),
      };
      parentNode: MinimalEl | null = null;
      type = "";
      title = "";
      constructor(readonly tagName: string) {}
      get className() {
        return Array.from(this._cls).join(" ");
      }
      set className(v: string) {
        this._cls = new Set(v.split(/\s+/).filter(Boolean));
      }
      get innerHTML() {
        return this._html;
      }
      set innerHTML(v: string) {
        this._html = v;
        this.children.length = 0;
        const m = /^<([a-z0-9-]+)([^>]*)>/i.exec(v.trim());
        if (m) {
          const child = new MinimalEl(m[1]!.toUpperCase());
          const attrRe = /([a-z0-9_-]+)="([^"]*)"/gi;
          let am: RegExpExecArray | null;
          while ((am = attrRe.exec(m[2] ?? "")) !== null) {
            child.setAttribute(am[1]!, am[2]!);
          }
          this.appendChild(child);
        }
      }
      setAttribute(name: string, value: string) {
        if (name === "class") this.className = value;
        else this.attrs.set(name, value);
      }
      getAttribute(name: string) {
        return this.attrs.get(name) ?? null;
      }
      appendChild<T extends MinimalEl>(c: T): T {
        c.parentNode = this;
        this.children.push(c);
        return c;
      }
      addEventListener() {}
      querySelector() {
        return null;
      }
      querySelectorAll() {
        return [];
      }
      getBoundingClientRect() {
        return {
          top: 0,
          left: 0,
          right: 320,
          bottom: 48,
          width: 320,
          height: 48,
        };
      }
    }

    (globalThis as Record<string, unknown>).document = {
      createElement: (tag: string) => new MinimalEl(tag.toUpperCase()),
    };
    (globalThis as Record<string, unknown>).window = {
      setTimeout: () => 1,
      clearTimeout: () => {},
      requestAnimationFrame: () => 1,
    };
    restoreDom = () => {
      if (origDoc === undefined) {
        delete (globalThis as Record<string, unknown>).document;
      } else {
        (globalThis as Record<string, unknown>).document = origDoc;
      }
      if (origWin === undefined) {
        delete (globalThis as Record<string, unknown>).window;
      } else {
        (globalThis as Record<string, unknown>).window = origWin;
      }
    };

    const fakeView = {
      posAtDOM: () => 0,
      dispatch: () => {},
      contentDOM: { focus: () => {} },
      scrollDOM: {
        getBoundingClientRect: () => ({
          top: 0,
          left: 0,
          width: 800,
          height: 600,
        }),
      },
    } as unknown as EditorView;

    // 1. Standard math-block
    const mathWidget = new NotistHtmlWidget(
      1,
      "math-block",
      '<div class="notist-math" data-math-block="true">C_v = C_p \\cap C_i</div>',
      true,
      new Map(),
    );
    const mathWrap = mathWidget.toDOM(fakeView) as unknown as MinimalEl;
    const mathCard = mathWrap.children[0]!;
    expect(mathCard.classList.contains("cm-notist-block-widget")).toBe(true);
    expect(mathCard.classList.contains("cm-notist-block-math")).toBe(true);
    mathWidget.destroy(mathWrap as unknown as HTMLElement);

    // 2. Typst block math rendered via notist-block-expr custom element
    const typstExprWidget = new NotistHtmlWidget(
      2,
      "notist-block-expr",
      '<notist-typst-93fe1f7d-math notist-content="block" notist-text="C_v = C_p inter C_i"></notist-typst-93fe1f7d-math>',
      true,
      new Map(),
    );
    const typstWrap = typstExprWidget.toDOM(fakeView) as unknown as MinimalEl;
    const typstCard = typstWrap.children[0]!;
    expect(typstCard.classList.contains("cm-notist-block-math")).toBe(true);
    typstExprWidget.destroy(typstWrap as unknown as HTMLElement);

    // 3. General custom Web Component must NOT be treated as centered math
    const customWidget = new NotistHtmlWidget(
      3,
      "notist-block-expr",
      '<notist-pele-diagram notist-source="a -> b"></notist-pele-diagram>',
      true,
      new Map(),
    );
    const customWrap = customWidget.toDOM(fakeView) as unknown as MinimalEl;
    const customCard = customWrap.children[0]!;
    expect(customCard.classList.contains("cm-notist-block-widget")).toBe(true);
    expect(customCard.classList.contains("cm-notist-block-math")).toBe(false);
    customWidget.destroy(customWrap as unknown as HTMLElement);

    // Never sets --widget-content-w to pull toolbar over inner content
    expect(setProps.some((p) => p.name === "--widget-content-w")).toBe(false);
  });
});
