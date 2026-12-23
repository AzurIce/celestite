import {
  createEffect,
  createMemo,
  createSignal,
  For,
  onSettled,
  Show,
} from "solid-js";
import type { JSX } from "@solidjs/web";
import type { OrcaChatMessage } from "@shared/orca";
import { ExternalLinkIcon, PlusIcon, ResetIcon } from "../components/Icons";
import { getLspClient, relPathToFileUri } from "../lsp/client";
import {
  extractSourceReferences,
  splitPushContextPrefix,
  type DiagnosticsSnapshotForChip,
  type ParsedSourceReference,
} from "../orca/contextBuilder";
import { getOrcaController } from "../orca/controller";
import { activeEditorSnapshot } from "../orca/editorSnapshot";
import { getDocPath, type WorkspaceState } from "../store/workspace";
import type { TabManager } from "../workbench/tabs";

interface OrcaBotViewProps {
  workspace: WorkspaceState;
  tabs: TabManager;
}

type MarkdownBlock =
  | { kind: "code"; lang: string; text: string }
  | { kind: "heading"; level: number; text: string }
  | { kind: "list"; ordered: boolean; items: string[] }
  | { kind: "paragraph"; text: string };

function parseMarkdownBlocks(source: string): MarkdownBlock[] {
  const lines = source.split(/\r?\n/);
  const blocks: MarkdownBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    if (!line.trim()) {
      i += 1;
      continue;
    }

    const fenceMatch = /^```([^\s`]*)\s*$/.exec(line.trimStart());
    if (fenceMatch) {
      const lang = fenceMatch[1] ?? "";
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !lines[i]!.trimStart().startsWith("```")) {
        codeLines.push(lines[i]!);
        i += 1;
      }
      if (i < lines.length) i += 1;
      blocks.push({ kind: "code", lang, text: codeLines.join("\n") });
      continue;
    }

    const headingMatch = /^(#{1,6})\s+(.+)$/.exec(line);
    if (headingMatch) {
      blocks.push({
        kind: "heading",
        level: headingMatch[1]!.length,
        text: headingMatch[2]!.trim(),
      });
      i += 1;
      continue;
    }

    const unorderedMatch = /^\s*[-*+]\s+(.+)$/.exec(line);
    if (unorderedMatch) {
      const items: string[] = [];
      while (i < lines.length) {
        const m = /^\s*[-*+]\s+(.+)$/.exec(lines[i]!);
        if (!m) break;
        items.push(m[1]!);
        i += 1;
      }
      blocks.push({ kind: "list", ordered: false, items });
      continue;
    }

    const orderedMatch = /^\s*\d+[.)]\s+(.+)$/.exec(line);
    if (orderedMatch) {
      const items: string[] = [];
      while (i < lines.length) {
        const m = /^\s*\d+[.)]\s+(.+)$/.exec(lines[i]!);
        if (!m) break;
        items.push(m[1]!);
        i += 1;
      }
      blocks.push({ kind: "list", ordered: true, items });
      continue;
    }

    const paraLines: string[] = [];
    while (
      i < lines.length &&
      lines[i]!.trim() &&
      !/^```/.test(lines[i]!.trimStart()) &&
      !/^#{1,6}\s+/.test(lines[i]!) &&
      !/^\s*[-*+]\s+/.test(lines[i]!) &&
      !/^\s*\d+[.)]\s+/.test(lines[i]!)
    ) {
      paraLines.push(lines[i]!);
      i += 1;
    }
    blocks.push({ kind: "paragraph", text: paraLines.join("\n") });
  }

  return blocks;
}

function renderInlineMarkdown(text: string): JSX.Element[] {
  const nodes: JSX.Element[] = [];
  const tokenRe = /(`[^`]+`|\*\*[^*]+\*\*|\*[^*\n]+\*)/g;
  let lastIndex = 0;

  for (const match of text.matchAll(tokenRe)) {
    const start = match.index ?? 0;
    if (start > lastIndex) {
      nodes.push(text.slice(lastIndex, start));
    }
    const token = match[0]!;
    if (token.startsWith("`") && token.endsWith("`")) {
      nodes.push(<code class="orca-md-code-inline">{token.slice(1, -1)}</code>);
    } else if (token.startsWith("**") && token.endsWith("**")) {
      nodes.push(<strong>{token.slice(2, -2)}</strong>);
    } else if (token.startsWith("*") && token.endsWith("*")) {
      nodes.push(<em>{token.slice(1, -1)}</em>);
    } else {
      nodes.push(token);
    }
    lastIndex = start + token.length;
  }

  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex));
  }

  return nodes;
}

