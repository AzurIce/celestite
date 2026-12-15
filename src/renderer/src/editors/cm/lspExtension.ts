import {
  pickedCompletion,
  type Completion,
  type CompletionContext,
  type CompletionResult,
} from "@codemirror/autocomplete";
import {
  linter,
  lintKeymap,
  setDiagnostics,
  type Diagnostic as CmDiagnostic,
} from "@codemirror/lint";
import {
  EditorState,
  RangeSetBuilder,
  StateEffect,
  StateField,
  type ChangeSet,
  type Extension,
  type Text,
} from "@codemirror/state";
import {
  Decoration,
  type DecorationSet,
  EditorView,
  hoverTooltip,
  keymap,
  showTooltip,
  ViewPlugin,
  type Tooltip,
  type ViewUpdate,
} from "@codemirror/view";
import type {
  LspCodeAction,
  LspCodeActionOrCommand,
  LspCompletionItem,
  LspDefinitionResult,
  LspDiagnostic,
  LspHover,
  LspLocation,
  LspLocationLink,
  LspPosition,
  LspPrepareRenameResult,
  LspRange,
  LspServerConfig,
  LspSignatureHelp,
  LspWorkspaceEdit,
} from "@shared/lsp";
import {
  fileUriToRelPath,
  getLspClient,
  relPathToFileUri,
  type LspClient,
  type LspTextChange,
} from "../../lsp/client";
import {
  decodeSemanticTokens,
  semanticTokenToClassName,
} from "../../lsp/semanticTokens";
import {
  isNotistVirtualUri,
  parseNotistVirtualUri,
} from "../../lsp/virtualUri";
import { isProgrammaticDocSync } from "./extensions";

export interface LspExtensionOptions {
  rootPath: string;
  relPath: string;
  /** Optional explicit LSP URI (e.g. `notist-builtin:///...` or `notist-git:///...`) */
  uriOverride?: string;
  /** True for read-only virtual documents (disables didOpen/didChange/rename/codeAction writes) */
  readOnly?: boolean;
  server: LspServerConfig;
  client?: LspClient;
  onOpenLocation?: (relPath: string, line: number, character: number) => void;
  onOpenVirtualLocation?: (
    uri: string,
    line: number,
    character: number,
  ) => void;
  onApplyWorkspaceEdit?: (
    edit: LspWorkspaceEdit,
    label?: string,
  ) => Promise<void> | void;
  onShowReferences?: () => void;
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
  onQuickFix?: (view: EditorView, from: number, to: number) => void,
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
      ...(onQuickFix
        ? {
            actions: [
              {
                name: "Quick Fix…",
                apply(view, f, t) {
                  onQuickFix(view, f, t);
                },
              },
            ],
          }
        : {}),
    });
  }
  return result;
}

function isExecutableCodeAction(
  item: LspCodeActionOrCommand,
): item is LspCodeAction {
  if (!item || typeof item !== "object") return false;
  const act = item as LspCodeAction;
  return Boolean(act.edit && !act.disabled);
}

function openQuickFixMenu(
  view: EditorView,
  anchorPos: number,
  actions: readonly LspCodeAction[],
  onSelect: (action: LspCodeAction) => void,
): () => void {
  const coords =
    view.coordsAtPos(anchorPos) ?? view.dom.getBoundingClientRect();
  const menu = document.createElement("div");
  menu.className = "cm-lsp-action-menu";
  menu.setAttribute("role", "menu");
  menu.tabIndex = -1;

  let activeIdx = 0;
  const buttons: HTMLButtonElement[] = [];

  const updateActive = () => {
    buttons.forEach((btn, i) => {
      btn.classList.toggle("is-active", i === activeIdx);
    });
  };

  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    menu.remove();
    window.removeEventListener("mousedown", onOutsideDown, true);
    window.removeEventListener("keydown", onKeyDown, true);
    window.removeEventListener("blur", close);
    view.focus();
  };

  const pick = (idx: number) => {
    const action = actions[idx];
    close();
    if (action) onSelect(action);
  };

  actions.forEach((action, idx) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "cm-lsp-action-item";
    btn.setAttribute("role", "menuitem");

    const titleSpan = document.createElement("span");
    titleSpan.className = "cm-lsp-action-title";
    titleSpan.textContent = action.title;
    btn.appendChild(titleSpan);

    if (action.isPreferred) {
      const badge = document.createElement("span");
      badge.className = "cm-lsp-action-badge";
      badge.textContent = "Preferred";
      btn.appendChild(badge);
    }

    btn.addEventListener("mouseenter", () => {
      activeIdx = idx;
      updateActive();
    });
    btn.addEventListener("mousedown", (e) => {
      e.preventDefault();
      pick(idx);
    });

    buttons.push(btn);
    menu.appendChild(btn);
  });

  updateActive();
  document.body.appendChild(menu);

  // Position cleanly within viewport bounds
  const rect = menu.getBoundingClientRect();
  const left = Math.max(
    8,
    Math.min(coords.left, window.innerWidth - rect.width - 8),
  );
  const belowTop = coords.bottom + 4;
  const top =
    belowTop + rect.height <= window.innerHeight - 8
      ? belowTop
      : Math.max(8, coords.top - rect.height - 4);
  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;

  const onOutsideDown = (e: MouseEvent) => {
    if (!menu.contains(e.target as Node | null)) {
      close();
    }
  };
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      close();
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      e.stopPropagation();
      activeIdx = (activeIdx + 1) % actions.length;
      updateActive();
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      e.stopPropagation();
      activeIdx = (activeIdx - 1 + actions.length) % actions.length;
      updateActive();
    } else if (e.key === "Enter") {
      e.preventDefault();
      e.stopPropagation();
      pick(activeIdx);
    }
  };

  window.addEventListener("mousedown", onOutsideDown, true);
  window.addEventListener("keydown", onKeyDown, true);
  window.addEventListener("blur", close);

  return close;
}

