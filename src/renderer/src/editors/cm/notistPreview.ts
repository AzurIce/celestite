import {
  type ChangeDesc,
  type EditorState,
  type Extension,
  RangeSetBuilder,
  StateEffect,
  StateField,
} from "@codemirror/state";
import {
  Decoration,
  type DecorationSet,
  EditorView,
  ViewPlugin,
  type ViewUpdate,
  WidgetType,
} from "@codemirror/view";
import type { NotistClient } from "../../notist/client";
import type {
  EditorDecor,
  PreviewWidgetItem,
  Utf16Range,
} from "../../notist/types";

export interface NotistPreviewOptions {
  path: string;
  client: NotistClient;
  onNavigate?: (target: string) => void;
}

interface PendingDeco {
  from: number;
  to: number;
  deco: Decoration;
  isReplace?: boolean;
}

interface DecorFieldState {
  version: number;
  decors: EditorDecor[];
}

interface TrackedWidget {
  slotId: number;
  from: number;
  to: number;
  isBlock: boolean;
  html: string | null;
  error: string | null;
  stale: boolean;
}

interface WidgetFieldState {
  version: number;
  widgets: TrackedWidget[];
}

const setFocusEffect = StateEffect.define<boolean>();
const setDecorsEffect = StateEffect.define<DecorFieldState>();
const setWidgetsEffect = StateEffect.define<{
  version: number;
  widgets: PreviewWidgetItem[];
}>();

class BulletWidget extends WidgetType {
  toDOM(): HTMLElement {
    const span = document.createElement("span");
    span.className = "cm-notist-bullet";
    span.setAttribute("aria-hidden", "true");
    return span;
  }
  eq(): boolean {
    return true;
  }
}

class CheckboxWidget extends WidgetType {
  constructor(private readonly checked: boolean) {
    super();
  }

  toDOM(view: EditorView): HTMLElement {
    const input = document.createElement("input");
    input.type = "checkbox";
    input.className = "cm-notist-checkbox";
    input.checked = this.checked;
    input.addEventListener("mousedown", (e) => {
      e.preventDefault();
    });
    input.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      const pos = view.posAtDOM(input);
      const current = view.state.doc.sliceString(pos, pos + 3);
      if (current === "[ ]" || current === "[x]" || current === "[X]") {
        const next = this.checked ? "[ ]" : "[x]";
        view.dispatch({
          changes: { from: pos, to: pos + 3, insert: next },
        });
      }
    });
    return input;
  }

  eq(other: CheckboxWidget): boolean {
    return other.checked === this.checked;
  }

  ignoreEvent(): boolean {
    return true;
  }
}

class HorizontalRuleWidget extends WidgetType {
  toDOM(): HTMLElement {
    const hr = document.createElement("hr");
    hr.className = "cm-notist-hr";
    return hr;
  }
  eq(): boolean {
    return true;
  }
}

class NotistHtmlWidget extends WidgetType {
  constructor(
    private readonly html: string,
    private readonly isBlock: boolean,
    private readonly onNavigate?: (target: string) => void,
  ) {
    super();
  }

  eq(other: NotistHtmlWidget): boolean {
    // Keep DOM & Web Component instances alive whenever rendered HTML is unchanged.
    return this.html === other.html && this.isBlock === other.isBlock;
  }

  toDOM(view: EditorView): HTMLElement {
    const el = document.createElement(this.isBlock ? "div" : "span");
    el.className = this.isBlock
      ? "cm-notist-block-widget"
      : "cm-notist-inline-widget";
    el.innerHTML = this.html;

    el.addEventListener("click", (e) => {
      const link = (e.target as HTMLElement | null)?.closest<HTMLAnchorElement>(
        "a[data-notist-href]",
      );
      if (link) {
        e.preventDefault();
        e.stopPropagation();
        const target = link.getAttribute("data-notist-href");
        if (target) this.onNavigate?.(target);
      }
    });

    el.addEventListener("mousedown", (e) => {
      const target = e.target as HTMLElement | null;
      if (
        target?.closest(
          "a, button, input, select, textarea, summary, [data-interactive]",
        )
      ) {
        return;
      }
      e.preventDefault();
      const pos = view.posAtDOM(el);
      view.dispatch({
        selection: { anchor: pos },
        scrollIntoView: false,
      });
      view.focus();
    });

    return el;
  }

  ignoreEvent(event: Event): boolean {
    return event.type !== "mousedown";
  }
}

