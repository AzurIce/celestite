import type {
  Completion,
  CompletionContext,
  CompletionResult,
} from "@codemirror/autocomplete";
import {
  linter,
  lintKeymap,
  setDiagnostics,
  type Diagnostic as CmDiagnostic,
} from "@codemirror/lint";
import {
  EditorState,
  type ChangeSet,
  type Extension,
  type Text,
} from "@codemirror/state";
import {
  EditorView,
  hoverTooltip,
  keymap,
  ViewPlugin,
  type Tooltip,
  type ViewUpdate,
} from "@codemirror/view";
import type {
  LspCompletionItem,
  LspDefinitionResult,
  LspDiagnostic,
  LspHover,
  LspLocation,
  LspLocationLink,
  LspPosition,
  LspRange,
  LspServerConfig,
} from "@shared/lsp";
import {
  fileUriToRelPath,
  getLspClient,
  relPathToFileUri,
  type LspClient,
  type LspTextChange,
} from "../../lsp/client";
import { RemoteSyncAnnotation } from "./extensions";

export interface LspExtensionOptions {
  rootPath: string;
  relPath: string;
  server: LspServerConfig;
  client?: LspClient;
  onOpenLocation?: (relPath: string, line: number, character: number) => void;
}

const IS_MAC =
  typeof navigator !== "undefined" &&
  /Mac|iPod|iPhone|iPad/i.test(navigator.platform || navigator.userAgent);

function offsetToLspPosition(doc: Text, offset: number): LspPosition {
  const clamped = Math.max(0, Math.min(offset, doc.length));
  const line = doc.lineAt(clamped);
  return {
    line: line.number - 1,
    character: clamped - line.from,
  };
}

function lspPositionToOffset(doc: Text, pos: LspPosition): number {
  const lineNum = Math.max(1, Math.min(pos.line + 1, doc.lines));
  const line = doc.line(lineNum);
  return Math.min(line.to, line.from + Math.max(0, pos.character));
}

function lspRangeToOffsets(
  doc: Text,
  range: LspRange,
): { from: number; to: number } {
  const from = lspPositionToOffset(doc, range.start);
  const to = Math.max(from, lspPositionToOffset(doc, range.end));
  return { from, to };
}

/**
 * Converts a CM6 ChangeSet into LSP incremental `contentChanges`.
 * Emitting disjoint edits in reverse document order guarantees each range
 * remains valid against `startDoc` as the server applies edits sequentially.
 */
function changeSetToIncrementalLsp(
  startDoc: Text,
  changes: ChangeSet,
): LspTextChange[] {
  const raw: LspTextChange[] = [];
  changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
    raw.push({
      range: {
        start: offsetToLspPosition(startDoc, fromA),
        end: offsetToLspPosition(startDoc, toA),
      },
      text: inserted.toString(),
    });
  });
  raw.reverse();
  return raw;
}

function mapDiagnosticSeverity(
  sev?: number,
): "error" | "warning" | "info" | "hint" {
  switch (sev) {
    case 1:
      return "error";
    case 2:
      return "warning";
    case 3:
      return "info";
    case 4:
      return "hint";
    default:
      return "error";
  }
}

function toCmDiagnostics(
  doc: Text,
  lspDiagnostics: readonly LspDiagnostic[],
): CmDiagnostic[] {
  const result: CmDiagnostic[] = [];
  for (const diag of lspDiagnostics) {
    const { from, to } = lspRangeToOffsets(doc, diag.range);
    const safeTo = to > from ? to : Math.min(doc.length, from + 1);
    result.push({
      from,
      to: safeTo,
      severity: mapDiagnosticSeverity(diag.severity),
      source: diag.source,
      message: diag.message,
    });
  }
  return result;
}

const COMPLETION_KIND_MAP: Record<number, string> = {
  1: "text",
  2: "method",
  3: "function",
  4: "function",
  5: "property",
  6: "variable",
  7: "class",
  8: "interface",
  9: "namespace",
  10: "property",
  11: "constant",
  12: "constant",
  13: "enum",
  14: "keyword",
  15: "text",
  16: "constant",
  17: "text",
  18: "text",
  19: "text",
  20: "enum",
  21: "constant",
  22: "class",
  23: "type",
  24: "keyword",
  25: "type",
};

