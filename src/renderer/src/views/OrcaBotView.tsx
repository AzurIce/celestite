import {
  createEffect,
  createMemo,
  createSignal,
  For,
  onSettled,
  Show,
} from "solid-js";
import type { JSX } from "@solidjs/web";
import type {
  ActiveEditorSnapshot,
  OrcaAllBotChatItem,
  OrcaBotSummary,
  OrcaChatMessage,
  OrcaNotistCardRecord,
  OrcaToolActivity,
} from "@shared/orca";
import { ORCA_ATTACHMENT_MIME_TO_EXT } from "@shared/orca";
import {
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CopyIcon,
  ExternalLinkIcon,
  ImageIcon,
  PinIcon,
  PlusIcon,
  ResetIcon,
  SearchIcon,
} from "../components/Icons";
import { isMermaidInfoString } from "../editors/cm/mermaidBlocks";
import {
  getCachedMermaidSvg,
  getCurrentMermaidTheme,
  renderMermaidDiagram,
  subscribeMermaidTheme,
  type MermaidThemeMode,
} from "../editors/cm/mermaidRenderer";
import { openEditorLink } from "../editors/cm/linkNavigation";
import { getLspClient, relPathToFileUri } from "../lsp/client";
import { resolveMessageRenderCards } from "../orca/cards";
import {
  extractSourceReferences,
  formatElapsedDuration,
  formatRelativeTime,
  parseInlineCodePathReference,
  parseUserMessagePayload,
  resolveWorkspacePathCandidates,
  stripProtocolFromPreview,
  type DiagnosticsSnapshotForChip,
  type OrcaContextChip,
  type ParsedSourceReference,
} from "../orca/contextBuilder";
import {
  buildBotFilterOptions,
  filterAndSortAllBotChats,
  getOrcaController,
  isNearBottom,
  resolveCreateTargetBot,
  shouldSendOnComposerKeyDown,
} from "../orca/controller";
import { WorkerStatusStrip } from "../orca/WorkerStatusStrip";
import {
  clampComposerHeight,
  clearSavedComposerHeight,
  computeComposerMaxHeight,
  computeDraggedComposerHeight,
  DEFAULT_COMPOSER_HEIGHT,
  loadSavedComposerHeight,
  MIN_COMPOSER_HEIGHT,
  saveComposerHeight,
  type ComposerResizeBoundsInput,
} from "../orca/composerResize";
import { activeEditorSnapshot } from "../orca/editorSnapshot";
import {
  parseInlineMarkdownTokens,
  parseMarkdownBlocks,
  renderLatexMathToHtml,
  type MarkdownBlock,
  type MarkdownInlineToken,
} from "../orca/markdown";
import {
  activateOrcaNotistLink,
  classifyOrcaNotistLink,
} from "../orca/notistRenderer";
import {
  getDocPath,
  isDocDirty,
  type WorkspaceState,
} from "../store/workspace";
import type { TabManager } from "../workbench/tabs";
import { OrcaNotistCard } from "./OrcaNotistMessage";

interface OrcaBotViewProps {
  workspace: WorkspaceState;
  tabs: TabManager;
}

interface InlineMarkdownOptions {
  vaultRoot: string | null;
  onOpenReference?: (ref: ParsedSourceReference) => void;
  onOpenEditorLink?: (target: string) => Promise<boolean> | boolean;
}

function sameStringSet(
  a: ReadonlySet<string>,
  b: ReadonlySet<string>,
): boolean {
  if (a.size !== b.size) return false;
  for (const item of a) {
    if (!b.has(item)) return false;
  }
  return true;
}

function isSupportedImageFile(file: File): boolean {
  const mime = file.type.split(";")[0]?.trim().toLowerCase() ?? "";
  if (mime && mime in ORCA_ATTACHMENT_MIME_TO_EXT) return true;
  return /\.(?:png|jpe?g|webp|gif)$/i.test(file.name);
}

function LatexMathView(props: { tex: string; display: boolean }) {
  const rendered = createMemo(() =>
    renderLatexMathToHtml(props.tex, props.display),
  );
  let el: HTMLElement | undefined;

  createEffect(
    () => rendered().html,
    (html) => {
      if (el) {
        el.innerHTML = html;
      }
    },
  );

  if (props.display) {
    return (
      <div
        ref={(node) => {
          el = node;
        }}
        class={{
          "orca-md-math-block": true,
          "is-math-error": rendered().hasError,
        }}
      />
    );
  }

  return (
    <span
      ref={(node) => {
        el = node;
      }}
      class={{
        "orca-md-math-inline": true,
        "is-math-error": rendered().hasError,
      }}
    />
  );
}

function renderInlineTokens(
  tokens: readonly MarkdownInlineToken[],
  options: InlineMarkdownOptions,
): JSX.Element[] {
  const nodes: JSX.Element[] = [];

  for (const token of tokens) {
    if (token.kind === "text") {
      nodes.push(token.text);
      continue;
    }

    if (token.kind === "math") {
      nodes.push(<LatexMathView tex={token.tex} display={token.display} />);
      continue;
    }

    if (token.kind === "code") {
      const inner = token.text;
      const codeRef = options.onOpenReference
        ? parseInlineCodePathReference(inner, options.vaultRoot)
        : null;
      if (codeRef && options.onOpenReference) {
        const openRef = options.onOpenReference;
        nodes.push(
          <button
            type="button"
            class="orca-md-code-link"
            title={codeRef.virtualUri ?? codeRef.relPath ?? inner}
            onClick={() => openRef(codeRef)}
          >
            <code class="orca-md-code-inline">{inner}</code>
          </button>,
        );
      } else {
        nodes.push(<code class="orca-md-code-inline">{inner}</code>);
      }
      continue;
    }

    if (token.kind === "wikilink") {
      const target = token.target;
      const onOpenRef = options.onOpenReference;
      const onOpenLink = options.onOpenEditorLink;
      if (onOpenRef || onOpenLink) {
        nodes.push(
          <button
            type="button"
            class="orca-md-link orca-md-wikilink"
            title={`[[${target}]]`}
            onClick={() => {
              void activateOrcaNotistLink(target, {
                vaultRoot: options.vaultRoot,
                onOpenReference: onOpenRef ?? (() => {}),
                onOpenEditorLink: onOpenLink,
              });
            }}
          >
            {token.label}
          </button>,
        );
      } else {
        nodes.push(<span class="orca-md-link-muted">{token.label}</span>);
      }
      continue;
    }

    if (token.kind === "link") {
      const labelNodes = renderInlineTokens(token.label, options);
      const href = token.href;
      const classified = classifyOrcaNotistLink(href, options.vaultRoot);

      if (classified.kind === "external") {
        nodes.push(
          <a
            class="orca-md-link"
            href={classified.href}
            target="_blank"
            rel="noopener noreferrer"
          >
            {labelNodes}
          </a>,
        );
      } else if (
        (classified.kind === "reference" || classified.kind === "local") &&
        (options.onOpenReference || options.onOpenEditorLink)
      ) {
        nodes.push(
          <button
            type="button"
            class="orca-md-link"
            title={
              classified.kind === "reference"
                ? (classified.ref.virtualUri ?? classified.ref.relPath ?? href)
                : href
            }
            onClick={() => {
              void activateOrcaNotistLink(href, {
                vaultRoot: options.vaultRoot,
                onOpenReference: options.onOpenReference ?? (() => {}),
                onOpenEditorLink: options.onOpenEditorLink,
              });
            }}
          >
            {labelNodes}
          </button>,
        );
      } else {
        nodes.push(
          <span class="orca-md-link-muted" title={href}>
            {labelNodes}
          </span>,
        );
      }
      continue;
    }

    if (token.kind === "strong") {
      nodes.push(
        <strong>{renderInlineTokens(token.children, options)}</strong>,
      );
      continue;
    }

    if (token.kind === "del") {
      nodes.push(<del>{renderInlineTokens(token.children, options)}</del>);
      continue;
    }

    if (token.kind === "em") {
      nodes.push(<em>{renderInlineTokens(token.children, options)}</em>);
      continue;
    }
  }

  return nodes;
}

function renderInlineMarkdown(
  text: string,
  options: InlineMarkdownOptions,
): JSX.Element[] {
  return renderInlineTokens(parseInlineMarkdownTokens(text), options);
}