class NotistErrorWidget extends WidgetType {
  constructor(
    private readonly message: string,
    private readonly isBlock: boolean,
  ) {
    super();
  }

  eq(other: NotistErrorWidget): boolean {
    return this.message === other.message && this.isBlock === other.isBlock;
  }

  toDOM(view: EditorView): HTMLElement {
    const el = document.createElement(this.isBlock ? "div" : "span");
    el.className = this.isBlock
      ? "cm-notist-widget-error cm-notist-widget-error-block"
      : "cm-notist-widget-error cm-notist-widget-error-inline";
    el.textContent = this.message;
    el.addEventListener("mousedown", (e) => {
      e.preventDefault();
      const pos = view.posAtDOM(el);
      view.dispatch({ selection: { anchor: pos }, scrollIntoView: false });
      view.focus();
    });
    return el;
  }

  ignoreEvent(event: Event): boolean {
    return event.type !== "mousedown";
  }
}

/**
 * Live preview tray attached directly below an active block widget while the
 * user edits its source code inside CodeMirror 6.
 */
class NotistLivePreviewTrayWidget extends WidgetType {
  constructor(
    private readonly html: string | null,
    private readonly error: string | null,
    private readonly stale: boolean,
    private readonly onNavigate?: (target: string) => void,
  ) {
    super();
  }

  eq(other: NotistLivePreviewTrayWidget): boolean {
    return (
      this.html === other.html &&
      this.error === other.error &&
      this.stale === other.stale
    );
  }

  toDOM(): HTMLElement {
    const tray = document.createElement("div");
    tray.className = this.stale
      ? "cm-notist-preview-tray cm-notist-preview-tray-stale"
      : "cm-notist-preview-tray";

    const header = document.createElement("div");
    header.className = "cm-notist-preview-tray-header";
    header.textContent = this.stale ? "Live Preview · updating…" : "Live Preview";
    tray.appendChild(header);

    if (this.error) {
      const errEl = document.createElement("div");
      errEl.className = "cm-notist-preview-tray-error";
      errEl.textContent = this.error;
      tray.appendChild(errEl);
    }

    if (this.html) {
      const body = document.createElement("div");
      body.className = "cm-notist-preview-tray-body";
      body.innerHTML = this.html;
      body.addEventListener("click", (e) => {
        const link = (
          e.target as HTMLElement | null
        )?.closest<HTMLAnchorElement>("a[data-notist-href]");
        if (link) {
          e.preventDefault();
          e.stopPropagation();
          const target = link.getAttribute("data-notist-href");
          if (target) this.onNavigate?.(target);
        }
      });
      tray.appendChild(body);
    }

    return tray;
  }

  ignoreEvent(): boolean {
    return true;
  }
}

const hideDeco = Decoration.replace({});
const bulletDeco = Decoration.replace({ widget: new BulletWidget() });
const hrDeco = Decoration.replace({ widget: new HorizontalRuleWidget() });

function mapRange(changes: ChangeDesc, r: Utf16Range): Utf16Range {
  const from = changes.mapPos(r.from, 1);
  const to = Math.max(from, changes.mapPos(r.to, -1));
  return { from, to };
}

function mapDecor(changes: ChangeDesc, d: EditorDecor): EditorDecor {
  const span = mapRange(changes, d.span);
  const markers = d.markers.map((m) => mapRange(changes, m));
  const content = d.content ? mapRange(changes, d.content) : null;
  let kind = d.kind;
  if (kind.type === "quote") {
    kind = {
      type: "quote",
      line_markers: kind.line_markers.map((m) => mapRange(changes, m)),
    };
  } else if (kind.type === "list-item") {
    kind = {
      ...kind,
      marker: mapRange(changes, kind.marker),
      checkbox: kind.checkbox
        ? {
            checked: kind.checkbox.checked,
            span: mapRange(changes, kind.checkbox.span),
          }
        : null,
    };
  } else if (kind.type === "code-block") {
    kind = {
      ...kind,
      open_fence: mapRange(changes, kind.open_fence),
      close_fence: kind.close_fence
        ? mapRange(changes, kind.close_fence)
        : null,
      info_span: kind.info_span ? mapRange(changes, kind.info_span) : null,
    };
  }
  return { kind, span, markers, content };
}