function MessageMarkdown(props: { text: string }) {
  const blocks = createMemo(() => parseMarkdownBlocks(props.text));
  return (
    <For each={blocks()}>
      {(block) => {
        if (block.kind === "code") {
          return (
            <pre class="orca-md-pre">
              <Show when={block.lang}>
                <span class="orca-md-pre-lang">{block.lang}</span>
              </Show>
              <code>{block.text}</code>
            </pre>
          );
        }
        if (block.kind === "heading") {
          return (
            <div class="orca-md-h">{renderInlineMarkdown(block.text)}</div>
          );
        }
        if (block.kind === "list") {
          return block.ordered ? (
            <ol class="orca-md-list">
              <For each={block.items}>
                {(item) => <li>{renderInlineMarkdown(item)}</li>}
              </For>
            </ol>
          ) : (
            <ul class="orca-md-list">
              <For each={block.items}>
                {(item) => <li>{renderInlineMarkdown(item)}</li>}
              </For>
            </ul>
          );
        }
        return <p class="orca-md-p">{renderInlineMarkdown(block.text)}</p>;
      }}
    </For>
  );
}

function MessageRow(props: {
  message: OrcaChatMessage;
  botName: string;
  onOpenReference: (ref: ParsedSourceReference) => void;
}) {
  const [contextExpanded, setContextExpanded] = createSignal(false);

  const parsedUser = createMemo(() =>
    props.message.role === "user"
      ? splitPushContextPrefix(props.message.text)
      : { contextBlock: null, contextBadge: null, body: props.message.text },
  );

  const refs = createMemo(() =>
    props.message.role === "assistant"
      ? extractSourceReferences(props.message.text)
      : [],
  );

  return (
    <div
      class={{
        "orca-msg": true,
        [`is-${props.message.role}`]: true,
      }}
    >
      <div class="orca-msg-role">
        <span>
          {props.message.role === "user"
            ? "You"
            : props.message.role === "assistant"
              ? props.botName
              : "System"}
        </span>
        <Show when={parsedUser().contextBadge}>
          {(badge) => (
            <button
              type="button"
              class="orca-msg-context-tag"
              title="Toggle attached Celestite context"
              onClick={() => setContextExpanded((prev) => !prev)}
            >
              {badge()}
            </button>
          )}
        </Show>
      </div>

      <Show when={contextExpanded() && parsedUser().contextBlock}>
        {(ctxBlock) => <pre class="orca-msg-context-pre">{ctxBlock()}</pre>}
      </Show>

      <div class="orca-msg-bubble">
        <MessageMarkdown text={parsedUser().body} />
      </div>

      <Show when={refs().length > 0}>
        <div class="orca-ref-chips">
          <For each={refs()}>
            {(ref) => (
              <button
                type="button"
                class="orca-ref-chip"
                title={ref.virtualUri ?? `${ref.relPath}:${ref.line}`}
                onClick={() => props.onOpenReference(ref)}
              >
                {ref.label}
              </button>
            )}
          </For>
        </div>
      </Show>
    </div>
  );
}