function extractWordAtOffset(
  doc: Text,
  offset: number,
): {
  from: number;
  to: number;
  text: string;
} {
  const line = doc.lineAt(Math.max(0, Math.min(offset, doc.length)));
  const rel = offset - line.from;
  const text = line.text;
  let start = rel;
  let end = rel;
  const isIdent = (ch: string) => /[\w$-]/.test(ch);
  while (start > 0 && isIdent(text[start - 1])) start -= 1;
  while (end < text.length && isIdent(text[end])) end += 1;
  return {
    from: line.from + start,
    to: line.from + end,
    text: text.slice(start, end),
  };
}

function resolvePrepareRename(
  doc: Text,
  offset: number,
  prepared: LspPrepareRenameResult,
): { anchorPos: number; placeholder: string } | null {
  if (!prepared) return null;
  if ("placeholder" in prepared && typeof prepared.placeholder === "string") {
    const r = lspRangeToOffsets(doc, prepared.range);
    return { anchorPos: r.from, placeholder: prepared.placeholder };
  }
  if ("start" in prepared && "end" in prepared) {
    const r = lspRangeToOffsets(doc, prepared);
    return { anchorPos: r.from, placeholder: doc.sliceString(r.from, r.to) };
  }
  if ("defaultBehavior" in prepared && prepared.defaultBehavior) {
    const w = extractWordAtOffset(doc, offset);
    return w.text ? { anchorPos: w.from, placeholder: w.text } : null;
  }
  return null;
}

function openRenamePopover(
  view: EditorView,
  anchorPos: number,
  initialValue: string,
  onSubmit: (newName: string) => Promise<string | null>,
): () => void {
  const coords =
    view.coordsAtPos(anchorPos) ?? view.dom.getBoundingClientRect();
  const box = document.createElement("div");
  box.className = "cm-lsp-rename-popover";

  const row = document.createElement("div");
  row.className = "cm-lsp-rename-row";

  const input = document.createElement("input");
  input.type = "text";
  input.className = "cm-lsp-rename-input";
  input.value = initialValue;
  input.setAttribute("aria-label", "Rename symbol");

  const hint = document.createElement("span");
  hint.className = "cm-lsp-rename-hint";
  hint.textContent = "Enter";

  row.appendChild(input);
  row.appendChild(hint);
  box.appendChild(row);

  const errorEl = document.createElement("div");
  errorEl.className = "cm-lsp-rename-error";
  errorEl.hidden = true;
  box.appendChild(errorEl);

  let closed = false;
  let submitting = false;

  const close = () => {
    if (closed) return;
    closed = true;
    box.remove();
    window.removeEventListener("mousedown", onOutsideDown, true);
    window.removeEventListener("blur", close);
    view.focus();
  };

  const commit = async () => {
    if (submitting || closed) return;
    const next = input.value.trim();
    if (!next || next === initialValue) {
      close();
      return;
    }
    submitting = true;
    input.disabled = true;
    errorEl.hidden = true;
    const errMsg = await onSubmit(next);
    if (closed) return;
    submitting = false;
    input.disabled = false;
    if (errMsg) {
      errorEl.textContent = errMsg;
      errorEl.hidden = false;
      input.focus();
      input.select();
    } else {
      close();
    }
  };

  input.addEventListener("keydown", (e) => {
    e.stopPropagation();
    if (e.key === "Escape") {
      e.preventDefault();
      close();
    } else if (e.key === "Enter") {
      e.preventDefault();
      void commit();
    }
  });
  input.addEventListener("input", () => {
    if (!errorEl.hidden) errorEl.hidden = true;
  });

  const onOutsideDown = (e: MouseEvent) => {
    if (!box.contains(e.target as Node | null)) {
      close();
    }
  };

  document.body.appendChild(box);
  const rect = box.getBoundingClientRect();
  const left = Math.max(
    8,
    Math.min(coords.left, window.innerWidth - rect.width - 8),
  );
  const belowTop = coords.bottom + 4;
  const top =
    belowTop + rect.height <= window.innerHeight - 8
      ? belowTop
      : Math.max(8, coords.top - rect.height - 4);
  box.style.left = `${left}px`;
  box.style.top = `${top}px`;

  window.addEventListener("mousedown", onOutsideDown, true);
  window.addEventListener("blur", close);

  queueMicrotask(() => {
    if (!closed) {
      input.focus();
      input.select();
    }
  });

  return close;
}