function isRangeTouched(
  state: EditorState,
  focused: boolean,
  from: number,
  to: number,
): boolean {
  if (!focused) return false;
  for (const range of state.selection.ranges) {
    if (range.from <= to && range.to >= from) {
      return true;
    }
  }
  return false;
}

function isLineTouched(
  state: EditorState,
  focused: boolean,
  pos: number,
): boolean {
  if (!focused) return false;
  const clamped = Math.max(0, Math.min(pos, state.doc.length));
  const line = state.doc.lineAt(clamped);
  return isRangeTouched(state, focused, line.from, line.to);
}

const focusField = StateField.define<boolean>({
  create: () => false,
  update(value, tr) {
    for (const effect of tr.effects) {
      if (effect.is(setFocusEffect)) {
        return effect.value;
      }
    }
    return value;
  },
});

function buildDecorSet(
  state: EditorState,
  decors: EditorDecor[],
): DecorationSet {
  const doc = state.doc;
  const docLen = doc.length;
  const focused = state.field(focusField);
  const pending: PendingDeco[] = [];

  const clamp = (n: number) => Math.max(0, Math.min(n, docLen));

  const addMark = (from: number, to: number, cls: string) => {
    const f = clamp(from);
    const t = clamp(to);
    if (t <= f) return;
    pending.push({ from: f, to: t, deco: Decoration.mark({ class: cls }) });
  };

  const addLine = (pos: number, cls: string) => {
    const line = doc.lineAt(clamp(pos));
    pending.push({
      from: line.from,
      to: line.from,
      deco: Decoration.line({ class: cls }),
    });
  };

  const addReplace = (from: number, to: number, deco: Decoration) => {
    const f = clamp(from);
    const t = clamp(to);
    if (t <= f) return;
    pending.push({ from: f, to: t, deco, isReplace: true });
  };

  for (const d of decors) {
    const from = clamp(d.span.from);
    const to = clamp(d.span.to);
    if (to < from) continue;

    switch (d.kind.type) {
      case "heading": {
        addLine(from, `cm-notist-heading cm-notist-h${d.kind.level}`);
        const active = isLineTouched(state, focused, from);
        for (const m of d.markers) {
          if (!active) addReplace(m.from, m.to, hideDeco);
          else addMark(m.from, m.to, "cm-notist-syntax");
        }
        break;
      }
      case "strong":
      case "emph":
      case "strike":
      case "underline":
      case "inline-code": {
        const cls =
          d.kind.type === "strong"
            ? "cm-notist-strong"
            : d.kind.type === "emph"
              ? "cm-notist-em"
              : d.kind.type === "strike"
                ? "cm-notist-strike"
                : d.kind.type === "underline"
                  ? "cm-notist-underline"
                  : "cm-notist-inline-code";
        const active = isRangeTouched(state, focused, from, to);
        addMark(from, to, cls);
        for (const m of d.markers) {
          if (!active) addReplace(m.from, m.to, hideDeco);
          else addMark(m.from, m.to, "cm-notist-syntax");
        }
        break;
      }
      case "link": {
        const active = isRangeTouched(state, focused, from, to);
        if (!active && d.content) {
          for (const m of d.markers) {
            addReplace(m.from, m.to, hideDeco);
          }
          addMark(
            d.content.from,
            d.content.to,
            d.kind.wiki ? "cm-notist-link cm-notist-wikilink" : "cm-notist-link",
          );
        } else {
          addMark(from, to, "cm-notist-link-raw");
        }
        break;
      }
      case "quote": {
        const startLine = doc.lineAt(from).number;
        const endLine = doc.lineAt(to).number;
        for (let ln = startLine; ln <= endLine; ln++) {
          addLine(doc.line(ln).from, "cm-notist-blockquote");
        }
        for (const m of d.kind.line_markers) {
          if (!isLineTouched(state, focused, m.from)) {
            addReplace(m.from, m.to, hideDeco);
          } else {
            addMark(m.from, m.to, "cm-notist-syntax");
          }
        }
        break;
      }
      case "list-item": {
        const marker = d.kind.marker;
        const lineActive = isLineTouched(state, focused, marker.from);
        if (d.kind.checkbox) {
          const cb = d.kind.checkbox;
          if (!lineActive) {
            const hideEnd =
              doc.sliceString(clamp(marker.to), clamp(marker.to + 1)) === " "
                ? marker.to + 1
                : marker.to;
            addReplace(marker.from, hideEnd, hideDeco);
            addReplace(
              cb.span.from,
              cb.span.to,
              Decoration.replace({ widget: new CheckboxWidget(cb.checked) }),
            );
            if (cb.checked) {
              const line = doc.lineAt(clamp(cb.span.from));
              if (line.to > clamp(cb.span.to) + 1) {
                addMark(cb.span.to + 1, line.to, "cm-notist-task-done");
              }
            }
          } else {
            addMark(marker.from, marker.to, "cm-notist-syntax");
            addMark(cb.span.from, cb.span.to, "cm-notist-syntax");
          }
        } else if (!d.kind.ordered) {
          if (!lineActive) {
            addReplace(marker.from, marker.to, bulletDeco);
          } else {
            addMark(marker.from, marker.to, "cm-notist-syntax");
          }
        } else {
          addMark(marker.from, marker.to, "cm-notist-syntax");
        }
        break;
      }
      case "code-block": {
        const startLine = doc.lineAt(from).number;
        const endLine = doc.lineAt(to).number;
        for (let ln = startLine; ln <= endLine; ln++) {
          const lineObj = doc.line(ln);
          const classes = ["cm-notist-codeblock"];
          if (ln === startLine) classes.push("cm-notist-codeblock-start");
          if (ln === endLine) classes.push("cm-notist-codeblock-end");
          addLine(lineObj.from, classes.join(" "));
        }
        if (d.kind.open_fence.to > d.kind.open_fence.from) {
          addMark(d.kind.open_fence.from, d.kind.open_fence.to, "cm-notist-syntax");
        }
        if (d.kind.close_fence && d.kind.close_fence.to > d.kind.close_fence.from) {
          addMark(
            d.kind.close_fence.from,
            d.kind.close_fence.to,
            "cm-notist-syntax",
          );
        }
        break;
      }
      case "divider": {
        if (!isLineTouched(state, focused, from)) {
          addReplace(from, to, hrDeco);
        } else {
          addMark(from, to, "cm-notist-syntax");
        }
        break;
      }
      case "notist-import": {
        addLine(from, "cm-notist-directive-line");
        addMark(from, to, "cm-notist-directive");
        break;
      }
      case "notist-attr": {
        const active = isRangeTouched(state, focused, from, to);
        addMark(
          from,
          to,
          active ? "cm-notist-syntax" : "cm-notist-attr-badge",
        );
        break;
      }
      case "widget-slot":
        // Handled by `widgetField`
        break;
    }
  }

  pending.sort(
    (a, b) =>
      a.from - b.from || a.deco.startSide - b.deco.startSide || a.to - b.to,
  );

  const builder = new RangeSetBuilder<Decoration>();
  let lastReplaceTo = -1;
  for (const item of pending) {
    if (item.isReplace) {
      if (item.from < lastReplaceTo) continue;
      lastReplaceTo = item.to;
    }
    builder.add(item.from, item.to, item.deco);
  }
  return builder.finish();
}

