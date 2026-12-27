import { syntaxTree } from "@codemirror/language";
import { RangeSetBuilder, type Extension } from "@codemirror/state";
import {
  Decoration,
  type DecorationSet,
  EditorView,
  ViewPlugin,
  type ViewUpdate,
  WidgetType,
} from "@codemirror/view";
import { isAudioPath, isVideoPath } from "../extensions";
import { bindAssetContainer } from "../../store/assetHotReload";
import {
  analyzeListContext,
  formatListContIndentStyle,
  formatListPrefixStyle,
  ListBulletWidget,
  listLayoutMetricsPlugin,
  measureVisualSpaces,
  sharedListLayoutTheme,
} from "./listLayout";
import {
  createMarkdownCommentLivePreviewExtension,
  findMarkdownComments,
  isRangeInsideComments,
} from "./markdownComments";
import { getMermaidBlockStartOffsets } from "./mermaidBlocks";
import { createMermaidPreviewExtension } from "./mermaidPreview";
import { extractMarkdownImages, findPipeTables } from "./tableModel";
import {
  createMarkdownImageElement,
  createTablePreviewExtension,
} from "./tablePreview";

export interface MarkdownLivePreviewOptions {
  docPath?: string;
  onNavigate?: (target: string) => void;
}

interface PendingDeco {
  from: number;
  to: number;
  deco: Decoration;
  isReplace?: boolean;
}

const MD_MEDIA_CODE_ICON_SVG = `<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="5.5 4.5 2 8 5.5 11.5"/><polyline points="10.5 4.5 14 8 10.5 11.5"/><line x1="9" y1="3" x2="7" y2="13"/></svg>`;

function eventTargetsMediaOrToolbar(event: Event): boolean {
  const matchesTarget = (node: unknown): boolean => {
    if (!node || typeof node !== "object") return false;
    const el = node as Element;
    if (typeof el.matches === "function") {
      if (
        el.matches("video, audio, .cm-md-media-toolbar, .cm-md-media-action")
      ) {
        return true;
      }
    } else if (typeof el.tagName === "string") {
      const tag = el.tagName.toLowerCase();
      if (tag === "video" || tag === "audio") return true;
    }
    return false;
  };

  const path =
    typeof event.composedPath === "function" ? event.composedPath() : [];
  if (path.length > 0) {
    for (const node of path) {
      if (matchesTarget(node)) return true;
    }
    return false;
  }

  const target = event.target as Element | null;
  if (!target) return false;
  if (typeof target.closest === "function") {
    return Boolean(
      target.closest("video, audio, .cm-md-media-toolbar, .cm-md-media-action"),
    );
  }
  return matchesTarget(target);
}

const markdownMediaCleanups = new WeakMap<HTMLElement, () => void>();

export class MarkdownImageWidget extends WidgetType {
  private readonly isVideo: boolean;
  private readonly isAudio: boolean;

  constructor(
    private readonly rawSrc: string,
    private readonly alt: string,
    private readonly title: string | null,
    private readonly docPath: string,
  ) {
    super();
    this.isVideo = isVideoPath(rawSrc);
    this.isAudio = !this.isVideo && isAudioPath(rawSrc);
  }

  private get isMedia(): boolean {
    return this.isVideo || this.isAudio;
  }

  eq(other: MarkdownImageWidget): boolean {
    return (
      this.rawSrc === other.rawSrc &&
      this.alt === other.alt &&
      this.title === other.title &&
      this.docPath === other.docPath
    );
  }