function renderSignatureHelpDom(help: LspSignatureHelp): HTMLElement {
  const dom = document.createElement("div");
  dom.className = "cm-lsp-signature";

  const sigIdx = Math.max(
    0,
    Math.min(help.activeSignature ?? 0, help.signatures.length - 1),
  );
  const sig = help.signatures[sigIdx];
  if (!sig) return dom;

  const header = document.createElement("div");
  header.className = "cm-lsp-signature-label";

  const activeParamIdx = sig.activeParameter ?? help.activeParameter ?? 0;
  const activeParam = sig.parameters?.[activeParamIdx];

  let hiStart = -1;
  let hiEnd = -1;
  if (activeParam) {
    if (Array.isArray(activeParam.label)) {
      [hiStart, hiEnd] = activeParam.label;
    } else if (typeof activeParam.label === "string" && activeParam.label) {
      const idx = sig.label.indexOf(activeParam.label);
      if (idx !== -1) {
        hiStart = idx;
        hiEnd = idx + activeParam.label.length;
      }
    }
  }

  if (hiStart >= 0 && hiEnd > hiStart && hiEnd <= sig.label.length) {
    header.appendChild(document.createTextNode(sig.label.slice(0, hiStart)));
    const activeEl = document.createElement("strong");
    activeEl.className = "cm-lsp-signature-active";
    activeEl.textContent = sig.label.slice(hiStart, hiEnd);
    header.appendChild(activeEl);
    header.appendChild(document.createTextNode(sig.label.slice(hiEnd)));
  } else {
    header.textContent = sig.label;
  }

  dom.appendChild(header);

  const paramDoc = extractDocText(activeParam?.documentation);
  const sigDoc = extractDocText(sig.documentation);
  const docText = paramDoc || sigDoc;
  if (docText) {
    const docEl = document.createElement("div");
    docEl.className = "cm-lsp-signature-doc";
    renderSafeMarkdown(docEl, docText);
    dom.appendChild(docEl);
  }

  return dom;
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

export type CompletionLinkContextKind =
  | "wikilink-target"
  | "wikilink-anchor"
  | "md-link-target"
  | "md-link-anchor"
  | "path-literal"
  | "import-string";

export interface CompletionLinkContext {
  kind: CompletionLinkContextKind;
  /** Offset from the start of the current line where the completable token begins. */
  tokenStartInLine: number;
  /** Text typed so far after the opening delimiter (`[[`, `#`, `](`, `"`). */
  query: string;
  /** Regex passed to CM6 `CompletionResult.validFor` so Unicode/spaces keep filtering. */
  validFor: RegExp;
}

export interface CompletionRequestContext {
  shouldTrigger: boolean;
  triggerCharacter?: string;
  linkContext: CompletionLinkContext | null;
  /** Default replacement start offset when LSP items omit `textEdit`. */
  fallbackFrom: number;
  /** Explicit `validFor` regex when inside a link/path/import context. */
  validFor?: RegExp;
}

export interface CompletionTextEditContext {
  doc: Text;
  pos: number;
  from: number;
}

export interface GotoLspDefinitionOptions {
  client: LspClient;
  serverId: string;
  rootPath: string;
  relPath: string;
  uriOverride?: string;
  doc: Text;
  offset: number;
  view?: EditorView;
  flushPending?: (() => Promise<void>) | null;
  onOpenLocation?: (relPath: string, line: number, character: number) => void;
  onOpenVirtualLocation?: (
    uri: string,
    line: number,
    character: number,
  ) => void;
}

const WIKILINK_TARGET_VALID_FOR = /^[^\n\]|#]*$/;
const WIKILINK_ANCHOR_VALID_FOR = /^[^\n\]|]*$/;
const MD_LINK_TARGET_VALID_FOR = /^[^\n)#]*$/;
const MD_LINK_ANCHOR_VALID_FOR = /^[^\n)]*$/;
const QUOTED_PATH_VALID_FOR = /^[^\n"]*$/;

function findUnclosedDoubleQuoteStart(lineBeforeCursor: string): number {
  let openQuote = -1;
  for (let i = 0; i < lineBeforeCursor.length; i += 1) {
    const ch = lineBeforeCursor[i];
    if (openQuote !== -1) {
      if (ch === "\\") {
        i += 1;
      } else if (ch === '"') {
        openQuote = -1;
      }
    } else if (ch === '"') {
      openQuote = i;
    }
  }
  return openQuote;
}

/**
 * Detects whether the cursor (given the text on the current line before it)
 * is inside a WikiLink (`[[...` / `[[target#...`), Markdown link destination
 * (`](...` / `](target#...`), Notist path literal (`p"...`), or import string
 * (`#import "...` / `import "...`).
 */
export function detectCompletionLinkContext(
  lineBeforeCursor: string,
): CompletionLinkContext | null {
  const openQuote = findUnclosedDoubleQuoteStart(lineBeforeCursor);
  if (openQuote !== -1) {
    const beforeQuote = lineBeforeCursor.slice(0, openQuote);
    const query = lineBeforeCursor.slice(openQuote + 1);
    if (/(?:^|[^\w$])p$/.test(beforeQuote)) {
      return {
        kind: "path-literal",
        tokenStartInLine: openQuote + 1,
        query,
        validFor: QUOTED_PATH_VALID_FOR,
      };
    }
    if (/(?:^|[^\w$])#?import\s+$/.test(beforeQuote)) {
      return {
        kind: "import-string",
        tokenStartInLine: openQuote + 1,
        query,
        validFor: QUOTED_PATH_VALID_FOR,
      };
    }
  }

  let wikiCtx: { start: number; ctx: CompletionLinkContext } | null = null;
  const wikiIdx = lineBeforeCursor.lastIndexOf("[[");
  if (wikiIdx !== -1) {
    const after = lineBeforeCursor.slice(wikiIdx + 2);
    if (!after.includes("]") && !after.includes("|")) {
      const hashIdx = after.indexOf("#");
      if (hashIdx !== -1) {
        wikiCtx = {
          start: wikiIdx,
          ctx: {
            kind: "wikilink-anchor",
            tokenStartInLine: wikiIdx + 2 + hashIdx + 1,
            query: after.slice(hashIdx + 1),
            validFor: WIKILINK_ANCHOR_VALID_FOR,
          },
        };
      } else {
        wikiCtx = {
          start: wikiIdx,
          ctx: {
            kind: "wikilink-target",
            tokenStartInLine: wikiIdx + 2,
            query: after,
            validFor: WIKILINK_TARGET_VALID_FOR,
          },
        };
      }
    }
  }

  let mdCtx: { start: number; ctx: CompletionLinkContext } | null = null;
  const mdIdx = lineBeforeCursor.lastIndexOf("](");
  if (mdIdx !== -1) {
    const after = lineBeforeCursor.slice(mdIdx + 2);
    if (!after.includes(")")) {
      const hashIdx = after.indexOf("#");
      if (hashIdx !== -1) {
        mdCtx = {
          start: mdIdx,
          ctx: {
            kind: "md-link-anchor",
            tokenStartInLine: mdIdx + 2 + hashIdx + 1,
            query: after.slice(hashIdx + 1),
            validFor: MD_LINK_ANCHOR_VALID_FOR,
          },
        };
      } else {
        mdCtx = {
          start: mdIdx,
          ctx: {
            kind: "md-link-target",
            tokenStartInLine: mdIdx + 2,
            query: after,
            validFor: MD_LINK_TARGET_VALID_FOR,
          },
        };
      }
    }
  }

  if (wikiCtx && mdCtx) {
    return wikiCtx.start > mdCtx.start ? wikiCtx.ctx : mdCtx.ctx;
  }
  return wikiCtx?.ctx ?? mdCtx?.ctx ?? null;
}

/**
 * Resolves whether an LSP completion request should be issued at `pos`,
 * including Unicode/space-friendly link/path/import triggering and suppression
 * of spurious single `[` or plain `(` prose triggers.
 */
export function resolveCompletionRequestContext(
  doc: Text,
  pos: number,
  triggers: readonly string[],
  explicit: boolean,
  options?: { enableLinkContexts?: boolean },
): CompletionRequestContext {
  const clampedPos = Math.max(0, Math.min(pos, doc.length));
  const line = doc.lineAt(clampedPos);
  const lineBeforeCursor = line.text.slice(0, clampedPos - line.from);
  const charBefore = lineBeforeCursor.slice(-1);
  const enableLinkContexts = options?.enableLinkContexts ?? true;

  if (enableLinkContexts) {
    const linkContext = detectCompletionLinkContext(lineBeforeCursor);
    if (linkContext) {
      const matchedTrigger =
        charBefore && triggers.includes(charBefore) ? charBefore : undefined;
      const shouldTrigger =
        explicit || Boolean(matchedTrigger) || linkContext.query.length > 0;
      return {
        shouldTrigger,
        triggerCharacter: matchedTrigger,
        linkContext,
        fallbackFrom: line.from + linkContext.tokenStartInLine,
        validFor: linkContext.validFor,
      };
    }
  }

  const isSuppressedBracketTrigger =
    enableLinkContexts && (charBefore === "[" || charBefore === "(");
  const matchedTrigger =
    charBefore && !isSuppressedBracketTrigger && triggers.includes(charBefore)
      ? charBefore
      : undefined;

  const wordMatch = /[\w$-]+$/.exec(lineBeforeCursor);
  const wordLen = wordMatch ? wordMatch[0].length : 0;
  if (!explicit && !matchedTrigger && wordLen === 0) {
    return {
      shouldTrigger: false,
      linkContext: null,
      fallbackFrom: clampedPos,
    };
  }

  return {
    shouldTrigger: true,
    triggerCharacter: matchedTrigger,
    linkContext: null,
    fallbackFrom: clampedPos - wordLen,
  };
}

export function toCmCompletion(
  item: LspCompletionItem,
  context?: CompletionTextEditContext,
): Completion {
  const infoText = extractDocText(item.documentation);
  const comp: Completion = {
    label: item.label,
    type: item.kind ? COMPLETION_KIND_MAP[item.kind] : undefined,
    detail: item.detail,
    sortText: item.sortText,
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

    const singleLine = targetRange.start.line === targetRange.end.line;
    const fetchMetrics =
      context && singleLine
        ? (() => {
            const fetchRange = lspRangeToOffsets(context.doc, targetRange);
            return {
              startDelta: fetchRange.from - context.from,
              tailDelta: Math.max(0, fetchRange.to - context.pos),
            };
          })()
        : null;

    comp.apply = (view, completion, from, to) => {
      let applyFrom: number;
      let applyTo: number;
      if (fetchMetrics) {
        const line = view.state.doc.lineAt(to);
        applyFrom = Math.max(
          line.from,
          Math.min(to, from + fetchMetrics.startDelta),
        );
        applyTo = Math.min(
          line.to,
          Math.max(applyFrom, to + fetchMetrics.tailDelta),
        );
      } else {
        const editRange = lspRangeToOffsets(view.state.doc, targetRange);
        applyFrom = Math.min(from, editRange.from);
        applyTo = Math.max(to, editRange.to);
      }
      view.dispatch({
        changes: { from: applyFrom, to: applyTo, insert: newText },
        selection: { anchor: applyFrom + newText.length },
        annotations: pickedCompletion.of(completion),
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

export async function gotoLspDefinitionAtOffset(
  options: GotoLspDefinitionOptions,
): Promise<boolean> {
  const { client, serverId, rootPath, relPath, doc, offset, view } = options;
  const status = client.getStatus(serverId);
  if (status?.state !== "ready" || !status.capabilities?.definitionProvider) {
    return false;
  }

  const uri = options.uriOverride ?? relPathToFileUri(rootPath, relPath);
  const isVirtualDoc = Boolean(
    options.uriOverride && isNotistVirtualUri(options.uriOverride),
  );

  await options.flushPending?.();
  await client.awaitDocumentSynced(serverId, uri);

  const lspPos = offsetToLspPosition(doc, offset);
  const result = await client.definition(serverId, uri, lspPos);
  const target = pickFirstDefinition(result);
  if (!target) return false;

  if (isNotistVirtualUri(target.uri)) {
    if (target.uri === uri && view) {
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
    options.onOpenVirtualLocation?.(
      target.uri,
      target.range.start.line,
      target.range.start.character,
    );
    return true;
  }

  const targetRelPath = fileUriToRelPath(rootPath, target.uri);
  if (targetRelPath === null) return false;

  if (!isVirtualDoc && targetRelPath === relPath && view) {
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
  ".cm-diagnosticAction": {
    marginLeft: "8px",
    padding: "1px 6px",
    borderRadius: "4px",
    border: "1px solid var(--border)",
    backgroundColor: "var(--bg-chrome)",
    color: "var(--text-primary)",
    fontSize: "11px",
    fontFamily: "var(--font-ui)",
    cursor: "default",
  },
  ".cm-diagnosticAction:hover": {
    backgroundColor: "var(--bg-hover)",
    borderColor: "var(--border-strong)",
  },
  /* Quiet LSP Semantic Tokens */
  ".cm-sem-keyword, .cm-sem-modifier": {
    color: "var(--syn-keyword)",
    fontWeight: "500",
  },
  ".cm-sem-function, .cm-sem-method, .cm-sem-macro": {
    color: "var(--syn-function)",
  },
  ".cm-sem-function.cm-sem-mod-declaration, .cm-sem-method.cm-sem-mod-declaration":
    {
      fontWeight: "600",
    },
  ".cm-sem-type, .cm-sem-class, .cm-sem-struct, .cm-sem-interface, .cm-sem-enum, .cm-sem-typeParameter":
    {
      color: "var(--syn-type)",
    },
  ".cm-sem-type.cm-sem-mod-declaration, .cm-sem-struct.cm-sem-mod-declaration":
    {
      fontWeight: "600",
    },
  ".cm-sem-namespace": {
    color: "var(--syn-namespace)",
  },
  ".cm-sem-parameter": {
    color: "var(--syn-parameter)",
  },
  ".cm-sem-property, .cm-sem-enumMember": {
    color: "var(--text-primary)",
  },
  ".cm-sem-string, .cm-sem-regexp": {
    color: "var(--syn-string)",
  },
  ".cm-sem-path": {
    color: "var(--syn-path)",
    textDecoration: "underline",
    textDecorationStyle: "dotted",
    textDecorationColor: "var(--border-strong)",
    textUnderlineOffset: "2px",
  },
  ".cm-sem-number": {
    color: "var(--syn-number)",
  },
  ".cm-sem-comment": {
    color: "var(--syn-comment)",
    fontStyle: "italic",
  },
  ".cm-sem-operator": {
    color: "var(--syn-operator)",
  },
  ".cm-sem-mod-deprecated": {
    textDecoration: "line-through",
    opacity: "0.7",
  },
});

export function createLspExtension(options: LspExtensionOptions): Extension {
  const client = options.client ?? getLspClient();
  const uri =
    options.uriOverride ?? relPathToFileUri(options.rootPath, options.relPath);
  const isVirtualDoc = Boolean(
    options.uriOverride && isNotistVirtualUri(options.uriOverride),
  );
  const isReadOnlyDoc = Boolean(options.readOnly || isVirtualDoc);
  const serverId = options.server.id;

  let pendingFullTimer: number | null = null;
  let inflightChange: Promise<void> = Promise.resolve();
  let flushPendingFull: (() => Promise<void>) | null = null;
  let closeActiveOverlay: (() => void) | null = null;
  let triggerSemanticTokensRefresh: (() => void) | null = null;

  const setSemanticTokensEffect = StateEffect.define<DecorationSet>();
  const semanticTokensField = StateField.define<DecorationSet>({
    create: () => Decoration.none,
    update(prev, tr) {
      let next = tr.docChanged ? prev.map(tr.changes) : prev;
      for (const effect of tr.effects) {
        if (effect.is(setSemanticTokensEffect)) {
          next = effect.value;
        }
      }
      return next;
    },
    provide: (f) => EditorView.decorations.from(f),
  });

  const runCodeActionsAt = async (
    view: EditorView,
    fromOffset: number,
    toOffset: number,
  ): Promise<boolean> => {
    if (isReadOnlyDoc) {
      client.flashStatusNotice("Read-only document cannot be modified");
      return false;
    }
    const status = client.getStatus(serverId);
    if (status?.state !== "ready" || !status.capabilities?.codeActionProvider) {
      return false;
    }

    await flushPendingFull?.();
    await client.awaitDocumentSynced(serverId, uri);

    const doc = view.state.doc;
    const range: LspRange = {
      start: offsetToLspPosition(doc, fromOffset),
      end: offsetToLspPosition(doc, Math.max(fromOffset, toOffset)),
    };

    const overlapping = client.getDiagnostics(uri).filter((d) => {
      const r = lspRangeToOffsets(doc, d.range);
      return r.from <= toOffset && r.to >= fromOffset;
    });

    const rawActions = await client.codeActions(
      serverId,
      uri,
      range,
      overlapping,
    );
    const executable = rawActions
      .filter(isExecutableCodeAction)
      .sort(
        (a, b) =>
          Number(Boolean(b.isPreferred)) - Number(Boolean(a.isPreferred)),
      );

    if (executable.length === 0) {
      client.flashStatusNotice("No quick fixes available");
      return false;
    }

    closeActiveOverlay?.();
    closeActiveOverlay = openQuickFixMenu(
      view,
      fromOffset,
      executable,
      (action) => {
        closeActiveOverlay = null;
        if (action.edit) {
          void options.onApplyWorkspaceEdit?.(action.edit, action.title);
        }
      },
    );
    return true;
  };

  const syncPlugin = ViewPlugin.fromClass(
    class {
      private destroyed = false;
      private unsubDiag: (() => void) | null = null;
      private pendingDiags: LspDiagnostic[] | null = null;
      private diagFlushScheduled = false;
      private readonly onWindowBlur: () => void;
      private readonly onWindowKeyUp: (event: KeyboardEvent) => void;

      constructor(private readonly view: EditorView) {
        this.onWindowBlur = () => {
          this.view.dom.classList.remove("cm-lsp-mod-down");
        };
        this.onWindowKeyUp = (event: KeyboardEvent) => {
          if (
            (IS_MAC && event.key === "Meta") ||
            (!IS_MAC && event.key === "Control")
          ) {
            this.view.dom.classList.remove("cm-lsp-mod-down");
          }
        };
        window.addEventListener("blur", this.onWindowBlur);
        window.addEventListener("keyup", this.onWindowKeyUp);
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
            const hasQuickFix =
              Boolean(options.onApplyWorkspaceEdit) &&
              Boolean(
                client.getStatus(serverId)?.capabilities?.codeActionProvider,
              );
            const mapped = toCmDiagnostics(
              this.view.state.doc,
              latest,
              hasQuickFix
                ? (v, f, t) => {
                    void runCodeActionsAt(v, f, t);
                  }
                : undefined,
            );
            this.view.dispatch(setDiagnostics(this.view.state, mapped));
          });
        };

        if (isVirtualDoc) {
          void client.ensureStarted(serverId).then(() => {
            if (!this.destroyed) {
              triggerSemanticTokensRefresh?.();
            }
          });
        } else {
          void client
            .openDocument(
              options.server,
              options.rootPath,
              options.relPath,
              () => this.view.state.doc.toString(),
            )
            .then(() => {
              if (!this.destroyed) {
                triggerSemanticTokensRefresh?.();
              }
            });
        }

        this.unsubDiag = client.subscribeDiagnostics(uri, scheduleDiagnostics);
      }

      update(update: ViewUpdate) {
        if (isVirtualDoc || !update.docChanged) return;
        // Skip sibling-pane syncs and external disk reloads (workspace syncs LSP once directly)
        if (isProgrammaticDocSync(update.transactions)) {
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
        closeActiveOverlay?.();
        closeActiveOverlay = null;
        this.unsubDiag?.();
        this.unsubDiag = null;
        window.removeEventListener("blur", this.onWindowBlur);
        window.removeEventListener("keyup", this.onWindowKeyUp);
        this.view.dom.classList.remove("cm-lsp-mod-down");
        if (!isVirtualDoc) {
          client.closeDocument(serverId, uri);
        }
      }
    },
  );

  const semanticTokensPlugin = ViewPlugin.fromClass(
    class {
      private destroyed = false;
      private version = 0;
      private timer: number | null = null;

      constructor(private readonly view: EditorView) {
        triggerSemanticTokensRefresh = () => {
          if (!this.destroyed) {
            this.schedule(0);
          }
        };
        this.schedule(0);
      }

      update(update: ViewUpdate) {
        if (!update.docChanged) return;
        this.version += 1;
        this.schedule(120);
      }

      private schedule(delayMs: number) {
        if (this.timer !== null) {
          window.clearTimeout(this.timer);
        }
        const reqVersion = this.version;
        this.timer = window.setTimeout(() => {
          this.timer = null;
          void this.fetch(reqVersion);
        }, delayMs);
      }

      private async fetch(reqVersion: number) {
        if (this.destroyed) return;
        const status = client.getStatus(serverId);
        const legend = status?.capabilities?.semanticTokensProvider?.legend;
        if (
          status?.state !== "ready" ||
          !status.capabilities?.semanticTokensProvider?.full ||
          !legend
        ) {
          return;
        }

        await flushPendingFull?.();
        await client.awaitDocumentSynced(serverId, uri);
        if (this.destroyed || reqVersion !== this.version) return;

        const res = await client.semanticTokensFull(serverId, uri);
        if (this.destroyed || reqVersion !== this.version || !res) return;

        const decoded = decodeSemanticTokens(res.data, legend);
        const doc = this.view.state.doc;
        const ranges: { from: number; to: number; cls: string }[] = [];

        for (const tok of decoded) {
          const lineNum = tok.line + 1;
          if (lineNum < 1 || lineNum > doc.lines) continue;
          const line = doc.line(lineNum);
          const from = Math.min(line.to, line.from + tok.startChar);
          const to = Math.min(line.to, from + tok.length);
          if (to <= from) continue;
          const cls = semanticTokenToClassName(tok);
          if (!cls) continue;
          ranges.push({ from, to, cls });
        }

        ranges.sort((a, b) =>
          a.from !== b.from ? a.from - b.from : a.to - b.to,
        );
        const builder = new RangeSetBuilder<Decoration>();
        for (const item of ranges) {
          builder.add(item.from, item.to, Decoration.mark({ class: item.cls }));
        }

        this.view.dispatch({
          effects: setSemanticTokensEffect.of(builder.finish()),
        });
      }

      destroy() {
        this.destroyed = true;
        triggerSemanticTokensRefresh = null;
        if (this.timer !== null) {
          window.clearTimeout(this.timer);
          this.timer = null;
        }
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

  const enableLinkContexts =
    serverId === "notist" || /\.(?:md|markdown|not)$/i.test(options.relPath);

  const completionSource = async (
    context: CompletionContext,
  ): Promise<CompletionResult | null> => {
    const status = client.getStatus(serverId);
    if (status?.state !== "ready" || !status.capabilities?.completionProvider) {
      return null;
    }

    const triggers =
      status.capabilities.completionProvider.triggerCharacters ?? [];
    const reqCtx = resolveCompletionRequestContext(
      context.state.doc,
      context.pos,
      triggers,
      context.explicit,
      { enableLinkContexts },
    );
    if (!reqCtx.shouldTrigger) {
      return null;
    }

    await flushPendingFull?.();
    if (context.aborted) return null;
    const lspPos = offsetToLspPosition(context.state.doc, context.pos);
    const result = await client.completion(
      serverId,
      uri,
      lspPos,
      reqCtx.triggerCharacter,
    );
    if (context.aborted || !result) return null;

    const items = Array.isArray(result) ? result : result.items;
    if (!items || items.length === 0) return null;

    // Honor server-provided `textEdit.range.start` (e.g. `[[target`, `#import "../mod`, or `#anchor`)
    // so link, path, and anchor completions filter smoothly across Unicode, spaces, `/`, and `.`.
    let editFrom: number | null = null;
    const firstEdit = items[0]?.textEdit;
    if (firstEdit) {
      const targetRange =
        "range" in firstEdit ? firstEdit.range : firstEdit.replace;
      const startOffset = lspPositionToOffset(
        context.state.doc,
        targetRange.start,
      );
      if (startOffset <= context.pos) {
        editFrom = startOffset;
      }
    }

    const from = editFrom ?? reqCtx.fallbackFrom;
    const isPathOrAnchor =
      reqCtx.triggerCharacter === "/" ||
      reqCtx.triggerCharacter === "#" ||
      items.some((item) => item.kind === 17 || item.kind === 18);
    const validFor =
      reqCtx.validFor ?? (isPathOrAnchor ? /^[\w./$-]*$/ : /^[\w$-]*$/);

    const editCtx: CompletionTextEditContext = {
      doc: context.state.doc,
      pos: context.pos,
      from,
    };
    return {
      from,
      options: items.map((item) => toCmCompletion(item, editCtx)),
      validFor,
    };
  };

  const runGotoDefinition = async (
    view: EditorView,
    offset: number,
  ): Promise<boolean> =>
    gotoLspDefinitionAtOffset({
      client,
      serverId,
      rootPath: options.rootPath,
      relPath: options.relPath,
      uriOverride: options.uriOverride,
      doc: view.state.doc,
      offset,
      view,
      flushPending: flushPendingFull,
      onOpenLocation: options.onOpenLocation,
      onOpenVirtualLocation: options.onOpenVirtualLocation,
    });

  const setSignatureHelpEffect = StateEffect.define<{
    pos: number;
    help: LspSignatureHelp;
  } | null>();

  const signatureHelpField = StateField.define<{
    pos: number;
    help: LspSignatureHelp;
  } | null>({
    create: () => null,
    update(prev, tr) {
      let next = prev;
      if (next && tr.docChanged) {
        next = { pos: tr.changes.mapPos(next.pos), help: next.help };
      }
      for (const effect of tr.effects) {
        if (effect.is(setSignatureHelpEffect)) {
          next = effect.value;
        }
      }
      return next;
    },
    provide: (f) =>
      showTooltip.from(f, (val): Tooltip | null => {
        if (!val || val.help.signatures.length === 0) return null;
        return {
          pos: val.pos,
          above: true,
          strictSide: false,
          create() {
            return { dom: renderSignatureHelpDom(val.help) };
          },
        };
      }),
  });

  let sigReqSeq = 0;
  const requestSignatureHelp = async (
    view: EditorView,
    triggerCharacter?: string,
    isRetrigger = false,
  ) => {
    const status = client.getStatus(serverId);
    if (
      status?.state !== "ready" ||
      !status.capabilities?.signatureHelpProvider
    ) {
      return;
    }
    const seq = ++sigReqSeq;
    await flushPendingFull?.();
    await client.awaitDocumentSynced(serverId, uri);
    if (seq !== sigReqSeq) return;

    const pos = view.state.selection.main.head;
    const lspPos = offsetToLspPosition(view.state.doc, pos);
    const help = await client.signatureHelp(
      serverId,
      uri,
      lspPos,
      triggerCharacter,
      isRetrigger,
    );
    if (seq !== sigReqSeq) return;
    if (!help || !help.signatures || help.signatures.length === 0) {
      if (view.state.field(signatureHelpField)) {
        view.dispatch({ effects: setSignatureHelpEffect.of(null) });
      }
      return;
    }
    view.dispatch({ effects: setSignatureHelpEffect.of({ pos, help }) });
  };

  const signatureHelpPlugin = ViewPlugin.fromClass(
    class {
      update(update: ViewUpdate) {
        const active = update.state.field(signatureHelpField);
        if (update.docChanged) {
          const status = client.getStatus(serverId);
          const triggers =
            status?.capabilities?.signatureHelpProvider?.triggerCharacters ??
            [];
          const retriggers =
            status?.capabilities?.signatureHelpProvider?.retriggerCharacters ??
            [];
          const head = update.state.selection.main.head;
          const charBefore =
            head > 0 ? update.state.doc.sliceString(head - 1, head) : "";

          if (charBefore === ")") {
            if (active) {
              update.view.dispatch({
                effects: setSignatureHelpEffect.of(null),
              });
            }
            return;
          }
          if (triggers.includes(charBefore)) {
            void requestSignatureHelp(update.view, charBefore, Boolean(active));
            return;
          }
          if (active && retriggers.includes(charBefore)) {
            void requestSignatureHelp(update.view, charBefore, true);
            return;
          }
          if (active) {
            void requestSignatureHelp(update.view, undefined, true);
          }
          return;
        }

        if (active && update.selectionSet) {
          void requestSignatureHelp(update.view, undefined, true);
        }
      }
    },
  );

  const runRename = async (
    view: EditorView,
    offset: number,
  ): Promise<boolean> => {
    if (isReadOnlyDoc) {
      client.flashStatusNotice("Cannot rename symbols in a read-only document");
      return false;
    }
    const status = client.getStatus(serverId);
    const renameCap = status?.capabilities?.renameProvider;
    if (status?.state !== "ready" || !renameCap) return false;

    await flushPendingFull?.();
    await client.awaitDocumentSynced(serverId, uri);

    const doc = view.state.doc;
    const lspPos = offsetToLspPosition(doc, offset);
    let anchorPos = offset;
    let placeholder = extractWordAtOffset(doc, offset).text;

    const hasPrepare =
      typeof renameCap === "object" && Boolean(renameCap.prepareProvider);
    if (hasPrepare) {
      const prepared = await client.prepareRename(serverId, uri, lspPos);
      const resolved = resolvePrepareRename(doc, offset, prepared);
      if (!resolved) {
        client.flashStatusNotice("Cannot rename this symbol");
        return false;
      }
      anchorPos = resolved.anchorPos;
      placeholder = resolved.placeholder;
    } else if (!placeholder) {
      client.flashStatusNotice("Cannot rename at cursor");
      return false;
    }

    closeActiveOverlay?.();
    closeActiveOverlay = openRenamePopover(
      view,
      anchorPos,
      placeholder,
      async (newName) => {
        try {
          const edit = await client.rename(serverId, uri, lspPos, newName);
          if (!edit) {
            return "No edits returned by language server";
          }
          await options.onApplyWorkspaceEdit?.(
            edit,
            `Renamed "${placeholder}" → "${newName}"`,
          );
          closeActiveOverlay = null;
          return null;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          // Strip JSON-RPC prefix for cleaner inline error
          return msg.replace(
            /^LSP textDocument\/rename failed \([^)]+\):\s*/,
            "",
          );
        }
      },
    );
    return true;
  };

  const runFindReferences = async (
    view: EditorView,
    offset: number,
  ): Promise<boolean> => {
    const status = client.getStatus(serverId);
    if (status?.state !== "ready" || !status.capabilities?.referencesProvider) {
      return false;
    }

    await flushPendingFull?.();
    await client.awaitDocumentSynced(serverId, uri);

    const doc = view.state.doc;
    const symbolLabel =
      extractWordAtOffset(doc, offset).text || options.relPath;
    const lspPos = offsetToLspPosition(doc, offset);

    client.setReferencesState({
      symbolLabel,
      sourceRelPath: options.relPath,
      loading: true,
      items: [],
    });
    options.onShowReferences?.();

    const locations = await client.references(serverId, uri, lspPos, true);
    const items = locations
      .map((loc) => {
        if (isNotistVirtualUri(loc.uri)) {
          const parsed = parseNotistVirtualUri(loc.uri);
          return {
            uri: loc.uri,
            relPath: parsed?.displayPath ?? loc.uri,
            range: loc.range,
          };
        }
        const rel = fileUriToRelPath(options.rootPath, loc.uri);
        if (rel === null) return null;
        return {
          uri: loc.uri,
          relPath: rel,
          range: loc.range,
        };
      })
      .filter((x): x is NonNullable<typeof x> => x !== null);

    client.setReferencesState({
      symbolLabel,
      sourceRelPath: options.relPath,
      loading: false,
      items,
    });
    return true;
  };

  const definitionHandlers = EditorView.domEventHandlers({
    mousemove(event, view) {
      const modPressed = IS_MAC ? event.metaKey : event.ctrlKey;
      if (!modPressed && view.dom.classList.contains("cm-lsp-mod-down")) {
        view.dom.classList.remove("cm-lsp-mod-down");
      }
      return false;
    },
    mousedown(event, view) {
      const modPressed = IS_MAC ? event.metaKey : event.ctrlKey;
      if (!modPressed) {
        view.dom.classList.remove("cm-lsp-mod-down");
        return false;
      }
      if (event.button !== 0 || event.altKey || event.shiftKey) {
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
        const status = client.getStatus(serverId);
        if (
          status?.state === "ready" &&
          status.capabilities?.definitionProvider
        ) {
          view.dom.classList.add("cm-lsp-mod-down");
        }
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
      if (view.state.field(signatureHelpField)) {
        view.dispatch({ effects: setSignatureHelpEffect.of(null) });
      }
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
    {
      key: "Shift-F12",
      run(view) {
        const status = client.getStatus(serverId);
        if (
          status?.state !== "ready" ||
          !status.capabilities?.referencesProvider
        ) {
          return false;
        }
        void runFindReferences(view, view.state.selection.main.head);
        return true;
      },
    },
    {
      key: "F2",
      run(view) {
        const status = client.getStatus(serverId);
        if (status?.state !== "ready" || !status.capabilities?.renameProvider) {
          return false;
        }
        void runRename(view, view.state.selection.main.head);
        return true;
      },
    },
    {
      key: "Mod-.",
      run(view) {
        const status = client.getStatus(serverId);
        if (
          status?.state !== "ready" ||
          !status.capabilities?.codeActionProvider
        ) {
          return false;
        }
        const sel = view.state.selection.main;
        void runCodeActionsAt(view, sel.from, sel.to);
        return true;
      },
    },
    {
      key: "Mod-Shift-Space",
      run(view) {
        const status = client.getStatus(serverId);
        if (
          status?.state !== "ready" ||
          !status.capabilities?.signatureHelpProvider
        ) {
          return false;
        }
        void requestSignatureHelp(view, undefined, false);
        return true;
      },
    },
    {
      key: "Escape",
      run(view) {
        if (view.state.field(signatureHelpField)) {
          view.dispatch({ effects: setSignatureHelpEffect.of(null) });
          return true;
        }
        return false;
      },
    },
  ]);

  return [
    linter(null),
    semanticTokensField,
    signatureHelpField,
    syncPlugin,
    semanticTokensPlugin,
    signatureHelpPlugin,
    hoverExt,
    EditorState.languageData.of(() => [{ autocomplete: completionSource }]),
    definitionHandlers,
    definitionKeymap,
    lspTheme,
  ];
}