function buildWidgetDecorSet(
  state: EditorState,
  widgets: TrackedWidget[],
  onNavigate?: (target: string) => void,
): DecorationSet {
  const doc = state.doc;
  const docLen = doc.length;
  const focused = state.field(focusField);
  const pending: PendingDeco[] = [];

  for (const w of widgets) {
    const from = Math.max(0, Math.min(w.from, docLen));
    const to = Math.max(from, Math.min(w.to, docLen));
    if (to <= from) continue;

    const active = isRangeTouched(state, focused, from, to);

    if (!active) {
      if (w.html !== null) {
        pending.push({
          from,
          to,
          isReplace: true,
          deco: Decoration.replace({
            widget: new NotistHtmlWidget(w.html, w.isBlock, onNavigate),
            block: w.isBlock,
          }),
        });
      } else if (w.error) {
        pending.push({
          from,
          to,
          isReplace: true,
          deco: Decoration.replace({
            widget: new NotistErrorWidget(w.error, w.isBlock),
            block: w.isBlock,
          }),
        });
      }
    } else if (w.isBlock && (w.html !== null || w.error !== null)) {
      // Editing inside a block widget: unfold source + attach live preview tray directly below.
      const lineEnd = doc.lineAt(to).to;
      pending.push({
        from: lineEnd,
        to: lineEnd,
        deco: Decoration.widget({
          widget: new NotistLivePreviewTrayWidget(
            w.html,
            w.error,
            w.stale,
            onNavigate,
          ),
          block: true,
          side: 1,
        }),
      });
    }
  }

  pending.sort(
    (a, b) =>
      a.from - b.from || a.deco.startSide - b.deco.startSide || a.to - b.to,
  );

  const builder = new RangeSetBuilder<Decoration>();
  let lastReplaceTo = -1;
  for (const item of pending) {
    if (item.isReplace) {
      if (item.from < lastReplaceTo) continue;
      lastReplaceTo = item.to;
    }
    builder.add(item.from, item.to, item.deco);
  }
  return builder.finish();
}