  toDOM(view: EditorView): HTMLElement {
    const el = createMarkdownImageElement(
      this.rawSrc,
      this.alt,
      this.title,
      this.docPath,
      this.isVideo
        ? "cm-md-video"
        : this.isAudio
          ? "cm-md-audio"
          : "cm-md-image",
    );

    const enterSourceMode = () => {
      const pos = view.posAtDOM(el);
      view.dispatch({ selection: { anchor: pos } });
      view.focus();
    };

    if (!this.isMedia) {
      el.addEventListener("mousedown", (e) => {
        e.preventDefault();
        enterSourceMode();
      });
      markdownMediaCleanups.set(el, bindAssetContainer(el));
      return el;
    }

    if (el.querySelector("video, audio")) {
      const toolbar = document.createElement("span");
      toolbar.className = "cm-md-media-toolbar";

      const sourceBtn = document.createElement("button");
      sourceBtn.type = "button";
      sourceBtn.className = "cm-md-media-action";
      sourceBtn.title = "Edit Markdown source";
      sourceBtn.setAttribute("aria-label", "Edit Markdown source");
      sourceBtn.innerHTML = MD_MEDIA_CODE_ICON_SVG;
      sourceBtn.addEventListener("mousedown", (e) => {
        e.preventDefault();
        e.stopPropagation();
      });
      sourceBtn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        enterSourceMode();
      });
      toolbar.appendChild(sourceBtn);
      el.appendChild(toolbar);
    }

    el.addEventListener("mousedown", (e) => {
      if (eventTargetsMediaOrToolbar(e)) return;
      e.preventDefault();
      enterSourceMode();
    });
    markdownMediaCleanups.set(el, bindAssetContainer(el));
    return el;
  }

  destroy(dom: HTMLElement): void {
    markdownMediaCleanups.get(dom)?.();
    markdownMediaCleanups.delete(dom);
  }

  ignoreEvent(event: Event): boolean {
    if (this.isMedia) {
      return true;
    }
    return event.type !== "mousedown";
  }
}

class CheckboxWidget extends WidgetType {
  constructor(
    private readonly checked: boolean,
    private readonly pos: number,
  ) {
    super();
  }

  toDOM(view: EditorView): HTMLElement {
    const input = document.createElement("input");
    input.type = "checkbox";
    input.className = "cm-md-checkbox";
    input.checked = this.checked;
    input.addEventListener("mousedown", (e) => {
      e.preventDefault();
    });
    input.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      const next = this.checked ? "[ ]" : "[x]";
      view.dispatch({
        changes: { from: this.pos, to: this.pos + 3, insert: next },
      });
    });
    return input;
  }

  eq(other: CheckboxWidget): boolean {
    return other.checked === this.checked && other.pos === this.pos;
  }

  ignoreEvent(): boolean {
    return true;
  }
}

class HorizontalRuleWidget extends WidgetType {
  toDOM(): HTMLElement {
    const hr = document.createElement("hr");
    hr.className = "cm-md-hr";
    return hr;
  }
  eq(): boolean {
    return true;
  }
}

const hideDeco = Decoration.replace({});
const bulletDecos = [
  Decoration.replace({ widget: new ListBulletWidget(0) }),
  Decoration.replace({ widget: new ListBulletWidget(1) }),
  Decoration.replace({ widget: new ListBulletWidget(2) }),
] as const;
const hrDeco = Decoration.replace({ widget: new HorizontalRuleWidget() });

function isEditorActive(view: EditorView): boolean {
  if (view.hasFocus) return true;
  return (
    typeof document !== "undefined" &&
    !document.hasFocus() &&
    document.activeElement === view.contentDOM
  );
}

function isRangeTouched(view: EditorView, from: number, to: number): boolean {
  if (!isEditorActive(view)) return false;
  for (const range of view.state.selection.ranges) {
    if (range.from <= to && range.to >= from) {
      return true;
    }
  }
  return false;
}

function isLineTouched(view: EditorView, pos: number): boolean {
  if (!isEditorActive(view)) return false;
  const line = view.state.doc.lineAt(pos);
  return isRangeTouched(view, line.from, line.to);
}