export function buildDiagnosticsChipForActiveDoc(
  rootPath: string | null,
  relPath: string | null,
  cursorLine?: number,
): DiagnosticsSnapshotForChip | null {
  if (!rootPath || !relPath) return null;
  const uri = relPathToFileUri(rootPath, relPath);
  const diags = getLspClient().diagnosticsByUri()[uri] ?? [];
  if (diags.length === 0) return null;
  let errors = 0;
  let warnings = 0;
  let nearest = diags[0]!;
  let nearestDist = Number.POSITIVE_INFINITY;
  const targetLine = Math.max(0, (cursorLine ?? 1) - 1);

  for (const d of diags) {
    const sev = d.severity ?? 1;
    if (sev === 1) errors += 1;
    else if (sev === 2) warnings += 1;
    const dist = Math.abs(d.range.start.line - targetLine);
    if (dist < nearestDist) {
      nearestDist = dist;
      nearest = d;
    }
  }

  if (errors === 0 && warnings === 0) return null;
  const src = nearest.source ? `[${nearest.source}] ` : "";
  const msg = nearest.message.replace(/\s+/g, " ").slice(0, 90);
  return {
    errors,
    warnings,
    nearestSummary: `L${nearest.range.start.line + 1} ${src}${msg}`,
  };
}