function stripSnippetSyntax(text: string): string {
  return text
    .replace(/\$\{\d+:([^}]*)\}/g, "$1")
    .replace(/\$\{\d+\}/g, "")
    .replace(/\$\d+/g, "");
}

function extractDocText(doc?: string | { value: string }): string | undefined {
  if (!doc) return undefined;
  if (typeof doc === "string") return doc;
  return typeof doc.value === "string" ? doc.value : undefined;
}

function toCmCompletion(item: LspCompletionItem): Completion {
  const infoText = extractDocText(item.documentation);
  const comp: Completion = {
    label: item.label,
    type: item.kind ? COMPLETION_KIND_MAP[item.kind] : undefined,
    detail: item.detail,
    info: infoText
      ? () => {
          const el = document.createElement("div");
          el.className = "cm-lsp-info";
          renderSafeMarkdown(el, infoText);
          return el;
        }
      : undefined,
  };

  if (item.textEdit) {
    const edit = item.textEdit;
    const targetRange = "range" in edit ? edit.range : edit.replace;
    const rawNewText = edit.newText;
    const newText =
      item.insertTextFormat === 2 ? stripSnippetSyntax(rawNewText) : rawNewText;

    comp.apply = (view, _completion, from, to) => {
      const editRange = lspRangeToOffsets(view.state.doc, targetRange);
      const applyFrom = Math.min(from, editRange.from);
      const applyTo = Math.max(to, editRange.to);
      view.dispatch({
        changes: { from: applyFrom, to: applyTo, insert: newText },
        selection: { anchor: applyFrom + newText.length },
      });
    };
  } else if (item.insertText) {
    const text =
      item.insertTextFormat === 2
        ? stripSnippetSyntax(item.insertText)
        : item.insertText;
    comp.apply = text;
  }

  return comp;
}

function extractHoverText(hover: LspHover): string {
  const contents = hover.contents;
  if (typeof contents === "string") return contents;
  if (Array.isArray(contents)) {
    return contents
      .map((part) =>
        typeof part === "string"
          ? part
          : `\`\`\`${part.language}\n${part.value}\n\`\`\``,
      )
      .filter(Boolean)
      .join("\n\n");
  }
  if ("kind" in contents && typeof contents.value === "string") {
    return contents.value;
  }
  if ("language" in contents && typeof contents.value === "string") {
    return `\`\`\`${contents.language}\n${contents.value}\n\`\`\``;
  }
  return "";
}

/**
 * Lightweight, XSS-safe DOM renderer for LSP hover / documentation markdown.
 * Handles fenced code blocks, inline code, bold text, and line breaks cleanly.
 */
function renderSafeMarkdown(container: HTMLElement, text: string): void {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    // Fenced code block
    if (line.trimStart().startsWith("```")) {
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !lines[i].trimStart().startsWith("```")) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1; // skip closing fence
      const pre = document.createElement("pre");
      pre.className = "cm-lsp-code";
      const code = document.createElement("code");
      code.textContent = codeLines.join("\n");
      pre.appendChild(code);
      container.appendChild(pre);
      continue;
    }

    // Blank line
    if (!line.trim()) {
      i += 1;
      continue;
    }

    // Paragraph block
    const paraLines: string[] = [];
    while (
      i < lines.length &&
      lines[i].trim() !== "" &&
      !lines[i].trimStart().startsWith("```")
    ) {
      paraLines.push(lines[i]);
      i += 1;
    }
    const p = document.createElement("p");
    p.className = "cm-lsp-para";
    appendInlineRuns(p, paraLines.join("\n"));
    container.appendChild(p);
  }
}