export function buildMarkdownDecorations(
  view: EditorView,
  docPath: string,
): DecorationSet {
  const { state } = view;
  const doc = state.doc;
  const comments = findMarkdownComments(doc);
  const mermaidStarts = getMermaidBlockStartOffsets(doc);
  const listCtx = analyzeListContext(doc);
  const excludedContLines = new Set<number>();
  for (const tbl of findPipeTables(doc)) {
    for (let ln = tbl.startLine; ln <= tbl.endLine; ln++) {
      excludedContLines.add(ln);
    }
  }
  const pending: PendingDeco[] = [];

  const addMark = (from: number, to: number, cls: string) => {
    if (to <= from) return;
    pending.push({ from, to, deco: Decoration.mark({ class: cls }) });
  };

  const addLine = (
    pos: number,
    cls: string,
    attributes?: Record<string, string>,
  ) => {
    const line = doc.lineAt(pos);
    pending.push({
      from: line.from,
      to: line.from,
      deco: Decoration.line({ class: cls, attributes }),
    });
  };

  const addReplace = (from: number, to: number, deco: Decoration) => {
    if (to <= from) return;
    pending.push({ from, to, deco, isReplace: true });
  };

  for (const { from, to } of view.visibleRanges) {
    syntaxTree(state).iterate({
      from,
      to,
      enter(node) {
        const name = node.name;

        if (
          comments.length > 0 &&
          isRangeInsideComments(comments, node.from, node.to)
        ) {
          return false;
        }

        // GFM Pipe Tables are rendered & edited by `tablePreview`.
        if (name === "Table") {
          const startLine = doc.lineAt(node.from).number;
          const endPos = node.to > node.from ? node.to - 1 : node.from;
          const endLine = doc.lineAt(endPos).number;
          for (let ln = startLine; ln <= endLine; ln++) {
            excludedContLines.add(ln);
          }
          return false;
        }

        // ATX Headings (# .. ######)
        if (name.startsWith("ATXHeading")) {
          const level = name.slice("ATXHeading".length);
          addLine(node.from, `cm-md-heading cm-md-h${level}`);
          const lineActive = isLineTouched(view, node.from);
          const markNode = node.node.getChild("HeaderMark");
          if (markNode) {
            if (!lineActive) {
              const afterMark =
                doc.sliceString(markNode.to, markNode.to + 1) === " "
                  ? markNode.to + 1
                  : markNode.to;
              addReplace(markNode.from, afterMark, hideDeco);
            } else {
              addMark(markNode.from, markNode.to, "cm-md-syntax");
            }
          }
          return;
        }

        // Bold (**text** / __text__)
        if (name === "StrongEmphasis") {
          const active = isRangeTouched(view, node.from, node.to);
          addMark(node.from, node.to, "cm-md-strong");
          const marks = node.node.getChildren("EmphasisMark");
          for (const m of marks) {
            if (!active) addReplace(m.from, m.to, hideDeco);
            else addMark(m.from, m.to, "cm-md-syntax");
          }
          return;
        }

        // Italic (*text* / _text_)
        if (name === "Emphasis") {
          const active = isRangeTouched(view, node.from, node.to);
          addMark(node.from, node.to, "cm-md-em");
          const marks = node.node.getChildren("EmphasisMark");
          for (const m of marks) {
            if (!active) addReplace(m.from, m.to, hideDeco);
            else addMark(m.from, m.to, "cm-md-syntax");
          }
          return;
        }

        // Strikethrough (~~text~~)
        if (name === "Strikethrough") {
          const active = isRangeTouched(view, node.from, node.to);
          addMark(node.from, node.to, "cm-md-strike");
          const marks = node.node.getChildren("StrikethroughMark");
          for (const m of marks) {
            if (!active) addReplace(m.from, m.to, hideDeco);
            else addMark(m.from, m.to, "cm-md-syntax");
          }
          return;
        }

        // Inline code (`code`)
        if (name === "InlineCode") {
          const active = isRangeTouched(view, node.from, node.to);
          addMark(node.from, node.to, "cm-md-inline-code");
          const marks = node.node.getChildren("CodeMark");
          for (const m of marks) {
            if (!active) addReplace(m.from, m.to, hideDeco);
            else addMark(m.from, m.to, "cm-md-syntax");
          }
          return;
        }

        // Markdown image (![alt](url))
        if (name === "Image") {
          const active = isRangeTouched(view, node.from, node.to);
          const raw = doc.sliceString(node.from, node.to);
          const parsed = extractMarkdownImages(raw)[0];
          if (!active && parsed) {
            addReplace(
              node.from,
              node.to,
              Decoration.replace({
                widget: new MarkdownImageWidget(
                  parsed.src,
                  parsed.alt,
                  parsed.title,
                  docPath,
                ),
              }),
            );
          } else {
            addMark(node.from, node.to, "cm-md-link-raw");
          }
          return false;
        }

        // Markdown link ([label](url))
        if (name === "Link") {
          const active = isRangeTouched(view, node.from, node.to);
          const marks = node.node.getChildren("LinkMark");
          const urlNode = node.node.getChild("URL");
          if (!active && marks.length >= 2 && urlNode) {
            const openBracket = marks[0];
            const closeBracket = marks[1];
            addReplace(openBracket.from, openBracket.to, hideDeco);
            addMark(openBracket.to, closeBracket.from, "cm-md-link");
            addReplace(closeBracket.from, node.to, hideDeco);
          } else {
            addMark(node.from, node.to, "cm-md-link-raw");
          }
          return;
        }

        // Blockquote (> quote)
        if (name === "Blockquote") {
          const startLine = doc.lineAt(node.from).number;
          const endLine = doc.lineAt(node.to).number;
          for (let ln = startLine; ln <= endLine; ln++) {
            excludedContLines.add(ln);
            addLine(doc.line(ln).from, "cm-md-blockquote");
          }
          return;
        }

        if (name === "QuoteMark") {
          if (!isLineTouched(view, node.from)) {
            const after =
              doc.sliceString(node.to, node.to + 1) === " "
                ? node.to + 1
                : node.to;
            addReplace(node.from, after, hideDeco);
          } else {
            addMark(node.from, node.to, "cm-md-syntax");
          }
          return;
        }

        // Horizontal rule (---)
        if (name === "HorizontalRule") {
          if (!isLineTouched(view, node.from)) {
            addReplace(node.from, node.to, hrDeco);
          } else {
            addMark(node.from, node.to, "cm-md-syntax");
          }
          return;
        }

        // Task list checkbox (- [ ] / - [x])
        if (name === "TaskMarker") {
          const text = doc.sliceString(node.from, node.to);
          const checked = text.toLowerCase() === "[x]";
          const lineActive = isLineTouched(view, node.from);
          if (!lineActive) {
            addReplace(
              node.from,
              node.to,
              Decoration.replace({
                widget: new CheckboxWidget(checked, node.from),
              }),
            );
            if (checked) {
              const line = doc.lineAt(node.from);
              if (line.to > node.to + 1) {
                addMark(node.to + 1, line.to, "cm-md-task-done");
              }
            }
          } else {
            addMark(node.from, node.to, "cm-md-syntax");
          }
          return;
        }

        // List marker (- / * / + / 1.)
        if (name === "ListMark") {
          const markText = doc.sliceString(node.from, node.to);
          const isUnordered =
            markText === "-" || markText === "*" || markText === "+";
          const line = doc.lineAt(node.from);
          const lineInfo = listCtx[line.number - 1];
          const depth =
            lineInfo && lineInfo.kind === "item" ? lineInfo.depth : 0;
          const lineActive = isLineTouched(view, node.from);

          if (!isUnordered) {
            addMark(node.from, node.to, "cm-md-syntax");
            return;
          }

          const isTaskLine = /^\s*[-*+]\s+\[[ xX]\]/.test(line.text);

          if (!lineActive) {
            if (isTaskLine) {
              const after =
                doc.sliceString(node.to, node.to + 1) === " "
                  ? node.to + 1
                  : node.to;
              addReplace(node.from, after, hideDeco);
            } else {
              const after =
                doc.sliceString(node.to, node.to + 1) === " "
                  ? node.to + 1
                  : node.to;
              addReplace(node.from, after, bulletDecos[depth % 3]!);
            }
          } else {
            addMark(node.from, node.to, "cm-md-syntax");
          }
          return;
        }

        // Fenced code block (``` ... ```)
        if (name === "FencedCode") {
          const startLine = doc.lineAt(node.from).number;
          const endLine = doc.lineAt(node.to).number;
          for (let ln = startLine; ln <= endLine; ln++) {
            excludedContLines.add(ln);
          }
          if (mermaidStarts.has(doc.line(startLine).from)) {
            // Closed Mermaid blocks are styled and rendered by `mermaidPreview`.
            return false;
          }
          for (let ln = startLine; ln <= endLine; ln++) {
            const lineObj = doc.line(ln);
            const classes = ["cm-md-codeblock"];
            if (ln === startLine) classes.push("cm-md-codeblock-start");
            if (ln === endLine) classes.push("cm-md-codeblock-end");
            addLine(lineObj.from, classes.join(" "));
          }
          const info = node.node.getChild("CodeInfo");
          if (info) addMark(info.from, info.to, "cm-md-syntax");
          // Nested Markdown is example source, never live preview content.
          return false;
        }
      },
    });
  }

  // Apply unified list hanging indentation (`.cm-list-line`) and continuation
  // indentation (`.cm-list-cont-line`) across visible ranges.
  const visitedListLines = new Set<number>();
  for (const { from, to } of view.visibleRanges) {
    const startLn = doc.lineAt(from).number;
    const endLn = doc.lineAt(to).number;
    for (let ln = startLn; ln <= endLn; ln++) {
      if (visitedListLines.has(ln)) continue;
      visitedListLines.add(ln);
      const info = listCtx[ln - 1];
      if (!info) continue;
      const line = doc.line(ln);
      if (
        comments.length > 0 &&
        isRangeInsideComments(comments, line.from, line.to)
      ) {
        continue;
      }

      if (info.kind === "item") {
        const lineActive = isLineTouched(view, line.from);
        const leadingVisualSpaces =
          info.indentLen > 0
            ? measureVisualSpaces(
                line.text.slice(0, info.indentLen),
                state.tabSize,
              )
            : 0;
        const markerTo = line.from + info.markerEnd;
        const markerMonoLen = info.markerEnd - info.markerStart;
        const hasSpaceAfterMarker =
          doc.sliceString(markerTo, markerTo + 1) === " ";

        addLine(line.from, "cm-list-line", {
          style: `--list-depth: ${info.depth}`,
        });
        if (!lineActive && info.indentLen > 0) {
          addReplace(line.from, line.from + info.indentLen, hideDeco);
        }

        if (info.ordered) {
          const prefixSpaces =
            (lineActive ? leadingVisualSpaces : 0) +
            (hasSpaceAfterMarker ? 1 : 0);
          addLine(line.from, "cm-list-line-prefix", {
            style: formatListPrefixStyle(prefixSpaces, markerMonoLen),
          });
        } else if (lineActive) {
          const taskMatch = /^([ \t]+)(\[[ xX]\])( ?)/.exec(
            line.text.slice(info.markerEnd),
          );
          if (taskMatch) {
            const wsBetween = taskMatch[1]!;
            const cbText = taskMatch[2]!;
            const hasSpaceAfterCb = taskMatch[3] === " ";
            const prefixSpaces =
              leadingVisualSpaces +
              measureVisualSpaces(wsBetween, state.tabSize) +
              (hasSpaceAfterCb ? 1 : 0);
            const prefixMono = markerMonoLen + cbText.length;
            addLine(line.from, "cm-list-line-prefix", {
              style: formatListPrefixStyle(prefixSpaces, prefixMono),
            });
          } else {
            const prefixSpaces =
              leadingVisualSpaces + (hasSpaceAfterMarker ? 1 : 0);
            addLine(line.from, "cm-list-line-prefix", {
              style: formatListPrefixStyle(prefixSpaces, markerMonoLen),
            });
          }
        }
      } else if (
        info.kind === "continuation" &&
        !info.inFencedCode &&
        !info.inMathBlock &&
        !excludedContLines.has(ln) &&
        line.text.trim().length > 0
      ) {
        const lineActive = isLineTouched(view, line.from);
        addLine(line.from, "cm-list-cont-line", {
          style: `--list-cont-depth: ${info.enclosingDepth}`,
        });
        if (info.indentLen > 0) {
          if (!lineActive) {
            addReplace(line.from, line.from + info.indentLen, hideDeco);
          } else {
            const visualSpaces = measureVisualSpaces(
              line.text.slice(0, info.indentLen),
              state.tabSize,
            );
            addLine(line.from, "cm-list-cont-line-active", {
              style: formatListContIndentStyle(visualSpaces),
            });
          }
        }
      }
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

function createMarkdownLivePreviewPlugin(docPath: string) {
  return ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;
      private lastActive: boolean;
      private destroyed = false;
      private readonly onWindowFocus: () => void;

      constructor(private readonly view: EditorView) {
        this.lastActive = isEditorActive(view);
        this.decorations = buildMarkdownDecorations(view, docPath);
        this.onWindowFocus = () => {
          queueMicrotask(() => {
            if (this.destroyed) return;
            if (this.lastActive && !isEditorActive(this.view)) {
              this.view.dispatch({});
            }
          });
        };
        window.addEventListener("focus", this.onWindowFocus);
      }
      update(update: ViewUpdate) {
        const active = isEditorActive(update.view);
        if (
          update.docChanged ||
          update.viewportChanged ||
          update.selectionSet ||
          active !== this.lastActive
        ) {
          this.lastActive = active;
          this.decorations = buildMarkdownDecorations(update.view, docPath);
        }
      }
      destroy() {
        this.destroyed = true;
        window.removeEventListener("focus", this.onWindowFocus);
      }
    },
    {
      decorations: (v) => v.decorations,
    },
  );
}

const markdownLivePreviewTheme = EditorView.theme({
  ".cm-md-heading": {
    fontWeight: "500",
    color: "var(--text-primary)",
    letterSpacing: "-0.02em",
  },
  ".cm-md-h1": {
    fontSize: "26px",
    lineHeight: "1.32",
    paddingTop: "4px",
    paddingBottom: "8px",
  },
  ".cm-md-h2": {
    fontSize: "20px",
    lineHeight: "1.4",
    paddingTop: "14px",
    paddingBottom: "4px",
  },
  ".cm-md-h3": {
    fontSize: "17px",
    lineHeight: "1.45",
    paddingTop: "10px",
    paddingBottom: "2px",
  },
  ".cm-md-h4, .cm-md-h5, .cm-md-h6": {
    fontSize: "15px",
    lineHeight: "1.5",
    paddingTop: "6px",
  },
  ".cm-md-strong": {
    fontWeight: "600",
    color: "var(--text-primary)",
  },
  ".cm-md-em": {
    fontStyle: "italic",
  },
  ".cm-md-strike": {
    textDecoration: "line-through",
    color: "var(--text-muted)",
  },
  ".cm-md-inline-code": {
    fontFamily: "var(--font-mono)",
    fontSize: "0.88em",
    backgroundColor: "var(--bg-hover)",
    border: "1px solid var(--border-subtle)",
    borderRadius: "4px",
    padding: "1px 5px",
  },
  ".cm-md-link": {
    color: "var(--text-primary)",
    textDecoration: "underline",
    textDecorationColor: "var(--border-strong)",
    textUnderlineOffset: "3px",
  },
  ".cm-md-link-raw": {
    color: "var(--text-secondary)",
  },
  ".cm-md-syntax": {
    color: "var(--text-muted)",
    fontFamily: "var(--font-mono)",
    fontSize: "0.86em",
    fontWeight: "400",
  },
  ".cm-md-blockquote": {
    borderLeft: "2px solid var(--border-strong)",
    paddingLeft: "14px !important",
    color: "var(--text-secondary)",
  },
  ".cm-md-checkbox": {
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
    textIndent: "0",
  },
  ".cm-md-checkbox:checked": {
    backgroundColor: "var(--text-primary)",
    borderColor: "var(--text-primary)",
  },
  ".cm-md-checkbox:checked::after": {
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
  ".cm-md-task-done": {
    color: "var(--text-muted)",
    textDecoration: "line-through",
  },
  ".cm-md-hr": {
    border: "none",
    borderTop: "1px solid var(--border)",
    margin: "12px 0",
  },
  ".cm-md-codeblock": {
    backgroundColor: "var(--bg-code-surface, var(--bg-chrome))",
    fontFamily: "var(--font-mono)",
    fontSize: "13px",
    lineHeight: "1.6",
    paddingLeft: "14px !important",
    paddingRight: "14px !important",
    cursor: "text",
  },
  ".cm-md-codeblock-start": {
    borderTopLeftRadius: "6px",
    borderTopRightRadius: "6px",
    paddingTop: "8px !important",
  },
  ".cm-md-codeblock-end": {
    borderBottomLeftRadius: "6px",
    borderBottomRightRadius: "6px",
    paddingBottom: "8px !important",
  },
  ".cm-md-image": {
    display: "block",
    maxWidth: "100%",
    height: "auto",
    borderRadius: "6px",
    margin: "6px 0",
    cursor: "pointer",
    textIndent: "0",
  },
  ".cm-md-video-wrap": {
    position: "relative",
    display: "inline-block",
    maxWidth: "100%",
    boxSizing: "border-box",
    margin: "6px 0",
    verticalAlign: "middle",
    textIndent: "0",
  },
  ".cm-md-video": {
    display: "block",
    maxWidth: "100%",
    maxHeight: "min(70vh, 540px)",
    height: "auto",
    boxSizing: "border-box",
    borderRadius: "6px",
    backgroundColor: "var(--bg-chrome)",
    cursor: "default",
    textIndent: "0",
  },
  ".cm-md-audio-wrap": {
    position: "relative",
    display: "inline-flex",
    alignItems: "center",
    gap: "6px",
    width: "min(100%, 556px)",
    maxWidth: "100%",
    boxSizing: "border-box",
    margin: "6px 0",
    verticalAlign: "middle",
    textIndent: "0",
  },
  ".cm-md-audio": {
    display: "block",
    flex: "1 1 auto",
    minWidth: "0",
    maxWidth: "100%",
    boxSizing: "border-box",
    borderRadius: "6px",
    cursor: "default",
    textIndent: "0",
  },
  ".cm-md-media-toolbar": {
    position: "absolute",
    top: "6px",
    right: "6px",
    zIndex: "5",
    display: "flex",
    alignItems: "center",
    gap: "2px",
    padding: "2px",
    borderRadius: "5px",
    border: "1px solid var(--border)",
    backgroundColor: "color-mix(in srgb, var(--bg-canvas) 82%, transparent)",
    backdropFilter: "blur(6px)",
    opacity: "0",
    pointerEvents: "none",
    transition: "opacity 120ms ease",
  },
  ".cm-md-audio-wrap .cm-md-media-toolbar": {
    position: "static",
    flexShrink: "0",
  },
  ".cm-md-video-wrap:hover .cm-md-media-toolbar, .cm-md-audio-wrap:hover .cm-md-media-toolbar, .cm-md-media-toolbar:has(.cm-md-media-action:focus-visible)":
    {
      opacity: "1",
      pointerEvents: "auto",
    },
  ".cm-md-media-action": {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    padding: "3px 5px",
    borderRadius: "4px",
    border: "1px solid transparent",
    backgroundColor: "transparent",
    color: "var(--text-secondary)",
    cursor: "pointer",
  },
  ".cm-md-media-action:hover, .cm-md-media-action:focus-visible": {
    backgroundColor: "var(--bg-hover)",
    color: "var(--text-primary)",
    outline: "none",
  },
});

export function createMarkdownLivePreviewExtension(
  options: MarkdownLivePreviewOptions = {},
): Extension {
  const docPath = options.docPath ?? "";
  return [
    createMarkdownLivePreviewPlugin(docPath),
    listLayoutMetricsPlugin,
    sharedListLayoutTheme,
    markdownLivePreviewTheme,
    createMarkdownCommentLivePreviewExtension(),
    createTablePreviewExtension({
      docPath,
      onNavigate: options.onNavigate,
    }),
    createMermaidPreviewExtension(),
  ];
}