export function OrcaBotView(props: OrcaBotViewProps) {
  const controller = getOrcaController();
  let messagesEl: HTMLDivElement | undefined;
  let textareaEl: HTMLTextAreaElement | undefined;

  onSettled(() => {
    controller.setVaultRoot(props.workspace.rootPath());
    controller.ensureInitialized();
  });

  createEffect(
    () => props.workspace.rootPath(),
    (root) => {
      controller.setVaultRoot(root);
    },
    { defer: true },
  );

  createEffect(
    () => controller.focusInputTick(),
    () => {
      queueMicrotask(() => {
        textareaEl?.focus();
      });
    },
    { defer: true },
  );

  createEffect(
    () => ({
      count: controller.messages().length,
      working: controller.working(),
    }),
    () => {
      queueMicrotask(() => {
        if (messagesEl) {
          messagesEl.scrollTop = messagesEl.scrollHeight;
        }
      });
    },
  );

  const botOptions = createMemo(() => {
    const list = controller.status()?.bots ?? [];
    if (list.length > 0) return list;
    return [{ name: controller.selectedBot() }];
  });

  const isRunning = () => Boolean(controller.status()?.running);

  const activeToolSummary = createMemo(() => {
    const tools = controller.activeTools();
    if (tools.length === 0) return null;
    const running = [...tools].reverse().find((t) => t.state === "running");
    const chosen = running ?? tools[tools.length - 1]!;
    return chosen.name;
  });

  const handleOpenReference = (ref: ParsedSourceReference) => {
    const lineZero = Math.max(0, ref.line - 1);
    const charZero = Math.max(0, ref.character - 1);
    if (ref.virtualUri) {
      props.tabs.openVirtualLocation(ref.virtualUri, lineZero, charZero);
    } else if (ref.relPath) {
      props.tabs.openLocation(ref.relPath, lineZero, charZero);
    }
  };

  const handleAttachCurrentContext = () => {
    const root = props.workspace.rootPath();
    const snap = activeEditorSnapshot();
    if (snap && snap.relPath) {
      const diag = buildDiagnosticsChipForActiveDoc(
        root,
        snap.relPath,
        snap.cursor?.line,
      );
      controller.attachFromEditor(snap, diag);
      return;
    }
    const activeDoc = props.tabs.activeDoc();
    if (activeDoc) {
      const relPath = getDocPath(activeDoc);
      const diag = buildDiagnosticsChipForActiveDoc(root, relPath);
      controller.attachFromEditor(
        {
          docId: activeDoc.id,
          relPath,
          virtualUri: activeDoc.virtualUri ?? null,
          language: null,
          dirty:
            activeDoc.loaded && activeDoc.content !== activeDoc.savedContent,
          readOnly: Boolean(activeDoc.readOnly || activeDoc.virtualUri),
          cursor: null,
          selections: [],
          totalLines: 0,
          updatedAt: Date.now(),
        },
        diag,
      );
    }
  };

  const handleMcpToggle = () => {
    const res = controller.botResolution();
    if (res?.mcpRegistered && res.mcpMatchesCurrentBridge) {
      void controller.unregisterMcpBridge();
    } else {
      void controller.registerMcpBridge();
    }
  };

  const handleSend = (now = false) => {
    void controller.sendMessage({
      now,
      activeScope: props.workspace.activeScopePath(),
    });
  };

  const handleKeyDown = (e: KeyboardEvent) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      handleSend(controller.working());
    }
  };

  const mcpConnected = () =>
    Boolean(
      controller.botResolution()?.mcpRegistered &&
      controller.botResolution()?.mcpMatchesCurrentBridge,
    );

  const mcpButtonTitle = () => {
    const res = controller.botResolution();
    if (!res) {
      return `Connect Celestite MCP bridge to ${controller.selectedBot()}`;
    }
    if (res.mcpRegistered && res.mcpMatchesCurrentBridge) {
      return `Celestite MCP bridge connected to ${res.botName} (click to remove)`;
    }
    if (res.mcpRegistered) {
      return `Update Celestite MCP bridge path on ${res.botName}`;
    }
    return `Connect Celestite MCP bridge to ${res.botName} (enables unsaved buffer, LSP & Notist inspection)`;
  };

  return (
    <div class="orca-view">
      <div class="orca-toolbar">
        <select
          class="orca-select orca-bot-select"
          aria-label="Select Orca Bot"
          value={controller.selectedBot()}
          disabled={!isRunning()}
          onChange={(e) => void controller.selectBot(e.currentTarget.value)}
        >
          <For each={botOptions()}>
            {(bot) => <option value={bot.name}>{bot.name}</option>}
          </For>
        </select>

        <select
          class="orca-select orca-session-select"
          aria-label="Select conversation"
          value={controller.activeSessionId() ?? ""}
          disabled={!isRunning() || controller.sessions().length === 0}
          onChange={(e) => {
            if (e.currentTarget.value) {
              void controller.selectSession(e.currentTarget.value);
            }
          }}
        >
          <Show
            when={controller.sessions().length > 0}
            fallback={<option value="">New conversation</option>}
          >
            <For each={controller.sessions()}>
              {(sess) => <option value={sess.sessionId}>{sess.title}</option>}
            </For>
          </Show>
        </select>

        <button
          type="button"
          class="orca-icon-btn"
          title="New conversation"
          aria-label="New conversation"
          disabled={!isRunning() || !props.workspace.rootPath()}
          onClick={() => void controller.createNewSession()}
        >
          <PlusIcon size={14} />
        </button>

        <button
          type="button"
          class="orca-mcp-btn"
          title={mcpButtonTitle()}
          disabled={!isRunning() || controller.mcpBusy()}
          onClick={handleMcpToggle}
        >
          <span
            class={{
              "orca-mcp-dot": true,
              "is-connected": mcpConnected(),
            }}
          />
          <span>{controller.mcpBusy() ? "…" : "MCP"}</span>
        </button>

        <button
          type="button"
          class="orca-icon-btn"
          title="Refresh conversation"
          aria-label="Refresh conversation"
          disabled={controller.checkingStatus()}
          onClick={() => void controller.refreshActiveSession()}
        >
          <ResetIcon size={13} />
        </button>

        <button
          type="button"
          class="orca-icon-btn"
          title="Open in Orca"
          aria-label="Open in Orca"
          disabled={!isRunning() || !controller.activeSessionId()}
          onClick={() => void controller.openInOrca()}
        >
          <ExternalLinkIcon size={13} />
        </button>
      </div>

      <Show when={controller.error()}>
        {(err) => (
          <div class="orca-banner is-error" role="alert">
            <span class="orca-banner-text" title={err()}>
              {err()}
            </span>
            <Show when={controller.chatUnavailable()}>
              <button
                type="button"
                class="orca-btn"
                onClick={() => void controller.createNewSession()}
              >
                New chat
              </button>
            </Show>
          </div>
        )}
      </Show>

      <Show when={!controller.error() && controller.mcpNotice()}>
        {(notice) => (
          <div class="orca-banner" role="status">
            <span class="orca-banner-text">{notice()}</span>
          </div>
        )}
      </Show>

      <Show
        when={isRunning()}
        fallback={
          <div class="orca-offline-card">
            <p class="orca-offline-title">
              {controller.checkingStatus()
                ? "Connecting to Orca…"
                : controller.status()?.available === false
                  ? "Orca CLI not found"
                  : "Orca is not running"}
            </p>
            <p class="orca-offline-desc">
              {controller.status()?.available === false
                ? "Install or add `orca-ide` / `orca` to PATH to chat with your Orca bots."
                : "Launch Orca to chat with Life and share live editor, LSP, and Notist context."}
            </p>
            <div class="orca-offline-actions">
              <Show when={controller.status()?.available !== false}>
                <button
                  type="button"
                  class="orca-btn is-primary"
                  onClick={() => void controller.openOrcaApp()}
                >
                  Launch Orca
                </button>
              </Show>
              <button
                type="button"
                class="orca-btn"
                disabled={controller.checkingStatus()}
                onClick={() => void controller.refreshStatus()}
              >
                Retry
              </button>
            </div>
          </div>
        }
      >
        <div
          ref={(el) => {
            messagesEl = el;
          }}
          class="orca-messages"
        >
          <Show
            when={controller.messages().length > 0}
            fallback={
              <div class="orca-empty">
                <div class="orca-empty-title">
                  {controller.loadingMessages()
                    ? "Loading history…"
                    : `Chat with ${controller.selectedBot()}`}
                </div>
                <div>
                  Press Mod+Shift+L in any editor to attach your selection, or
                  ask a question below.
                </div>
              </div>
            }
          >
            <For each={controller.messages()}>
              {(msg) => (
                <MessageRow
                  message={msg}
                  botName={controller.selectedBot()}
                  onOpenReference={handleOpenReference}
                />
              )}
            </For>
          </Show>
        </div>

        <Show when={controller.working()}>
          <div class="orca-status-strip" role="status">
            <span class="orca-status-strip-main">
              <span class="orca-status-dot" />
              <span>
                {controller.selectedBot()} is working…
                <Show when={activeToolSummary()}>
                  {(tool) => <> · {tool()}</>}
                </Show>
              </span>
            </span>
            <Show when={controller.activeSessionId()}>
              <button
                type="button"
                class="orca-status-link"
                onClick={() => void controller.openInOrca()}
              >
                Open in Orca
              </button>
            </Show>
          </div>
        </Show>

        <div class="orca-composer">
          <div class="orca-chips-row">
            <For each={controller.chips()}>
              {(chip) => (
                <span class="orca-chip" title={chip.label}>
                  <span class="orca-chip-label">{chip.label}</span>
                  <button
                    type="button"
                    class="orca-chip-remove"
                    aria-label={`Remove ${chip.label}`}
                    onClick={() => controller.removeChip(chip.id)}
                  >
                    ×
                  </button>
                </span>
              )}
            </For>
            <button
              type="button"
              class="orca-chip-add"
              title="Attach current editor file or selection"
              onClick={handleAttachCurrentContext}
            >
              + Context
            </button>
          </div>

          <textarea
            ref={(el) => {
              textareaEl = el;
            }}
            class="orca-textarea"
            placeholder={
              controller.working()
                ? `Steer ${controller.selectedBot()} (--now) or queue a follow-up…`
                : `Ask ${controller.selectedBot()}…`
            }
            value={controller.draft()}
            onInput={(e) => controller.setDraft(e.currentTarget.value)}
            onKeyDown={handleKeyDown}
          />

          <div class="orca-composer-footer">
            <span class="orca-composer-hint">Enter to send</span>
            <div class="orca-composer-actions">
              <Show
                when={controller.working()}
                fallback={
                  <button
                    type="button"
                    class="orca-btn is-primary"
                    disabled={!controller.draft().trim()}
                    onClick={() => handleSend(false)}
                  >
                    Send
                  </button>
                }
              >
                <button
                  type="button"
                  class="orca-btn"
                  disabled={!controller.draft().trim()}
                  title="Queue after current turn"
                  onClick={() => handleSend(false)}
                >
                  Queue
                </button>
                <button
                  type="button"
                  class="orca-btn is-primary"
                  disabled={!controller.draft().trim()}
                  title="Send immediately with --now to steer current turn"
                  onClick={() => handleSend(true)}
                >
                  Steer
                </button>
              </Show>
            </div>
          </div>
        </div>
      </Show>
    </div>
  );
}