const notistLivePreviewTheme = EditorView.theme({
  ".cm-notist-heading": {
    fontWeight: "500",
    color: "var(--text-primary)",
    letterSpacing: "-0.02em",
  },
  ".cm-notist-h1": {
    fontSize: "26px",
    lineHeight: "1.32",
    paddingTop: "4px",
    paddingBottom: "8px",
  },
  ".cm-notist-h2": {
    fontSize: "20px",
    lineHeight: "1.4",
    paddingTop: "14px",
    paddingBottom: "4px",
  },
  ".cm-notist-h3": {
    fontSize: "17px",
    lineHeight: "1.45",
    paddingTop: "10px",
    paddingBottom: "2px",
  },
  ".cm-notist-h4, .cm-notist-h5, .cm-notist-h6": {
    fontSize: "15px",
    lineHeight: "1.5",
    paddingTop: "6px",
  },
  ".cm-notist-strong": {
    fontWeight: "600",
    color: "var(--text-primary)",
  },
  ".cm-notist-em": {
    fontStyle: "italic",
  },
  ".cm-notist-strike": {
    textDecoration: "line-through",
    color: "var(--text-muted)",
  },
  ".cm-notist-underline": {
    textDecoration: "underline",
  },
  ".cm-notist-inline-code": {
    fontFamily: "var(--font-mono)",
    fontSize: "0.88em",
    backgroundColor: "var(--bg-hover)",
    border: "1px solid var(--border-subtle)",
    borderRadius: "4px",
    padding: "1px 5px",
  },
  ".cm-notist-link": {
    color: "var(--text-primary)",
    textDecoration: "underline",
    textDecorationColor: "var(--border-strong)",
    textUnderlineOffset: "3px",
    cursor: "pointer",
  },
  ".cm-notist-wikilink": {
    textDecorationStyle: "dotted",
  },
  ".cm-notist-link-raw": {
    color: "var(--text-secondary)",
  },
  ".cm-notist-syntax": {
    color: "var(--text-muted)",
    fontFamily: "var(--font-mono)",
    fontSize: "0.86em",
    fontWeight: "400",
  },
  ".cm-notist-blockquote": {
    borderLeft: "2px solid var(--border-strong)",
    paddingLeft: "14px !important",
    color: "var(--text-secondary)",
  },
  ".cm-notist-bullet": {
    display: "inline-block",
    width: "5px",
    height: "5px",
    borderRadius: "50%",
    backgroundColor: "var(--text-muted)",
    verticalAlign: "middle",
    margin: "0 4px 2px 2px",
  },
  ".cm-notist-checkbox": {
    appearance: "none",
    width: "14px",
    height: "14px",
    margin: "0 6px -2px 0",
    borderRadius: "3px",
    border: "1.25px solid var(--border-strong)",
    backgroundColor: "transparent",
    cursor: "pointer",
    position: "relative",
    verticalAlign: "baseline",
  },
  ".cm-notist-checkbox:checked": {
    backgroundColor: "var(--text-primary)",
    borderColor: "var(--text-primary)",
  },
  ".cm-notist-checkbox:checked::after": {
    content: '""',
    position: "absolute",
    left: "4px",
    top: "1px",
    width: "4px",
    height: "7px",
    border: "solid var(--bg-canvas)",
    borderWidth: "0 1.5px 1.5px 0",
    transform: "rotate(45deg)",
  },
  ".cm-notist-task-done": {
    color: "var(--text-muted)",
    textDecoration: "line-through",
  },
  ".cm-notist-hr": {
    border: "none",
    borderTop: "1px solid var(--border)",
    margin: "12px 0",
  },
  ".cm-notist-codeblock": {
    backgroundColor: "var(--bg-chrome)",
    fontFamily: "var(--font-mono)",
    fontSize: "13px",
    lineHeight: "1.6",
    paddingLeft: "14px !important",
    paddingRight: "14px !important",
  },
  ".cm-notist-codeblock-start": {
    borderTopLeftRadius: "6px",
    borderTopRightRadius: "6px",
    paddingTop: "8px !important",
  },
  ".cm-notist-codeblock-end": {
    borderBottomLeftRadius: "6px",
    borderBottomRightRadius: "6px",
    paddingBottom: "8px !important",
  },
  ".cm-notist-directive": {
    fontFamily: "var(--font-mono)",
    fontSize: "0.84em",
    color: "var(--text-muted)",
  },
  ".cm-notist-attr-badge": {
    fontFamily: "var(--font-mono)",
    fontSize: "0.8em",
    color: "var(--text-muted)",
    backgroundColor: "var(--bg-hover)",
    borderRadius: "4px",
    padding: "0 4px",
  },
  ".cm-notist-block-widget": {
    margin: "8px 0",
    padding: "10px 14px",
    borderRadius: "8px",
    border: "1px solid var(--border-subtle)",
    backgroundColor: "var(--bg-chrome)",
    cursor: "pointer",
  },
  ".cm-notist-inline-widget": {
    display: "inline-block",
    verticalAlign: "baseline",
    cursor: "pointer",
  },
  ".cm-notist-block-widget table, .cm-notist-preview-tray-body table": {
    width: "100%",
    borderCollapse: "collapse",
    fontSize: "14px",
  },
  ".cm-notist-block-widget th, .cm-notist-block-widget td, .cm-notist-preview-tray-body th, .cm-notist-preview-tray-body td":
    {
      border: "1px solid var(--border-subtle)",
      padding: "6px 10px",
    },
  ".cm-notist-block-widget img, .cm-notist-preview-tray-body img": {
    maxWidth: "100%",
    borderRadius: "6px",
  },
  ".cm-notist-block-widget aside.callout, .cm-notist-preview-tray-body aside.callout":
    {
      borderLeft: "3px solid var(--border-strong)",
      paddingLeft: "12px",
      margin: "0",
    },
  ".cm-notist-widget-error": {
    fontFamily: "var(--font-mono)",
    fontSize: "12px",
    color: "#e05252",
    backgroundColor: "rgba(224, 82, 82, 0.08)",
    border: "1px solid rgba(224, 82, 82, 0.3)",
    borderRadius: "6px",
  },
  ".cm-notist-widget-error-block": {
    padding: "8px 12px",
    margin: "6px 0",
    whiteSpace: "pre-wrap",
  },
  ".cm-notist-widget-error-inline": {
    padding: "1px 6px",
  },
  ".cm-notist-preview-tray": {
    margin: "4px 0 10px 0",
    borderRadius: "8px",
    border: "1px solid var(--border)",
    backgroundColor: "var(--bg-chrome)",
    overflow: "hidden",
  },
  ".cm-notist-preview-tray-stale": {
    opacity: "0.78",
  },
  ".cm-notist-preview-tray-header": {
    fontSize: "11px",
    fontFamily: "var(--font-mono)",
    color: "var(--text-muted)",
    padding: "4px 10px",
    borderBottom: "1px solid var(--border-subtle)",
  },
  ".cm-notist-preview-tray-body": {
    padding: "10px 14px",
  },
  ".cm-notist-preview-tray-error": {
    fontFamily: "var(--font-mono)",
    fontSize: "12px",
    color: "#e05252",
    padding: "6px 12px",
    borderBottom: "1px solid var(--border-subtle)",
    whiteSpace: "pre-wrap",
  },
});