function appendInlineRuns(parent: HTMLElement, text: string): void {
  const tokenRe = /(`[^`]+`|\*\*[^*]+\*\*|\n)/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = tokenRe.exec(text)) !== null) {
    if (match.index > lastIndex) {
      parent.appendChild(
        document.createTextNode(text.slice(lastIndex, match.index)),
      );
    }
    const token = match[0];
    if (token === "\n") {
      parent.appendChild(document.createElement("br"));
    } else if (token.startsWith("`") && token.endsWith("`")) {
      const code = document.createElement("code");
      code.className = "cm-lsp-inline-code";
      code.textContent = token.slice(1, -1);
      parent.appendChild(code);
    } else if (token.startsWith("**") && token.endsWith("**")) {
      const strong = document.createElement("strong");
      strong.textContent = token.slice(2, -2);
      parent.appendChild(strong);
    }
    lastIndex = match.index + token.length;
  }
  if (lastIndex < text.length) {
    parent.appendChild(document.createTextNode(text.slice(lastIndex)));
  }
}

function pickFirstDefinition(
  result: LspDefinitionResult,
): { uri: string; range: LspRange } | null {
  if (!result) return null;
  if (!Array.isArray(result)) {
    const loc = result as LspLocation;
    return loc.uri && loc.range ? { uri: loc.uri, range: loc.range } : null;
  }
  if (result.length === 0) return null;
  const first = result[0] as LspLocation | LspLocationLink;
  if ("targetUri" in first) {
    return {
      uri: first.targetUri,
      range: first.targetSelectionRange ?? first.targetRange,
    };
  }
  if ("uri" in first && first.range) {
    return { uri: first.uri, range: first.range };
  }
  return null;
}

const lspTheme = EditorView.theme({
  ".cm-lintRange-error": {
    backgroundImage: "none",
    textDecoration: "underline wavy var(--git-conflict)",
    textUnderlineOffset: "2px",
  },
  ".cm-lintRange-warning": {
    backgroundImage: "none",
    textDecoration: "underline wavy var(--git-modified)",
    textUnderlineOffset: "2px",
  },
  ".cm-lintRange-info": {
    backgroundImage: "none",
    textDecoration: "underline dotted var(--text-muted)",
    textUnderlineOffset: "2px",
  },
  ".cm-lintRange-hint": {
    backgroundImage: "none",
    textDecoration: "underline dotted var(--border-strong)",
    textUnderlineOffset: "2px",
  },
  ".cm-tooltip-lint": {
    padding: "4px 0",
    maxWidth: "460px",
    fontFamily: "var(--font-ui)",
    fontSize: "12px",
  },
  ".cm-diagnostic": {
    padding: "4px 10px",
    borderLeftWidth: "2px",
    lineHeight: "1.45",
  },
  ".cm-diagnostic-error": {
    borderLeftColor: "var(--git-conflict)",
  },
  ".cm-diagnostic-warning": {
    borderLeftColor: "var(--git-modified)",
  },
  ".cm-diagnostic-info, .cm-diagnostic-hint": {
    borderLeftColor: "var(--text-muted)",
  },
  ".cm-diagnosticSource": {
    color: "var(--text-muted)",
    fontSize: "11px",
    marginLeft: "6px",
  },
  ".cm-lsp-hover": {
    padding: "8px 10px",
    maxWidth: "520px",
    maxHeight: "320px",
    overflowY: "auto",
    fontFamily: "var(--font-ui)",
    fontSize: "12px",
    lineHeight: "1.5",
    color: "var(--text-primary)",
  },
  ".cm-lsp-info": {
    fontFamily: "var(--font-ui)",
    fontSize: "12px",
    lineHeight: "1.45",
    maxWidth: "360px",
    color: "var(--text-secondary)",
  },
  ".cm-lsp-para": {
    margin: "0 0 6px",
  },
  ".cm-lsp-para:last-child": {
    marginBottom: "0",
  },
  ".cm-lsp-code": {
    margin: "0 0 6px",
    padding: "6px 8px",
    borderRadius: "4px",
    backgroundColor: "var(--bg-chrome)",
    border: "1px solid var(--border-subtle)",
    fontFamily: "var(--font-mono)",
    fontSize: "11.5px",
    lineHeight: "1.45",
    overflowX: "auto",
    whiteSpace: "pre",
  },
  ".cm-lsp-code:last-child": {
    marginBottom: "0",
  },
  ".cm-lsp-inline-code": {
    fontFamily: "var(--font-mono)",
    fontSize: "0.92em",
    padding: "0 4px",
    borderRadius: "3px",
    backgroundColor: "var(--bg-hover)",
  },
  ".cm-tooltip-autocomplete": {
    padding: "3px",
    fontFamily: "var(--font-ui)",
    fontSize: "12px",
  },
  ".cm-tooltip-autocomplete > ul": {
    fontFamily: "var(--font-mono)",
    fontSize: "12px",
    maxHeight: "240px",
  },
  ".cm-tooltip-autocomplete > ul > li": {
    padding: "3px 8px",
    borderRadius: "4px",
  },
  ".cm-tooltip-autocomplete > ul > li[aria-selected]": {
    backgroundColor: "var(--bg-selected)",
    color: "var(--text-primary)",
  },
  ".cm-completionDetail": {
    color: "var(--text-muted)",
    marginLeft: "10px",
    fontStyle: "normal",
    fontSize: "11px",
  },
  "&.cm-lsp-mod-down .cm-content": {
    cursor: "pointer",
  },
});

export function createLspExtension(options: LspExtensionOptions): Extension {
  const client = options.client ?? getLspClient();
  const uri = relPathToFileUri(options.rootPath, options.relPath);
  const serverId = options.server.id;

  let pendingFullTimer: number | null = null;
  let inflightChange: Promise<void> = Promise.resolve();
  let flushPendingFull: (() => Promise<void>) | null = null;

  const syncPlugin = ViewPlugin.fromClass(
    class {
      private destroyed = false;
      private unsubDiag: (() => void) | null = null;
      private pendingDiags: LspDiagnostic[] | null = null;
      private diagFlushScheduled = false;

      constructor(private readonly view: EditorView) {
        const sendFullChange = () => {
          if (this.destroyed) return Promise.resolve();
          const p = client.changeDocument(serverId, uri, [
            { text: this.view.state.doc.toString() },
          ]);
          inflightChange = p;
          return p;
        };

        flushPendingFull = async () => {
          if (pendingFullTimer !== null) {
            window.clearTimeout(pendingFullTimer);
            pendingFullTimer = null;
            await sendFullChange();
          } else {
            await inflightChange;
          }
        };

        const scheduleDiagnostics = (diags: LspDiagnostic[]) => {
          this.pendingDiags = diags;
          if (this.diagFlushScheduled) return;
          this.diagFlushScheduled = true;
          queueMicrotask(() => {
            this.diagFlushScheduled = false;
            if (this.destroyed || this.pendingDiags === null) return;
            const latest = this.pendingDiags;
            this.pendingDiags = null;
            const mapped = toCmDiagnostics(this.view.state.doc, latest);
            this.view.dispatch(setDiagnostics(this.view.state, mapped));
          });
        };

        void client.openDocument(
          options.server,
          options.rootPath,
          options.relPath,
          () => this.view.state.doc.toString(),
        );

        this.unsubDiag = client.subscribeDiagnostics(uri, scheduleDiagnostics);
      }

      update(update: ViewUpdate) {
        if (!update.docChanged) return;
        // Skip edits synced from a sibling split pane so LSP never receives duplicate didChange
        if (
          update.transactions.length > 0 &&
          update.transactions.every((tr) =>
            Boolean(tr.annotation(RemoteSyncAnnotation)),
          )
        ) {
          return;
        }
        const syncKind = client.getSyncKind(serverId);
        if (syncKind === 0) return;

        if (syncKind === 2) {
          // Incremental sync: flush immediately with reverse-ordered ChangeSet edits
          if (pendingFullTimer !== null) {
            window.clearTimeout(pendingFullTimer);
            pendingFullTimer = null;
          }
          const changes = changeSetToIncrementalLsp(
            update.startState.doc,
            update.changes,
          );
          if (changes.length > 0) {
            inflightChange = client.changeDocument(serverId, uri, changes);
          }
          return;
        }

        // Full sync: short debounce so fast typing stays smooth, flushed before any query
        if (pendingFullTimer !== null) {
          window.clearTimeout(pendingFullTimer);
        }
        pendingFullTimer = window.setTimeout(() => {
          pendingFullTimer = null;
          if (this.destroyed) return;
          inflightChange = client.changeDocument(serverId, uri, [
            { text: this.view.state.doc.toString() },
          ]);
        }, 65);
      }

      destroy() {
        this.destroyed = true;
        this.pendingDiags = null;
        if (pendingFullTimer !== null) {
          window.clearTimeout(pendingFullTimer);
          pendingFullTimer = null;
        }
        flushPendingFull = null;
        this.unsubDiag?.();
        this.unsubDiag = null;
        client.closeDocument(serverId, uri);
      }
    },
  );

  const hoverExt = hoverTooltip(
    async (view, pos): Promise<Tooltip | null> => {
      await flushPendingFull?.();
      const lspPos = offsetToLspPosition(view.state.doc, pos);
      const hover = await client.hover(serverId, uri, lspPos);
      if (!hover) return null;

      const text = extractHoverText(hover).trim();
      if (!text) return null;

      const range = hover.range
        ? lspRangeToOffsets(view.state.doc, hover.range)
        : { from: pos, to: pos };

      return {
        pos: range.from,
        end: range.to,
        above: true,
        create() {
          const dom = document.createElement("div");
          dom.className = "cm-lsp-hover";
          renderSafeMarkdown(dom, text);
          return { dom };
        },
      };
    },
    { hoverTime: 320 },
  );

  const completionSource = async (
    context: CompletionContext,
  ): Promise<CompletionResult | null> => {
    const status = client.getStatus(serverId);
    if (status?.state !== "ready" || !status.capabilities?.completionProvider) {
      return null;
    }

    const triggers =
      status.capabilities.completionProvider.triggerCharacters ?? [];
    const charBefore =
      context.pos > 0
        ? context.state.doc.sliceString(context.pos - 1, context.pos)
        : "";
    const matchedTrigger = triggers.includes(charBefore)
      ? charBefore
      : undefined;

    const word = context.matchBefore(/[\w$-]+/);
    if (
      !context.explicit &&
      !matchedTrigger &&
      (!word || word.from === word.to)
    ) {
      return null;
    }

    await flushPendingFull?.();
    const lspPos = offsetToLspPosition(context.state.doc, context.pos);
    const result = await client.completion(
      serverId,
      uri,
      lspPos,
      matchedTrigger,
    );
    if (!result) return null;

    const items = Array.isArray(result) ? result : result.items;
    if (!items || items.length === 0) return null;

    const from = word ? word.from : context.pos;
    return {
      from,
      options: items.map(toCmCompletion),
      validFor: /^[\w$-]*$/,
    };
  };

  const runGotoDefinition = async (
    view: EditorView,
    offset: number,
  ): Promise<boolean> => {
    await flushPendingFull?.();
    const lspPos = offsetToLspPosition(view.state.doc, offset);
    const result = await client.definition(serverId, uri, lspPos);
    const target = pickFirstDefinition(result);
    if (!target) return false;

    const targetRelPath = fileUriToRelPath(options.rootPath, target.uri);
    if (targetRelPath === null) return false;

    if (targetRelPath === options.relPath) {
      const targetOffset = lspPositionToOffset(
        view.state.doc,
        target.range.start,
      );
      view.dispatch({
        selection: { anchor: targetOffset },
        effects: EditorView.scrollIntoView(targetOffset, { y: "center" }),
      });
      view.focus();
      return true;
    }

    options.onOpenLocation?.(
      targetRelPath,
      target.range.start.line,
      target.range.start.character,
    );
    return true;
  };

  const definitionHandlers = EditorView.domEventHandlers({
    mousedown(event, view) {
      const modPressed = IS_MAC ? event.metaKey : event.ctrlKey;
      if (!modPressed || event.button !== 0 || event.altKey || event.shiftKey) {
        return false;
      }
      const pos = view.posAtCoords({ x: event.clientX, y: event.clientY });
      if (pos === null) return false;
      const status = client.getStatus(serverId);
      if (
        status?.state !== "ready" ||
        !status.capabilities?.definitionProvider
      ) {
        return false;
      }
      event.preventDefault();
      void runGotoDefinition(view, pos);
      return true;
    },
    keydown(event, view) {
      if (
        (IS_MAC && event.key === "Meta") ||
        (!IS_MAC && event.key === "Control")
      ) {
        view.dom.classList.add("cm-lsp-mod-down");
      }
      return false;
    },
    keyup(event, view) {
      if (
        (IS_MAC && event.key === "Meta") ||
        (!IS_MAC && event.key === "Control")
      ) {
        view.dom.classList.remove("cm-lsp-mod-down");
      }
      return false;
    },
    blur(_event, view) {
      view.dom.classList.remove("cm-lsp-mod-down");
      return false;
    },
  });

  const definitionKeymap = keymap.of([
    ...lintKeymap,
    {
      key: "F12",
      run(view) {
        const status = client.getStatus(serverId);
        if (
          status?.state !== "ready" ||
          !status.capabilities?.definitionProvider
        ) {
          return false;
        }
        void runGotoDefinition(view, view.state.selection.main.head);
        return true;
      },
    },
  ]);

  return [
    linter(null),
    syncPlugin,
    hoverExt,
    EditorState.languageData.of(() => [{ autocomplete: completionSource }]),
    definitionHandlers,
    definitionKeymap,
    lspTheme,
  ];
}