function MermaidCodeBlock(props: { source: string }) {
  const [svg, setSvg] = createSignal<string | null>(
    getCachedMermaidSvg(props.source, getCurrentMermaidTheme()) ?? null,
  );
  const [failed, setFailed] = createSignal(false);
  const [copied, setCopied] = createSignal(false);
  let copyTimer: ReturnType<typeof setTimeout> | null = null;
  let canvasEl: HTMLDivElement | undefined;

  const handleCopy = () => {
    void navigator.clipboard?.writeText(props.source).then(() => {
      setCopied(true);
      if (copyTimer) clearTimeout(copyTimer);
      copyTimer = setTimeout(() => {
        copyTimer = null;
        setCopied(false);
      }, 1_600);
    });
  };

  createEffect(
    () => props.source,
    (source) => {
      let disposed = false;
      let epoch = 0;

      const renderForTheme = (theme: MermaidThemeMode) => {
        const myEpoch = ++epoch;
        const cached = getCachedMermaidSvg(source, theme);
        if (cached) {
          setFailed(false);
          setSvg(cached);
          return;
        }
        void renderMermaidDiagram(source, theme).then((res) => {
          if (disposed || myEpoch !== epoch) return;
          if (res.svg) {
            setFailed(false);
            setSvg(res.svg);
          } else {
            setFailed(true);
            setSvg(null);
          }
        });
      };

      renderForTheme(getCurrentMermaidTheme());
      const unsub = subscribeMermaidTheme((nextTheme) => {
        if (!disposed) {
          renderForTheme(nextTheme);
        }
      });

      return () => {
        disposed = true;
        unsub();
      };
    },
  );

  createEffect(
    () => svg(),
    (markup) => {
      if (canvasEl && markup) {
        canvasEl.innerHTML = markup;
      }
    },
  );

  onSettled(() => () => {
    if (copyTimer) {
      clearTimeout(copyTimer);
      copyTimer = null;
    }
  });

  return (
    <Show
      when={!failed()}
      fallback={<CodeBlock lang="mermaid" text={props.source} />}
    >
      <div class="orca-notist-mermaid" data-orca-mermaid="true">
        <div class="orca-md-code-header">
          <span class="orca-md-pre-lang">mermaid</span>
          <button
            type="button"
            class={{
              "orca-md-copy-btn": true,
              "is-copied": copied(),
            }}
            title="Copy Mermaid source"
            onClick={handleCopy}
          >
            <Show when={copied()} fallback={<CopyIcon size={11} />}>
              <CheckIcon size={11} />
            </Show>
            <span>{copied() ? "Copied" : "Copy"}</span>
          </button>
        </div>
        <div
          ref={(el) => {
            canvasEl = el;
          }}
          class="orca-notist-mermaid-body"
        >
          <Show when={!svg()}>
            <div class="orca-notist-mermaid-loading">Rendering diagram…</div>
          </Show>
        </div>
      </div>
    </Show>
  );
}

function CodeBlock(props: { lang: string; text: string }) {
  const [copied, setCopied] = createSignal(false);
  let copyTimer: ReturnType<typeof setTimeout> | null = null;

  const handleCopy = () => {
    void navigator.clipboard?.writeText(props.text).then(() => {
      setCopied(true);
      if (copyTimer) clearTimeout(copyTimer);
      copyTimer = setTimeout(() => {
        copyTimer = null;
        setCopied(false);
      }, 1_600);
    });
  };

  onSettled(() => () => {
    if (copyTimer) {
      clearTimeout(copyTimer);
      copyTimer = null;
    }
  });

  return (
    <div class="orca-md-code-block">
      <div class="orca-md-code-header">
        <span class="orca-md-pre-lang">{props.lang || "code"}</span>
        <button
          type="button"
          class={{
            "orca-md-copy-btn": true,
            "is-copied": copied(),
          }}
          title="Copy code"
          onClick={handleCopy}
        >
          <Show when={copied()} fallback={<CopyIcon size={11} />}>
            <CheckIcon size={11} />
          </Show>
          <span>{copied() ? "Copied" : "Copy"}</span>
        </button>
      </div>
      <pre class="orca-md-pre">
        <code>{props.text}</code>
      </pre>
    </div>
  );
}

function MarkdownBlockList(props: {
  blocks: readonly MarkdownBlock[];
  inlineOpts: () => InlineMarkdownOptions;
}) {
  return (
    <For each={props.blocks}>
      {(block) => {
        if (block.kind === "code") {
          if (
            block.lang &&
            isMermaidInfoString(block.lang) &&
            block.text.trim()
          ) {
            return <MermaidCodeBlock source={block.text} />;
          }
          return <CodeBlock lang={block.lang} text={block.text} />;
        }
        if (block.kind === "math") {
          return <LatexMathView tex={block.tex} display={true} />;
        }
        if (block.kind === "heading") {
          const level = Math.min(4, Math.max(1, block.level));
          return (
            <div class={`orca-md-h is-h${level}`}>
              {renderInlineMarkdown(block.text, props.inlineOpts())}
            </div>
          );
        }
        if (block.kind === "hr") {
          return <hr class="orca-md-hr" />;
        }
        if (block.kind === "blockquote") {
          return (
            <blockquote class="orca-md-quote">
              <MarkdownBlockList
                blocks={block.blocks}
                inlineOpts={props.inlineOpts}
              />
            </blockquote>
          );
        }
        if (block.kind === "table") {
          return (
            <div class="orca-md-table-wrap">
              <table class="orca-md-table">
                <thead>
                  <tr>
                    <For each={block.headers}>
                      {(cell, idx) => (
                        <th
                          style={{
                            "text-align": block.alignments[idx()] ?? undefined,
                          }}
                        >
                          {renderInlineMarkdown(cell, props.inlineOpts())}
                        </th>
                      )}
                    </For>
                  </tr>
                </thead>
                <tbody>
                  <For each={block.rows}>
                    {(row) => (
                      <tr>
                        <For each={row}>
                          {(cell, idx) => (
                            <td
                              style={{
                                "text-align":
                                  block.alignments[idx()] ?? undefined,
                              }}
                            >
                              {renderInlineMarkdown(cell, props.inlineOpts())}
                            </td>
                          )}
                        </For>
                      </tr>
                    )}
                  </For>
                </tbody>
              </table>
            </div>
          );
        }
        if (block.kind === "list") {
          const renderItem = (item: (typeof block.items)[number]) => (
            <li class={{ "is-task": item.checked !== undefined }}>
              <Show when={item.checked !== undefined}>
                <input
                  type="checkbox"
                  class="orca-md-task-check"
                  checked={item.checked}
                  disabled
                />
              </Show>
              <span>{renderInlineMarkdown(item.text, props.inlineOpts())}</span>
              <Show when={item.children && item.children.length > 0}>
                <MarkdownBlockList
                  blocks={item.children!}
                  inlineOpts={props.inlineOpts}
                />
              </Show>
            </li>
          );

          return block.ordered ? (
            <ol
              class="orca-md-list"
              start={block.start !== 1 ? block.start : undefined}
            >
              <For each={block.items}>{renderItem}</For>
            </ol>
          ) : (
            <ul class="orca-md-list">
              <For each={block.items}>{renderItem}</For>
            </ul>
          );
        }
        return (
          <p class="orca-md-p">
            {renderInlineMarkdown(block.text, props.inlineOpts())}
          </p>
        );
      }}
    </For>
  );
}

function MessageMarkdown(props: {
  text: string;
  vaultRoot: string | null;
  onOpenReference?: (ref: ParsedSourceReference) => void;
  onOpenEditorLink?: (target: string) => Promise<boolean> | boolean;
}) {
  const blocks = createMemo(() => parseMarkdownBlocks(props.text));
  const inlineOpts = (): InlineMarkdownOptions => ({
    vaultRoot: props.vaultRoot,
    onOpenReference: props.onOpenReference,
    onOpenEditorLink: props.onOpenEditorLink,
  });

  return <MarkdownBlockList blocks={blocks()} inlineOpts={inlineOpts} />;
}