export function createNotistLivePreviewExtension(
  options: NotistPreviewOptions,
): Extension {
  const decorField = StateField.define<DecorFieldState>({
    create: () => ({ version: 0, decors: [] }),
    update(prev, tr) {
      let next = prev;
      if (tr.docChanged && prev.decors.length > 0) {
        next = {
          version: prev.version,
          decors: prev.decors.map((d) => mapDecor(tr.changes, d)),
        };
      }
      for (const effect of tr.effects) {
        if (effect.is(setDecorsEffect) && effect.value.version >= next.version) {
          next = effect.value;
        }
      }
      return next;
    },
  });

  // Note: `EditorView.decorations.compute` lets us read both `decorField`,
  // `focusField`, and `state.selection` cleanly in one place!
  const decorProvider = EditorView.decorations.compute(
    [decorField, focusField, "selection", "doc"],
    (state) => buildDecorSet(state, state.field(decorField).decors),
  );

  const widgetField = StateField.define<WidgetFieldState>({
    create: () => ({ version: 0, widgets: [] }),
    update(prev, tr) {
      let next = prev;
      if (tr.docChanged && prev.widgets.length > 0) {
        const remapped = prev.widgets.map((w) => {
          let touched = false;
          tr.changes.iterChangedRanges((fromA, toA) => {
            if (fromA <= w.to && toA >= w.from) {
              touched = true;
            }
          });
          const from = tr.changes.mapPos(w.from, 1);
          const to = Math.max(from, tr.changes.mapPos(w.to, -1));
          return { ...w, from, to, stale: w.stale || touched };
        });
        next = { version: prev.version, widgets: remapped };
      }

      for (const effect of tr.effects) {
        if (
          effect.is(setWidgetsEffect) &&
          effect.value.version >= next.version
        ) {
          const prevBySlot = new Map(
            next.widgets.map((w) => [w.slotId, w] as const),
          );
          const merged: TrackedWidget[] = effect.value.widgets.map((w) => {
            const old = prevBySlot.get(w.slotId);
            return {
              slotId: w.slotId,
              from: w.from,
              to: w.to,
              isBlock: w.isBlock,
              // Preserve last successful HTML while user edits mid-error so preview tray stays helpful
              html: w.html ?? old?.html ?? null,
              error: w.error,
              stale: false,
            };
          });
          next = { version: effect.value.version, widgets: merged };
        }
      }
      return next;
    },
  });

  const widgetProvider = EditorView.decorations.compute(
    [widgetField, focusField, "selection", "doc"],
    (state) =>
      buildWidgetDecorSet(
        state,
        state.field(widgetField).widgets,
        options.onNavigate,
      ),
  );

  const coordinatorPlugin = ViewPlugin.fromClass(
    class {
      private docVersion = 0;
      private destroyed = false;
      private widgetTimer: number | null = null;
      private unsubscribeDep: (() => void) | null = null;

      constructor(private readonly view: EditorView) {
        this.unsubscribeDep = options.client.onDependencyChanged(() => {
          this.scheduleWidgets(this.docVersion, 0);
        });
        this.triggerHotPath(view.state.doc.toString(), true);
      }

      update(update: ViewUpdate) {
        if (update.docChanged) {
          this.docVersion += 1;
          this.triggerHotPath(update.state.doc.toString(), false);
        }
      }

      private triggerHotPath(content: string, immediateWidgets: boolean) {
        const version = this.docVersion;
        void options.client
          .parseDecor(options.path, content)
          .then((doc) => {
            if (this.destroyed || version !== this.docVersion || !doc) return;
            this.view.dispatch({
              effects: setDecorsEffect.of({ version, decors: doc.decors }),
            });
          })
          .catch(() => {
            // Keep existing mapped decorations if worker fails transiently
          });

        this.scheduleWidgets(version, immediateWidgets ? 0 : 180);
      }

      private scheduleWidgets(version: number, delayMs: number) {
        if (this.widgetTimer !== null) {
          window.clearTimeout(this.widgetTimer);
        }
        this.widgetTimer = window.setTimeout(() => {
          this.widgetTimer = null;
          void options.client
            .evalWidgets(options.path)
            .then((res) => {
              if (this.destroyed || version !== this.docVersion || !res) return;
              this.view.dispatch({
                effects: setWidgetsEffect.of({
                  version,
                  widgets: res.widgets,
                }),
              });
            })
            .catch(() => {
              // Ignore stale or transient worker errors
            });
        }, delayMs);
      }

      destroy() {
        this.destroyed = true;
        if (this.widgetTimer !== null) {
          window.clearTimeout(this.widgetTimer);
          this.widgetTimer = null;
        }
        this.unsubscribeDep?.();
        this.unsubscribeDep = null;
      }
    },
  );

  const focusHandlers = EditorView.domEventHandlers({
    focus(_event, view) {
      view.dispatch({ effects: setFocusEffect.of(true) });
    },
    blur(_event, view) {
      view.dispatch({ effects: setFocusEffect.of(false) });
    },
  });

  return [
    focusField,
    decorField,
    decorProvider,
    widgetField,
    widgetProvider,
    focusHandlers,
    coordinatorPlugin,
    notistLivePreviewTheme,
  ];
}