function MessageRow(props: {
  message: OrcaChatMessage;
  cards: readonly OrcaNotistCardRecord[];
  botName: string;
  vaultRoot: string | null;
  onOpenReference: (ref: ParsedSourceReference) => void;
  onOpenEditorLink: (target: string) => Promise<boolean>;
  onPreviewImage: (src: string, alt: string) => void;
}) {
  const [contextExpanded, setContextExpanded] = createSignal(false);

  const parsedUser = createMemo(() =>
    props.message.role === "user"
      ? parseUserMessagePayload(props.message.text)
      : {
          contextBlock: null,
          contextBadge: null,
          attachedImages: [],
          body: props.message.text,
        },
  );

  const refs = createMemo(() =>
    props.message.role === "assistant"
      ? extractSourceReferences(props.message.text, {
          vaultRoot: props.vaultRoot,
        })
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
        <Show when={parsedUser().attachedImages.length > 0}>
          <div class="orca-msg-images">
            <For each={parsedUser().attachedImages}>
              {(img) => (
                <Show
                  when={img.previewUrl}
                  fallback={
                    <span class="orca-msg-image-fallback" title={img.path}>
                      <ImageIcon size={12} />
                      <span>{img.filename}</span>
                    </span>
                  }
                >
                  {(url) => (
                    <button
                      type="button"
                      class="orca-msg-image-thumb-btn"
                      title={img.filename}
                      onClick={() => props.onPreviewImage(url(), img.filename)}
                    >
                      <img
                        class="orca-msg-image-thumb"
                        src={url()}
                        alt={img.filename}
                        loading="lazy"
                      />
                    </button>
                  )}
                </Show>
              )}
            </For>
          </div>
        </Show>

        <Show when={parsedUser().body.trim().length > 0}>
          <Show
            when={props.message.role === "assistant"}
            fallback={<div class="orca-msg-plain">{parsedUser().body}</div>}
          >
            <MessageMarkdown
              text={parsedUser().body}
              vaultRoot={props.vaultRoot}
              onOpenReference={props.onOpenReference}
              onOpenEditorLink={props.onOpenEditorLink}
            />
          </Show>
        </Show>
      </div>

      <Show when={props.cards.length > 0}>
        <div class="orca-notist-cards-stack">
          <For each={props.cards}>
            {(card) => (
              <OrcaNotistCard
                card={card}
                vaultRoot={props.vaultRoot}
                onOpenReference={props.onOpenReference}
                onOpenEditorLink={props.onOpenEditorLink}
              />
            )}
          </For>
        </div>
      </Show>

      <Show when={refs().length > 0}>
        <div class="orca-ref-chips">
          <For each={refs()}>
            {(ref) => (
              <button
                type="button"
                class="orca-ref-chip"
                title={
                  ref.virtualUri ??
                  (ref.line > 1 ? `${ref.relPath}:${ref.line}` : ref.relPath)
                }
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

function WorkingStatusCard(props: {
  botName: string;
  workingSource: "idle" | "local" | "background";
  startedAt: number | null;
  tools: readonly OrcaToolActivity[];
  stageSummary: string | null;
  hasSession: boolean;
  onOpenInOrca: () => void;
}) {
  const [stepsExpanded, setStepsExpanded] = createSignal(false);
  const [nowMs, setNowMs] = createSignal(Date.now());

  onSettled(() => {
    setNowMs(Date.now());
    const id = setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => clearInterval(id);
  });

  const elapsedLabel = createMemo(() => {
    const start = props.startedAt;
    if (!start) return "0s";
    return formatElapsedDuration(nowMs() - start);
  });

  const toolSummaryText = createMemo(() => {
    const list = props.tools;
    if (list.length === 0) return "";
    const running = [...list]
      .reverse()
      .find((t) => t.state.toLowerCase() === "running");
    const latest = running ?? list[list.length - 1]!;
    const countLabel = `${list.length} ${list.length === 1 ? "step" : "steps"}`;
    if (running) {
      return `${countLabel} · running ${running.name}`;
    }
    return `${countLabel} · ${latest.name}`;
  });

  return (
    <div class="orca-msg is-assistant orca-working-msg" role="status">
      <div class="orca-working-card">
        <div class="orca-working-header">
          <span class="orca-working-main">
            <span class="orca-breathing-dot" aria-hidden="true" />
            <span class="orca-working-title">
              {props.workingSource === "background"
                ? `${props.botName} is working in background`
                : `${props.botName} is working`}
            </span>
            <span class="orca-working-timer">{elapsedLabel()}</span>
          </span>
          <Show when={props.hasSession}>
            <button
              type="button"
              class="orca-status-link"
              onClick={props.onOpenInOrca}
            >
              Open in Orca
            </button>
          </Show>
        </div>

        <Show when={props.stageSummary}>
          {(stage) => (
            <div class="orca-working-stage" title={stage()}>
              {stage()}
            </div>
          )}
        </Show>

        <Show when={props.tools.length > 0}>
          <div class="orca-steps-box">
            <button
              type="button"
              class="orca-steps-toggle"
              aria-expanded={stepsExpanded() ? "true" : "false"}
              onClick={() => setStepsExpanded((prev) => !prev)}
            >
              <Show
                when={stepsExpanded()}
                fallback={<ChevronRightIcon size={11} />}
              >
                <ChevronDownIcon size={11} />
              </Show>
              <span class="orca-steps-summary">{toolSummaryText()}</span>
            </button>

            <Show when={stepsExpanded()}>
              <div class="orca-steps-list">
                <For each={props.tools}>
                  {(step) => {
                    const isRunning = () =>
                      step.state.toLowerCase() === "running";
                    const isError = () =>
                      step.state.toLowerCase() === "error" ||
                      step.state.toLowerCase() === "failed";
                    return (
                      <div class="orca-step-row">
                        <span
                          class={{
                            "orca-step-state": true,
                            "is-running": isRunning(),
                            "is-error": isError(),
                            "is-done": !isRunning() && !isError(),
                          }}
                          title={step.state}
                        />
                        <span class="orca-step-name">{step.name}</span>
                        <Show when={step.detail}>
                          {(detail) => (
                            <span class="orca-step-detail" title={detail()}>
                              {detail()}
                            </span>
                          )}
                        </Show>
                      </div>
                    );
                  }}
                </For>
              </div>
            </Show>
          </div>
        </Show>
      </div>
    </div>
  );
}

function PinnedChatAddPopover(props: {
  open: boolean;
  chats: readonly OrcaAllBotChatItem[];
  bots: readonly OrcaBotSummary[];
  defaultBot: string;
  pinnedKeys: ReadonlySet<string>;
  activeKey: string | null;
  loading: boolean;
  canCreate: boolean;
  onPin: (chat: OrcaAllBotChatItem) => void;
  onUnpin: (botName: string, sessionId: string) => void;
  onSelectPinned: (botName: string, sessionId: string) => void;
  onCreateNew: (botName: string, title?: string) => void;
  onClose: () => void;
}) {
  const [query, setQuery] = createSignal("");
  const [filterBot, setFilterBot] = createSignal<string | null>(null);
  const [highlightIdx, setHighlightIdx] = createSignal(0);
  const [manualBot, setManualBot] = createSignal(props.defaultBot);
  const [newTitle, setNewTitle] = createSignal("");
  const [creating, setCreating] = createSignal(false);
  let searchEl: HTMLInputElement | undefined;

  const botNames = createMemo(() =>
    buildBotFilterOptions(props.bots, props.chats),
  );

  const filteredChats = createMemo(() =>
    filterAndSortAllBotChats(props.chats, query(), filterBot()),
  );

  const targetCreateBot = createMemo(() =>
    resolveCreateTargetBot({
      filterBot: filterBot(),
      manualBot: manualBot(),
      availableBots: botNames(),
      defaultBot: props.defaultBot,
    }),
  );

  createEffect(
    () => props.open,
    (isOpen) => {
      if (!isOpen) {
        setQuery("");
        setFilterBot(null);
        setNewTitle("");
        setHighlightIdx(0);
        return;
      }
      setFilterBot(null);
      setManualBot(
        resolveCreateTargetBot({
          filterBot: null,
          manualBot: props.defaultBot,
          availableBots: botNames(),
          defaultBot: props.defaultBot,
        }),
      );
      setHighlightIdx(0);
      queueMicrotask(() => {
        searchEl?.focus();
      });
    },
  );

  createEffect(
    () => filteredChats().length,
    (len) => {
      if (highlightIdx() >= len) {
        setHighlightIdx(Math.max(0, len - 1));
      }
    },
  );

  const handleCreate = () => {
    if (!props.canCreate || creating()) return;
    setCreating(true);
    try {
      const title = newTitle().trim() || undefined;
      props.onCreateNew(targetCreateBot(), title);
      props.onClose();
    } finally {
      setCreating(false);
    }
  };

  const handleSearchKeyDown = (e: KeyboardEvent) => {
    const list = filteredChats();
    if (e.key === "ArrowDown") {
      e.preventDefault();
      if (list.length > 0) {
        setHighlightIdx((idx) => (idx + 1) % list.length);
      }
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      if (list.length > 0) {
        setHighlightIdx((idx) => (idx - 1 + list.length) % list.length);
      }
    } else if (e.key === "Enter") {
      e.preventDefault();
      const target = list[highlightIdx()];
      if (target) {
        const key = `${target.botName}\0${target.sessionId}`;
        if (props.pinnedKeys.has(key)) {
          props.onSelectPinned(target.botName, target.sessionId);
        } else {
          props.onPin(target);
        }
        props.onClose();
      }
    }
  };

  const emptyListText = () => {
    if (props.loading) return "正在拉取全部 Bot 会话…";
    const activeBot = filterBot();
    const hasQuery = query().trim().length > 0;
    if (activeBot) {
      return hasQuery
        ? `${activeBot} 没有匹配的会话`
        : `${activeBot} 暂无已有会话，可在下方新建`;
    }
    return hasQuery ? "没有匹配的会话" : "暂无可添加的会话";
  };

  return (
    <Show when={props.open}>
      <div
        class="orca-chat-popover orca-add-popover"
        role="dialog"
        aria-label="添加会话到此 Vault"
      >
        <div class="orca-chat-search-row">
          <SearchIcon size={12} />
          <input
            ref={(el) => {
              searchEl = el;
            }}
            type="text"
            class="orca-chat-search-input"
            placeholder="搜索会话…"
            value={query()}
            onInput={(e) => {
              setQuery(e.currentTarget.value);
              setHighlightIdx(0);
            }}
            onKeyDown={handleSearchKeyDown}
          />
        </div>

        <Show when={botNames().length > 0}>
          <div
            class="orca-bot-filter-bar"
            role="group"
            aria-label="按 Bot 筛选"
          >
            <button
              type="button"
              class={{
                "orca-bot-filter-pill": true,
                "is-active": filterBot() === null,
              }}
              aria-pressed={filterBot() === null ? "true" : "false"}
              onClick={(e) => {
                setFilterBot(null);
                setHighlightIdx(0);
                e.currentTarget.scrollIntoView({
                  block: "nearest",
                  inline: "nearest",
                });
              }}
            >
              全部
            </button>
            <For each={botNames()}>
              {(name) => (
                <button
                  type="button"
                  class={{
                    "orca-bot-filter-pill": true,
                    "is-active": filterBot() === name,
                  }}
                  aria-pressed={filterBot() === name ? "true" : "false"}
                  onClick={(e) => {
                    setFilterBot(name);
                    setHighlightIdx(0);
                    e.currentTarget.scrollIntoView({
                      block: "nearest",
                      inline: "nearest",
                    });
                  }}
                >
                  {name}
                </button>
              )}
            </For>
          </div>
        </Show>

        <div class="orca-chat-list" role="listbox">
          <Show
            when={filteredChats().length > 0}
            fallback={<div class="orca-chat-empty">{emptyListText()}</div>}
          >
            <For each={filteredChats()}>
              {(chat, idx) => {
                const key = () => `${chat.botName}\0${chat.sessionId}`;
                const isPinned = () => props.pinnedKeys.has(key());
                const isActive = () => key() === props.activeKey;
                const preview = createMemo(() =>
                  stripProtocolFromPreview(chat.lastSaid || chat.lastAsked),
                );
                const timeLabel = createMemo(() =>
                  formatRelativeTime(chat.updatedAt),
                );

                return (
                  <div
                    role="option"
                    aria-selected={isActive() ? "true" : "false"}
                    class={{
                      "orca-chat-option": true,
                      "is-selected": isActive(),
                      "is-highlighted": idx() === highlightIdx(),
                    }}
                    onMouseEnter={() => setHighlightIdx(idx())}
                    onClick={() => {
                      if (isPinned()) {
                        props.onSelectPinned(chat.botName, chat.sessionId);
                      } else {
                        props.onPin(chat);
                      }
                      props.onClose();
                    }}
                  >
                    <div class="orca-chat-option-top">
                      <span
                        class="orca-picker-label"
                        title={`${chat.botName} / ${chat.title}`}
                      >
                        <Show when={chat.isWorking}>
                          <span class="orca-toolbar-pulse" aria-hidden="true" />
                        </Show>
                        <Show when={filterBot() === null}>
                          <span class="orca-picker-bot">{chat.botName}</span>
                          <span class="orca-pin-sep">/</span>
                        </Show>
                        <span class="orca-chat-option-title">{chat.title}</span>
                      </span>
                      <span class="orca-chat-option-meta">
                        <Show when={chat.isHome}>
                          <span class="orca-chat-pill">Home</span>
                        </Show>
                        <Show when={timeLabel()}>
                          {(t) => <span class="orca-chat-time">{t()}</span>}
                        </Show>
                        <Show
                          when={isPinned()}
                          fallback={<span class="orca-picker-add-hint">+</span>}
                        >
                          <button
                            type="button"
                            class="orca-picker-pinned-btn"
                            title="从此 Vault 移出固定"
                            onClick={(e) => {
                              e.stopPropagation();
                              props.onUnpin(chat.botName, chat.sessionId);
                            }}
                          >
                            <CheckIcon size={10} />
                            <span>已固定</span>
                          </button>
                        </Show>
                      </span>
                    </div>
                    <Show when={preview()}>
                      {(p) => <div class="orca-chat-option-preview">{p()}</div>}
                    </Show>
                  </div>
                );
              }}
            </For>
          </Show>
        </div>

        <Show when={props.canCreate}>
          <div
            class={{
              "orca-add-footer": true,
              "has-bot-select": filterBot() === null,
            }}
          >
            <Show when={filterBot() === null}>
              <select
                class="orca-select orca-add-new-bot"
                aria-label="选择新建会话的 Bot"
                value={targetCreateBot()}
                onChange={(e) => setManualBot(e.currentTarget.value)}
              >
                <For each={botNames()}>
                  {(name) => <option value={name}>{name}</option>}
                </For>
              </select>
            </Show>
            <input
              type="text"
              class="orca-add-new-title"
              placeholder={
                filterBot()
                  ? `新建 ${targetCreateBot()} 会话（可选）`
                  : "新建会话标题（可选）"
              }
              title={
                filterBot()
                  ? `新建 ${targetCreateBot()} 会话（标题可选）`
                  : "新建会话标题（可选）"
              }
              value={newTitle()}
              onInput={(e) => setNewTitle(e.currentTarget.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  handleCreate();
                }
              }}
            />
            <button
              type="button"
              class="orca-add-new-btn"
              disabled={creating()}
              onClick={handleCreate}
            >
              <PlusIcon size={11} />
              <span>新建</span>
            </button>
          </div>
        </Show>
      </div>
    </Show>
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
  const [dragOverComposer, setDragOverComposer] = createSignal(false);
  const [addPickerOpen, setAddPickerOpen] = createSignal(false);
  const [pinsCollapsed, setPinsCollapsed] = createSignal(false);
  const [preferredComposerHeight, setPreferredComposerHeight] =
    createSignal<number>(loadSavedComposerHeight());
  const [composerBounds, setComposerBounds] =
    createSignal<ComposerResizeBoundsInput>({
      panelHeight: 0,
      reservedChromeHeight: 0,
    });
  const [resizingComposer, setResizingComposer] = createSignal(false);
  const [lightboxImage, setLightboxImage] = createSignal<{
    src: string;
    alt: string;
  } | null>(null);
  let dragDepth = 0;
  let viewEl: HTMLDivElement | undefined;
  let pinsBarEl: HTMLDivElement | undefined;
  let messagesEl: HTMLDivElement | undefined;
  let composerEl: HTMLDivElement | undefined;
  let textareaEl: HTMLTextAreaElement | undefined;
  let stickToBottom = true;
  let isImeComposing = false;
  let compositionEndTimer: ReturnType<typeof setTimeout> | null = null;
  let activeResizeDrag: {
    pointerId: number;
    handleEl: HTMLElement;
    startClientY: number;
    startHeight: number;
    bounds: ComposerResizeBoundsInput;
    keepBottom: boolean;
    onMove: (ev: PointerEvent) => void;
    onEnd: (ev: PointerEvent) => void;
  } | null = null;

  const effectiveComposerHeight = createMemo(() =>
    clampComposerHeight(preferredComposerHeight(), composerBounds()),
  );

  const maxComposerHeight = createMemo(() =>
    computeComposerMaxHeight(composerBounds()),
  );

  const measureComposerBounds = (): ComposerResizeBoundsInput => {
    const panelHeight = viewEl?.clientHeight ?? 0;
    if (panelHeight <= 0) {
      return { panelHeight: 0, reservedChromeHeight: 0 };
    }
    const topChromeHeight = messagesEl ? Math.max(0, messagesEl.offsetTop) : 0;
    const composerChromeHeight =
      composerEl && textareaEl
        ? Math.max(0, composerEl.offsetHeight - textareaEl.offsetHeight)
        : 0;
    return {
      panelHeight,
      reservedChromeHeight: topChromeHeight + composerChromeHeight,
    };
  };

  const syncComposerBounds = () => {
    const next = measureComposerBounds();
    if (next.panelHeight <= 0) return;
    setComposerBounds((prev) =>
      prev.panelHeight === next.panelHeight &&
      prev.reservedChromeHeight === next.reservedChromeHeight
        ? prev
        : next,
    );
  };

  const finishComposerResizeDrag = (persist: boolean) => {
    const drag = activeResizeDrag;
    if (!drag) return;
    activeResizeDrag = null;
    window.removeEventListener("pointermove", drag.onMove);
    window.removeEventListener("pointerup", drag.onEnd);
    window.removeEventListener("pointercancel", drag.onEnd);
    try {
      if (drag.handleEl.hasPointerCapture?.(drag.pointerId)) {
        drag.handleEl.releasePointerCapture(drag.pointerId);
      }
    } catch {
      // Ignore synthetic pointer events without active capture
    }
    setResizingComposer(false);
    if (persist) {
      saveComposerHeight(effectiveComposerHeight());
    }
  };

  const handleComposerResizePointerDown = (e: PointerEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    finishComposerResizeDrag(false);

    const handleEl = e.currentTarget as HTMLElement;
    const bounds = measureComposerBounds();
    if (bounds.panelHeight > 0) {
      setComposerBounds(bounds);
    }
    const startHeight = textareaEl
      ? Math.round(textareaEl.getBoundingClientRect().height)
      : effectiveComposerHeight();
    const keepBottom = messagesEl ? isNearBottom(messagesEl) : stickToBottom;

    const onMove = (moveEvent: PointerEvent) => {
      if (
        !activeResizeDrag ||
        moveEvent.pointerId !== activeResizeDrag.pointerId
      ) {
        return;
      }
      moveEvent.preventDefault();
      const nextHeight = computeDraggedComposerHeight({
        startHeight: activeResizeDrag.startHeight,
        startClientY: activeResizeDrag.startClientY,
        currentClientY: moveEvent.clientY,
        bounds: activeResizeDrag.bounds,
      });
      setPreferredComposerHeight(nextHeight);
      if (activeResizeDrag.keepBottom && messagesEl) {
        messagesEl.scrollTop = messagesEl.scrollHeight;
      }
    };

    const onEnd = (endEvent: PointerEvent) => {
      if (
        !activeResizeDrag ||
        endEvent.pointerId !== activeResizeDrag.pointerId
      ) {
        return;
      }
      finishComposerResizeDrag(true);
    };

    activeResizeDrag = {
      pointerId: e.pointerId,
      handleEl,
      startClientY: e.clientY,
      startHeight,
      bounds: bounds.panelHeight > 0 ? bounds : composerBounds(),
      keepBottom,
      onMove,
      onEnd,
    };

    setResizingComposer(true);
    try {
      handleEl.setPointerCapture?.(e.pointerId);
    } catch {
      // Fallback to window pointer listeners when capture is unavailable
    }
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onEnd);
    window.addEventListener("pointercancel", onEnd);
  };

  const handleComposerResizeLostCapture = (e: PointerEvent) => {
    if (activeResizeDrag && e.pointerId === activeResizeDrag.pointerId) {
      finishComposerResizeDrag(true);
    }
  };

  const handleComposerResizeReset = () => {
    finishComposerResizeDrag(false);
    setPreferredComposerHeight(DEFAULT_COMPOSER_HEIGHT);
    clearSavedComposerHeight();
    if (stickToBottom) {
      scrollToBottom();
    }
  };

  const handleComposerResizeKeyDown = (e: KeyboardEvent) => {
    const step = e.shiftKey ? 32 : 16;
    if (e.key === "ArrowUp") {
      e.preventDefault();
      syncComposerBounds();
      const next = clampComposerHeight(
        effectiveComposerHeight() + step,
        composerBounds(),
      );
      setPreferredComposerHeight(next);
      saveComposerHeight(next);
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      syncComposerBounds();
      const next = clampComposerHeight(
        effectiveComposerHeight() - step,
        composerBounds(),
      );
      setPreferredComposerHeight(next);
      saveComposerHeight(next);
    } else if (e.key === "Home" || e.key === "Enter") {
      e.preventDefault();
      handleComposerResizeReset();
    }
  };

  const scrollToBottom = () => {
    queueMicrotask(() => {
      if (messagesEl) {
        messagesEl.scrollTop = messagesEl.scrollHeight;
      }
    });
  };

  onSettled(() => {
    controller.setVaultRoot(props.workspace.rootPath());
    controller.ensureInitialized();
    controller.setPageVisible(document.visibilityState !== "hidden");
    controller.setViewActive(true);

    const handleWindowFocus = () => {
      controller.notifyWindowFocus();
    };
    const handleVisibilityChange = () => {
      controller.setPageVisible(document.visibilityState !== "hidden");
    };
    const handleGlobalKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (lightboxImage()) setLightboxImage(null);
        else if (addPickerOpen()) setAddPickerOpen(false);
      }
    };
    const handleGlobalMouseDown = (e: MouseEvent) => {
      if (
        addPickerOpen() &&
        pinsBarEl &&
        !pinsBarEl.contains(e.target as Node)
      ) {
        setAddPickerOpen(false);
      }
    };

    window.addEventListener("focus", handleWindowFocus);
    window.addEventListener("resize", syncComposerBounds);
    document.addEventListener("visibilitychange", handleVisibilityChange);
    document.addEventListener("keydown", handleGlobalKeyDown);
    document.addEventListener("mousedown", handleGlobalMouseDown);

    return () => {
      finishComposerResizeDrag(false);
      if (compositionEndTimer !== null) {
        clearTimeout(compositionEndTimer);
        compositionEndTimer = null;
      }
      window.removeEventListener("focus", handleWindowFocus);
      window.removeEventListener("resize", syncComposerBounds);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      document.removeEventListener("keydown", handleGlobalKeyDown);
      document.removeEventListener("mousedown", handleGlobalMouseDown);
      controller.setViewActive(false);
    };
  });

  const connectionState = () => controller.connectionState();
  const isRunning = () => connectionState() === "ready";

  createEffect(
    () => isRunning(),
    (running) => {
      if (!running) return;
      let ro: ResizeObserver | null = null;
      let rafId = requestAnimationFrame(() => {
        rafId = 0;
        syncComposerBounds();
        if (typeof ResizeObserver === "undefined") return;
        ro = new ResizeObserver(() => {
          syncComposerBounds();
        });
        if (viewEl) ro.observe(viewEl);
        if (pinsBarEl) ro.observe(pinsBarEl);
        if (composerEl) ro.observe(composerEl);
      });
      return () => {
        if (rafId) cancelAnimationFrame(rafId);
        ro?.disconnect();
      };
    },
  );

  createEffect(
    () => ({
      attachments: controller.attachments().length,
      chips: controller.chips().length,
      workers: controller.activeChatWorkers().active.length,
      recentWorkers: controller.activeChatWorkers().recent.length,
      error: Boolean(controller.error()),
      notice: Boolean(controller.mcpNotice()),
      pinsCollapsed: pinsCollapsed(),
    }),
    () => {
      queueMicrotask(() => {
        syncComposerBounds();
      });
    },
    { defer: true },
  );

  createEffect(
    () => props.workspace.rootPath(),
    (root) => {
      controller.setVaultRoot(root);
    },
    { defer: true },
  );

  const dirtyDocPaths = createMemo<ReadonlySet<string>>(
    () => {
      const next = new Set<string>();
      for (const doc of props.workspace.documents) {
        if (isDocDirty(doc)) {
          next.add(getDocPath(doc));
        }
      }
      return next;
    },
    { equals: sameStringSet },
  );

  // Keep every Orca context chip (auto-synced, explicitly attached, and pinned —
  // including background tabs) strictly synchronized with live workspace dirty state.
  createEffect(
    () => dirtyDocPaths(),
    (dirtyPaths) => {
      controller.syncDirtyPaths(dirtyPaths);
    },
  );

  // Non-focus-stealing live sync of active editor file and selection
  createEffect(
    () => {
      const snap = activeEditorSnapshot();
      const activeDoc = props.tabs.activeDoc();
      const dirtyPaths = dirtyDocPaths();
      if (snap && snap.relPath && (!activeDoc || snap.docId === activeDoc.id)) {
        const liveDirty = !snap.virtualUri && dirtyPaths.has(snap.relPath);
        return snap.dirty === liveDirty ? snap : { ...snap, dirty: liveDirty };
      }
      if (!activeDoc) return null;
      const relPath = getDocPath(activeDoc);
      const fallbackSnap: ActiveEditorSnapshot = {
        docId: activeDoc.id,
        relPath,
        virtualUri: activeDoc.virtualUri ?? null,
        language: null,
        dirty: !activeDoc.virtualUri && dirtyPaths.has(relPath),
        readOnly: Boolean(activeDoc.readOnly || activeDoc.virtualUri),
        cursor: null,
        selections: [],
        totalLines: 0,
        updatedAt: 0,
      };
      return fallbackSnap;
    },
    (snap) => {
      controller.syncFromActiveEditor(snap);
    },
  );

  createEffect(
    () => controller.activeSessionId(),
    () => {
      stickToBottom = true;
      scrollToBottom();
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
    () => {
      const msgs = controller.messages();
      const last = msgs[msgs.length - 1];
      return {
        count: msgs.length,
        lastKey: last ? `${last.id}:${last.text.length}` : "",
        working: controller.working(),
        toolsCount: controller.activeTools().length,
        stage: controller.stageSummary() ?? "",
      };
    },
    () => {
      if (stickToBottom) {
        scrollToBottom();
      }
    },
  );

  const botOptions = createMemo(() => {
    const seen = new Set<string>();
    const list: OrcaBotSummary[] = [];
    for (const bot of controller.status()?.bots ?? []) {
      if (bot.name && !seen.has(bot.name)) {
        seen.add(bot.name);
        list.push(bot);
      }
    }
    for (const pin of controller.pinnedChats()) {
      if (pin.botName && !seen.has(pin.botName)) {
        seen.add(pin.botName);
        list.push({ name: pin.botName });
      }
    }
    if (list.length > 0) return list;
    return [{ name: controller.selectedBot() }];
  });

  const pinnedKeys = createMemo(
    () =>
      new Set(
        controller.pinnedChats().map((p) => `${p.botName}\0${p.sessionId}`),
      ),
  );

  const activePinKey = createMemo(() => {
    const sid = controller.activeSessionId();
    return sid ? `${controller.selectedBot()}\0${sid}` : null;
  });

  const openAddPicker = () => {
    if (!isRunning()) return;
    setAddPickerOpen(true);
    void controller.refreshAllBotChats();
  };

  const toggleAddPicker = () => {
    if (!isRunning()) return;
    if (addPickerOpen()) {
      setAddPickerOpen(false);
      return;
    }
    openAddPicker();
  };

  const resolvedCards = createMemo(() =>
    resolveMessageRenderCards({
      messages: controller.messages(),
      trailingCardSlots: controller.trailingCardSlots(),
      cards: controller.cards(),
      sessionId: controller.activeSessionId(),
      vaultRoot: props.workspace.rootPath(),
      limited: controller.sessionLimited(),
      liveCardIds: controller.liveCardIds(),
    }),
  );

  const canSend = () =>
    Boolean(controller.draft().trim()) || controller.attachments().length > 0;

  const autoFileDeduped = createMemo(() =>
    controller.isAutoFileChipDeduped(props.workspace.activeScopePath()),
  );

  const handleOpenReference = (ref: ParsedSourceReference) => {
    const lineZero = Math.max(0, ref.line - 1);
    const charZero = Math.max(0, ref.character - 1);
    if (ref.virtualUri) {
      props.tabs.openVirtualLocation(ref.virtualUri, lineZero, charZero);
      return;
    }
    if (!ref.relPath) return;

    const activeDoc = props.tabs.activeDoc();
    const candidates = resolveWorkspacePathCandidates(ref.relPath, {
      activeScopePath: props.workspace.activeScopePath(),
      activeDocRelPath:
        activeDoc && !activeDoc.virtualUri ? getDocPath(activeDoc) : null,
      scopePaths: props.workspace
        .scopes()
        .map((s) => s.path)
        .filter(Boolean),
      loadedDocPaths: props.workspace.documents
        .filter((d) => !d.virtualUri)
        .map((d) => getDocPath(d)),
    });

    void (async () => {
      for (const candidate of candidates) {
        const doc = await props.workspace.ensureDocumentByPath(candidate);
        if (doc) {
          props.tabs.openLocation(getDocPath(doc), lineZero, charZero);
          return;
        }
      }
      props.tabs.openLocation(ref.relPath!, lineZero, charZero);
    })();
  };

  const handleOpenEditorLink = (target: string): Promise<boolean> => {
    return openEditorLink({
      target,
      docPath: "",
      workspace: props.workspace,
      openLocation: (relPath, line, character) => {
        props.tabs.openLocation(relPath, line, character);
      },
    });
  };

  const handleAttachCurrentContext = () => {
    const root = props.workspace.rootPath();
    const snap = activeEditorSnapshot();
    const activeDoc = props.tabs.activeDoc();
    if (snap && snap.relPath && (!activeDoc || snap.docId === activeDoc.id)) {
      const liveDirty = !snap.virtualUri && dirtyDocPaths().has(snap.relPath);
      const freshSnap =
        snap.dirty === liveDirty ? snap : { ...snap, dirty: liveDirty };
      const diag = buildDiagnosticsChipForActiveDoc(
        root,
        freshSnap.relPath,
        freshSnap.cursor?.line,
      );
      controller.attachFromEditor(freshSnap, diag);
      return;
    }
    if (activeDoc) {
      const relPath = getDocPath(activeDoc);
      const diag = buildDiagnosticsChipForActiveDoc(root, relPath);
      controller.attachFromEditor(
        {
          docId: activeDoc.id,
          relPath,
          virtualUri: activeDoc.virtualUri ?? null,
          language: null,
          dirty: isDocDirty(activeDoc),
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

  const ingestImageFiles = async (files: readonly File[]) => {
    for (const file of files) {
      if (!isSupportedImageFile(file)) continue;
      const buf = await file.arrayBuffer();
      await controller.addImageAttachment({
        mime: file.type,
        name: file.name,
        bytes: new Uint8Array(buf),
      });
    }
  };

  const handlePaste = (e: ClipboardEvent) => {
    const clipboard = e.clipboardData;
    if (!clipboard) return;
    const imageFiles: File[] = [];
    if (clipboard.items) {
      for (const item of Array.from(clipboard.items)) {
        if (item.kind === "file" && item.type.startsWith("image/")) {
          const f = item.getAsFile();
          if (f && isSupportedImageFile(f)) {
            imageFiles.push(f);
          }
        }
      }
    }
    if (imageFiles.length === 0 && clipboard.files) {
      for (const f of Array.from(clipboard.files)) {
        if (isSupportedImageFile(f)) {
          imageFiles.push(f);
        }
      }
    }
    if (imageFiles.length === 0) return;

    const plainText = clipboard.getData("text/plain");
    if (!plainText) {
      e.preventDefault();
    }
    void ingestImageFiles(imageFiles);
  };

  const handleComposerDragEnter = (e: DragEvent) => {
    if (!e.dataTransfer?.types.includes("Files")) return;
    e.preventDefault();
    dragDepth += 1;
    setDragOverComposer(true);
  };

  const handleComposerDragOver = (e: DragEvent) => {
    if (!e.dataTransfer?.types.includes("Files")) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
  };

  const handleComposerDragLeave = (e: DragEvent) => {
    if (!e.dataTransfer?.types.includes("Files")) return;
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) {
      setDragOverComposer(false);
    }
  };

  const handleComposerDrop = (e: DragEvent) => {
    if (!e.dataTransfer?.files || e.dataTransfer.files.length === 0) return;
    e.preventDefault();
    e.stopPropagation();
    dragDepth = 0;
    setDragOverComposer(false);
    const imageFiles = Array.from(e.dataTransfer.files).filter(
      isSupportedImageFile,
    );
    if (imageFiles.length > 0) {
      void ingestImageFiles(imageFiles);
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
    if (!canSend() || controller.sending()) return;
    stickToBottom = true;
    void controller.sendMessage({
      now,
      activeScope: props.workspace.activeScopePath(),
    });
  };

  const handleCompositionStart = () => {
    if (compositionEndTimer !== null) {
      clearTimeout(compositionEndTimer);
      compositionEndTimer = null;
    }
    isImeComposing = true;
  };

  const handleCompositionEnd = () => {
    if (compositionEndTimer !== null) {
      clearTimeout(compositionEndTimer);
    }
    compositionEndTimer = setTimeout(() => {
      compositionEndTimer = null;
      isImeComposing = false;
    }, 0);
  };

  const handleKeyDown = (e: KeyboardEvent) => {
    if (shouldSendOnComposerKeyDown(e, isImeComposing)) {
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

  const chipTooltip = (chip: OrcaContextChip): string => {
    if (chip.pinned) {
      return `${chip.label} (pinned across turns)`;
    }
    if (chip.kind === "file" && chip.autoSynced) {
      return autoFileDeduped()
        ? `${chip.label} (already shared in this chat — won't repeat unless changed)`
        : `${chip.label} (following active editor file)`;
    }
    if (chip.kind === "selection") {
      return `${chip.label} (one-shot — clears automatically after send)`;
    }
    return `${chip.label} (clears after send unless pinned)`;
  };

  return (
    <div
      ref={(el) => {
        viewEl = el;
      }}
      class={{
        "orca-view": true,
        "is-resizing-composer": resizingComposer(),
      }}
    >
      <div
        ref={(el) => {
          pinsBarEl = el;
        }}
        class="orca-pins-bar"
      >
        <div class="orca-pins-header">
          <button
            type="button"
            class="orca-pins-toggle"
            aria-expanded={pinsCollapsed() ? "false" : "true"}
            title={
              pinsCollapsed() ? "Expand pinned chats" : "Collapse pinned chats"
            }
            onClick={() => setPinsCollapsed((v) => !v)}
          >
            <span class="orca-pins-toggle-icon">
              <Show
                when={!pinsCollapsed()}
                fallback={<ChevronRightIcon size={11} />}
              >
                <ChevronDownIcon size={11} />
              </Show>
            </span>
            <span class="orca-pins-title">Chats</span>
            <Show
              when={
                pinsCollapsed() &&
                controller.activeSessionId() &&
                controller.activeChatTitle()
              }
            >
              <span class="orca-pins-collapsed-badge">
                {controller.selectedBot()} / {controller.activeChatTitle()}
              </span>
            </Show>
          </button>

          <div class="orca-pins-actions">
            <button
              type="button"
              class={{
                "orca-icon-btn": true,
                "is-open": addPickerOpen(),
              }}
              title="添加会话到此 Vault"
              aria-label="添加会话到此 Vault"
              aria-haspopup="dialog"
              aria-expanded={addPickerOpen() ? "true" : "false"}
              disabled={!isRunning()}
              onClick={toggleAddPicker}
            >
              <PlusIcon size={14} />
            </button>

            <button
              type="button"
              class={{
                "orca-icon-btn": true,
                "is-refreshing": controller.refreshing(),
              }}
              title="Refresh conversation"
              aria-label="Refresh conversation"
              disabled={controller.checkingStatus() || controller.refreshing()}
              onClick={() => void controller.refreshActiveSession()}
            >
              <ResetIcon size={13} />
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
              title="Open in Orca"
              aria-label="Open in Orca"
              disabled={!isRunning() || !controller.activeSessionId()}
              onClick={() => void controller.openInOrca()}
            >
              <ExternalLinkIcon size={13} />
            </button>
          </div>
        </div>

        <Show when={!pinsCollapsed() && controller.pinnedChats().length > 0}>
          <div
            class="orca-pins-list"
            role="tablist"
            aria-label="Pinned conversations"
          >
            <For each={controller.pinnedChats()}>
              {(pin) => {
                const isActive = () =>
                  pin.botName === controller.selectedBot() &&
                  pin.sessionId === controller.activeSessionId();
                const title = () => controller.getPinnedChatTitle(pin);
                const isWorking = () => controller.isPinnedChatWorking(pin);
                return (
                  <div
                    role="tab"
                    tabindex={0}
                    aria-selected={isActive() ? "true" : "false"}
                    class={{
                      "orca-pin-pill": true,
                      "is-active": isActive(),
                      "is-working": isWorking(),
                    }}
                    title={`${pin.botName} / ${title()}`}
                    onClick={() =>
                      void controller.selectPinnedChat(
                        pin.botName,
                        pin.sessionId,
                      )
                    }
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        void controller.selectPinnedChat(
                          pin.botName,
                          pin.sessionId,
                        );
                      }
                    }}
                  >
                    <Show when={isWorking()}>
                      <span class="orca-pin-pulse" aria-hidden="true" />
                    </Show>
                    <span class="orca-pin-bot">{pin.botName}</span>
                    <span class="orca-pin-sep">/</span>
                    <span class="orca-pin-title">{title()}</span>
                    <button
                      type="button"
                      class="orca-pin-remove"
                      title="从此 Vault 移出"
                      aria-label={`移出 ${pin.botName} / ${title()}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        void controller.unpinChat(pin.botName, pin.sessionId);
                      }}
                    >
                      ×
                    </button>
                  </div>
                );
              }}
            </For>
          </div>
        </Show>

        <PinnedChatAddPopover
          open={addPickerOpen()}
          chats={controller.allBotChats()}
          bots={botOptions()}
          defaultBot={controller.selectedBot()}
          pinnedKeys={pinnedKeys()}
          activeKey={activePinKey()}
          loading={controller.loadingAllBotChats()}
          canCreate={Boolean(props.workspace.rootPath())}
          onPin={(chat) =>
            void controller.pinChat({
              botName: chat.botName,
              sessionId: chat.sessionId,
              title: chat.title,
              activate: true,
            })
          }
          onUnpin={(botName, sessionId) =>
            void controller.unpinChat(botName, sessionId)
          }
          onSelectPinned={(botName, sessionId) =>
            void controller.selectPinnedChat(botName, sessionId)
          }
          onCreateNew={(botName, title) =>
            void controller.createAndPinSession(botName, title)
          }
          onClose={() => setAddPickerOpen(false)}
        />
      </div>

      <Show when={controller.error()}>
        {(err) => (
          <div class="orca-banner is-error" role="alert" title={err()}>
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
            <button
              type="button"
              class="orca-banner-close"
              title="Dismiss error"
              aria-label="Dismiss error"
              onClick={() => controller.dismissError()}
            >
              ×
            </button>
          </div>
        )}
      </Show>

      <Show when={!controller.error() && controller.mcpNotice()}>
        {(notice) => (
          <div class="orca-banner" role="status">
            <span class="orca-banner-text" title={notice()}>
              {notice()}
            </span>
            <button
              type="button"
              class="orca-banner-close"
              title="Dismiss"
              aria-label="Dismiss notice"
              onClick={() => controller.dismissMcpNotice()}
            >
              ×
            </button>
          </div>
        )}
      </Show>

      <Show
        when={isRunning()}
        fallback={
          <div
            class={{
              "orca-offline-card": true,
              "is-connecting": connectionState() === "connecting",
            }}
            data-orca-connection-state={connectionState()}
          >
            <p class="orca-offline-title">
              {connectionState() === "connecting"
                ? "Connecting to Orca…"
                : connectionState() === "cli_missing"
                  ? "Orca CLI not found"
                  : connectionState() === "error"
                    ? "Unable to connect to Orca"
                    : "Orca is not running"}
            </p>
            <Show when={connectionState() !== "connecting"}>
              <p class="orca-offline-desc">
                {connectionState() === "cli_missing"
                  ? "Install Orca and add `orca-ide` or `orca` to PATH."
                  : connectionState() === "error"
                    ? controller.status()?.error ||
                      "Orca CLI probe failed. Check Orca status and retry."
                    : "Start Orca to chat with your bots. Celestite will reconnect automatically when you return."}
              </p>
              <div class="orca-offline-actions">
                <button
                  type="button"
                  class="orca-btn"
                  disabled={controller.checkingStatus()}
                  onClick={() => void controller.refreshStatus()}
                >
                  Retry
                </button>
              </div>
            </Show>
          </div>
        }
      >
        <div
          ref={(el) => {
            messagesEl = el;
          }}
          class="orca-messages"
          onScroll={(e) => {
            stickToBottom = isNearBottom(e.currentTarget);
          }}
        >
          <Show
            when={controller.messages().length > 0 || controller.working()}
            fallback={
              <Show
                when={
                  controller.pinnedChats().length === 0 &&
                  !controller.activeSessionId() &&
                  !controller.loadingChats()
                }
                fallback={
                  <div class="orca-empty">
                    <div class="orca-empty-title">
                      {controller.loadingMessages() || controller.loadingChats()
                        ? "Loading history…"
                        : `Chat with ${controller.selectedBot()}`}
                    </div>
                    <div>
                      Select text in any editor to attach it automatically,
                      paste a screenshot, or ask a question below.
                    </div>
                  </div>
                }
              >
                <div class="orca-empty orca-pins-empty">
                  <div class="orca-empty-title">添加会话到此 Vault</div>
                  <div class="orca-pins-empty-desc">
                    将常用的 Orca Bot 会话固定到顶栏，随时跨 Bot
                    一键切换并共享当前编辑器上下文。
                  </div>
                  <button
                    type="button"
                    class="orca-btn is-primary orca-pins-empty-btn"
                    onClick={openAddPicker}
                  >
                    <PlusIcon size={13} />
                    <span>添加会话</span>
                  </button>
                </div>
              </Show>
            }
          >
            <For each={controller.messages()}>
              {(msg) => (
                <MessageRow
                  message={msg}
                  cards={resolvedCards().cardsByMessageId.get(msg.id) ?? []}
                  botName={controller.selectedBot()}
                  vaultRoot={props.workspace.rootPath()}
                  onOpenReference={handleOpenReference}
                  onOpenEditorLink={handleOpenEditorLink}
                  onPreviewImage={(src, alt) => setLightboxImage({ src, alt })}
                />
              )}
            </For>

            <Show when={resolvedCards().trailingCards.length > 0}>
              <div class="orca-msg is-assistant orca-trailing-cards">
                <div class="orca-notist-cards-stack">
                  <For each={resolvedCards().trailingCards}>
                    {(card) => (
                      <OrcaNotistCard
                        card={card}
                        vaultRoot={props.workspace.rootPath()}
                        onOpenReference={handleOpenReference}
                        onOpenEditorLink={handleOpenEditorLink}
                      />
                    )}
                  </For>
                </div>
              </div>
            </Show>

            <Show when={controller.working()}>
              <WorkingStatusCard
                botName={controller.selectedBot()}
                workingSource={controller.workingSource()}
                startedAt={controller.workingStartedAt()}
                tools={controller.activeTools()}
                stageSummary={controller.stageSummary()}
                hasSession={Boolean(controller.activeSessionId())}
                onOpenInOrca={() => void controller.openInOrca()}
              />
            </Show>
          </Show>
        </div>

        <div
          ref={(el) => {
            composerEl = el;
          }}
          class={{
            "orca-composer": true,
            "is-resizable": true,
            "is-resizing": resizingComposer(),
            "is-drag-over": dragOverComposer(),
          }}
          onDragEnter={handleComposerDragEnter}
          onDragOver={handleComposerDragOver}
          onDragLeave={handleComposerDragLeave}
          onDrop={handleComposerDrop}
        >
          <div
            class="orca-composer-resizer"
            role="separator"
            aria-orientation="horizontal"
            aria-label="Resize message input"
            aria-valuemin={MIN_COMPOSER_HEIGHT}
            aria-valuemax={maxComposerHeight()}
            aria-valuenow={effectiveComposerHeight()}
            tabindex={0}
            title="Drag to resize input · Double-click to reset"
            onPointerDown={handleComposerResizePointerDown}
            onLostPointerCapture={handleComposerResizeLostCapture}
            onDblClick={handleComposerResizeReset}
            onKeyDown={handleComposerResizeKeyDown}
          >
            <span class="orca-composer-resizer-pill" aria-hidden="true" />
          </div>
          <Show when={controller.attachments().length > 0}>
            <div class="orca-attachments-row">
              <For each={controller.attachments()}>
                {(att) => (
                  <div class="orca-attachment-chip" title={att.filename}>
                    <button
                      type="button"
                      class="orca-attachment-thumb-btn"
                      onClick={() =>
                        setLightboxImage({
                          src: att.previewUrl,
                          alt: att.filename,
                        })
                      }
                    >
                      <img
                        class="orca-attachment-thumb"
                        src={att.previewUrl}
                        alt={att.filename}
                      />
                    </button>
                    <button
                      type="button"
                      class="orca-attachment-remove"
                      aria-label={`Remove ${att.filename}`}
                      title="Remove image"
                      onClick={() => controller.removeAttachment(att.id)}
                    >
                      ×
                    </button>
                  </div>
                )}
              </For>
            </div>
          </Show>

          <WorkerStatusStrip
            active={controller.activeChatWorkers().active}
            recent={controller.activeChatWorkers().recent}
          />

          <div class="orca-chips-row">
            <For each={controller.chips()}>
              {(chip) => {
                const isAutoFile = () =>
                  chip.kind === "file" &&
                  Boolean(chip.autoSynced) &&
                  !chip.pinned;
                const isDeduped = () => isAutoFile() && autoFileDeduped();
                return (
                  <span
                    class={{
                      "orca-chip": true,
                      "is-pinned": Boolean(chip.pinned),
                      "is-selection": chip.kind === "selection",
                      "is-auto-file": isAutoFile(),
                      "is-deduped": isDeduped(),
                    }}
                    title={chipTooltip(chip)}
                  >
                    <span class="orca-chip-label">{chip.label}</span>
                    <button
                      type="button"
                      class={{
                        "orca-chip-pin": true,
                        "is-pinned": Boolean(chip.pinned),
                      }}
                      aria-label={
                        chip.pinned
                          ? `Unpin ${chip.label}`
                          : `Pin ${chip.label} across turns`
                      }
                      title={
                        chip.pinned
                          ? "Unpin (return to automatic lifecycle)"
                          : "Pin across turns"
                      }
                      onClick={() => controller.togglePinChip(chip.id)}
                    >
                      <PinIcon size={10} filled={Boolean(chip.pinned)} />
                    </button>
                    <button
                      type="button"
                      class="orca-chip-remove"
                      aria-label={
                        isAutoFile()
                          ? `Stop following ${chip.label}`
                          : `Remove ${chip.label}`
                      }
                      title={
                        isAutoFile() ? "Stop following active file" : "Remove"
                      }
                      onClick={() => controller.removeChip(chip.id)}
                    >
                      ×
                    </button>
                  </span>
                );
              }}
            </For>

            <Show when={!controller.followActiveFile()}>
              <button
                type="button"
                class="orca-chip-add"
                title="Resume following the active editor file"
                onClick={() => controller.setFollowActiveFile(true)}
              >
                Follow file
              </button>
            </Show>

            <button
              type="button"
              class="orca-chip-add"
              title="Attach current editor file, selection, or diagnostics"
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
            style={{ height: `${effectiveComposerHeight()}px` }}
            placeholder={
              controller.working()
                ? `Steer ${controller.selectedBot()} (--now) or queue a follow-up…`
                : `Ask ${controller.selectedBot()}…`
            }
            value={controller.draft()}
            onInput={(e) => controller.setDraft(e.currentTarget.value)}
            onCompositionStart={handleCompositionStart}
            onCompositionEnd={handleCompositionEnd}
            onPaste={handlePaste}
            onKeyDown={handleKeyDown}
          />

          <div class="orca-composer-footer">
            <div class="orca-composer-tools">
              <button
                type="button"
                class="orca-icon-btn orca-attach-img-btn"
                title="Attach image (or paste / drop)"
                aria-label="Attach image"
                onClick={() => void controller.pickImageAttachments()}
              >
                <ImageIcon size={14} />
              </button>
              <span class="orca-composer-hint">
                Enter to send · Paste image
              </span>
            </div>
            <div class="orca-composer-actions">
              <Show
                when={controller.working()}
                fallback={
                  <button
                    type="button"
                    class="orca-btn is-primary"
                    disabled={!canSend() || controller.sending()}
                    onClick={() => handleSend(false)}
                  >
                    Send
                  </button>
                }
              >
                <button
                  type="button"
                  class="orca-btn"
                  disabled={!canSend() || controller.sending()}
                  title="Queue after current turn"
                  onClick={() => handleSend(false)}
                >
                  Queue
                </button>
                <button
                  type="button"
                  class="orca-btn is-primary"
                  disabled={!canSend() || controller.sending()}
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

      <Show when={lightboxImage()}>
        {(img) => (
          <div
            class="orca-lightbox"
            role="dialog"
            aria-label={img().alt}
            onClick={() => setLightboxImage(null)}
          >
            <img
              class="orca-lightbox-img"
              src={img().src}
              alt={img().alt}
              onClick={(e) => e.stopPropagation()}
            />
          </div>
        )}
      </Show>
    </div>
  );
}
