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
  OrcaAllBotChatItem,
  OrcaBotSummary,
  OrcaChatMessage,
  OrcaNotistCardRecord,
  OrcaPinnedChat,
  OrcaToolActivity,
} from "../../../shared/orca";
import { ORCA_ATTACHMENT_MIME_TO_EXT } from "../../../shared/orca";
import {
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CopyIcon,
  ImageIcon,
  PinIcon,
  PlusIcon,
  ResetIcon,
  SearchIcon,
} from "../components/Icons";
import {
  getCachedMermaidSvg,
  getCurrentMermaidTheme,
  isMermaidInfoString,
  renderMermaidDiagram,
  subscribeMermaidTheme,
  type MermaidThemeMode,
} from "../editors/cm/mermaidRenderer";
import { resolveMessageRenderCards } from "../orca/cards";
import {
  extractSourceReferences,
  formatElapsedDuration,
  formatRelativeTime,
  parseInlineCodePathReference,
  parseUserMessagePayload,
  stripProtocolFromPreview,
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
  type OrcaController,
} from "../orca/controller";
import { WorkerStatusStrip } from "../orca/WorkerStatusStrip";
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
import { OrcaNotistCard } from "../views/OrcaNotistMessage";
import { resolveMobileChatDocumentTarget } from "./mobileSelection";
import "../styles/orca.css";

export interface MobileOrcaViewProps {
  vaultRoot: string | null;
  activeScopePath: string;
  currentFilePath: string | null;
  allFiles: readonly string[];
  active: boolean;
  keyboardOpen?: boolean;
  viewportHeight?: number;
  controller?: OrcaController;
  onOpenDocument: (
    relPath: string,
    options?: { line?: number | null; anchor?: string | null },
  ) => void;
  onScrollContainerRef?: (el: HTMLDivElement) => void;
}

interface InlineMarkdownOptions {
  vaultRoot: string | null;
  onOpenReference?: (ref: ParsedSourceReference) => void;
  onOpenEditorLink?: (target: string) => Promise<boolean> | boolean;
}

function isSupportedImageFile(file: File): boolean {
  const mime = file.type.split(";")[0]?.trim().toLowerCase() ?? "";
  if (mime && mime in ORCA_ATTACHMENT_MIME_TO_EXT) return true;
  return /\.(?:png|jpe?g|webp|gif)$/i.test(file.name);
}

function MobileLatexMathView(props: { tex: string; display: boolean }) {
  const rendered = createMemo(() =>
    renderLatexMathToHtml(props.tex, props.display),
  );
  let el: HTMLElement | undefined;

  createEffect(
    () => rendered().html,
    (html) => {
      if (el) el.innerHTML = html;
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

function renderMobileInlineTokens(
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
      nodes.push(
        <MobileLatexMathView tex={token.tex} display={token.display} />,
      );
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
      const labelNodes = renderMobileInlineTokens(token.label, options);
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
        (classified.kind === "reference" ||
          classified.kind === "local" ||
          /^file:\/\//i.test(href)) &&
        (options.onOpenReference || options.onOpenEditorLink)
      ) {
        nodes.push(
          <button
            type="button"
            class="orca-md-link"
            title={href}
            onClick={() => {
              if (/^file:\/\//i.test(href) && options.onOpenEditorLink) {
                void options.onOpenEditorLink(href);
                return;
              }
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
        <strong>{renderMobileInlineTokens(token.children, options)}</strong>,
      );
      continue;
    }
    if (token.kind === "del") {
      nodes.push(
        <del>{renderMobileInlineTokens(token.children, options)}</del>,
      );
      continue;
    }
    if (token.kind === "em") {
      nodes.push(<em>{renderMobileInlineTokens(token.children, options)}</em>);
    }
  }
  return nodes;
}

function renderMobileInlineMarkdown(
  text: string,
  options: InlineMarkdownOptions,
): JSX.Element[] {
  return renderMobileInlineTokens(parseInlineMarkdownTokens(text), options);
}

function MobileChatCodeBlock(props: { lang: string; text: string }) {
  const [copied, setCopied] = createSignal(false);
  let timer: ReturnType<typeof setTimeout> | null = null;

  const handleCopy = () => {
    void navigator.clipboard?.writeText(props.text).then(() => {
      setCopied(true);
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        setCopied(false);
      }, 1_600);
    });
  };

  onSettled(() => () => {
    if (timer) clearTimeout(timer);
  });

  return (
    <div class="orca-md-code-block">
      <div class="orca-md-code-header">
        <span class="orca-md-pre-lang">{props.lang || "code"}</span>
        <button
          type="button"
          class={{ "orca-md-copy-btn": true, "is-copied": copied() }}
          onClick={handleCopy}
        >
          <Show when={copied()} fallback={<CopyIcon size={11} />}>
            <CheckIcon size={11} />
          </Show>
          <span>{copied() ? "已复制" : "复制"}</span>
        </button>
      </div>
      <pre class="orca-md-pre">
        <code>{props.text}</code>
      </pre>
    </div>
  );
}

function MobileChatMermaidBlock(props: { source: string }) {
  const [svg, setSvg] = createSignal<string | null>(
    getCachedMermaidSvg(props.source, getCurrentMermaidTheme()) ?? null,
  );
  const [failed, setFailed] = createSignal(false);
  let canvasEl: HTMLDivElement | undefined;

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
        if (!disposed) renderForTheme(nextTheme);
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
      if (canvasEl && markup) canvasEl.innerHTML = markup;
    },
  );

  return (
    <Show
      when={!failed()}
      fallback={<MobileChatCodeBlock lang="mermaid" text={props.source} />}
    >
      <div class="orca-notist-mermaid" data-orca-mermaid="true">
        <div class="orca-md-code-header">
          <span class="orca-md-pre-lang">mermaid</span>
        </div>
        <div
          ref={(el) => {
            canvasEl = el;
          }}
          class="orca-notist-mermaid-body"
        >
          <Show when={!svg()}>
            <div class="orca-notist-mermaid-loading">渲染图表中…</div>
          </Show>
        </div>
      </div>
    </Show>
  );
}

function MobileMarkdownBlockList(props: {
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
            return <MobileChatMermaidBlock source={block.text} />;
          }
          return <MobileChatCodeBlock lang={block.lang} text={block.text} />;
        }
        if (block.kind === "math") {
          return <MobileLatexMathView tex={block.tex} display={true} />;
        }
        if (block.kind === "heading") {
          const level = Math.min(4, Math.max(1, block.level));
          return (
            <div class={`orca-md-h is-h${level}`}>
              {renderMobileInlineMarkdown(block.text, props.inlineOpts())}
            </div>
          );
        }
        if (block.kind === "hr") {
          return <hr class="orca-md-hr" />;
        }
        if (block.kind === "blockquote") {
          return (
            <blockquote class="orca-md-quote">
              <MobileMarkdownBlockList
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
                          {renderMobileInlineMarkdown(cell, props.inlineOpts())}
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
                              {renderMobileInlineMarkdown(
                                cell,
                                props.inlineOpts(),
                              )}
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
              <span>
                {renderMobileInlineMarkdown(item.text, props.inlineOpts())}
              </span>
              <Show when={item.children && item.children.length > 0}>
                <MobileMarkdownBlockList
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
            {renderMobileInlineMarkdown(block.text, props.inlineOpts())}
          </p>
        );
      }}
    </For>
  );
}

function MobileMessageRow(props: {
  message: OrcaChatMessage;
  cards: readonly OrcaNotistCardRecord[];
  botName: string;
  vaultRoot: string | null;
  onOpenReference: (ref: ParsedSourceReference) => void;
  onOpenEditorLink: (target: string) => Promise<boolean> | boolean;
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

  const blocks = createMemo(() =>
    props.message.role === "assistant"
      ? parseMarkdownBlocks(parsedUser().body)
      : [],
  );

  const refs = createMemo(() =>
    props.message.role === "assistant"
      ? extractSourceReferences(props.message.text, {
          vaultRoot: props.vaultRoot,
        })
      : [],
  );

  const inlineOpts = (): InlineMarkdownOptions => ({
    vaultRoot: props.vaultRoot,
    onOpenReference: props.onOpenReference,
    onOpenEditorLink: props.onOpenEditorLink,
  });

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
            <MobileMarkdownBlockList
              blocks={blocks()}
              inlineOpts={inlineOpts}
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

function MobileWorkingStatusCard(props: {
  botName: string;
  workingSource: "idle" | "local" | "background";
  startedAt: number | null;
  tools: readonly OrcaToolActivity[];
  stageSummary: string | null;
}) {
  const [stepsExpanded, setStepsExpanded] = createSignal(false);
  const [nowMs, setNowMs] = createSignal(Date.now());

  onSettled(() => {
    setNowMs(Date.now());
    const id = setInterval(() => setNowMs(Date.now()), 1000);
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
    const countLabel = `${list.length} 步`;
    if (running) return `${countLabel} · 运行中 ${running.name}`;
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
                ? `${props.botName} 后台运行中`
                : `${props.botName} 正在思考`}
            </span>
            <span class="orca-working-timer">{elapsedLabel()}</span>
          </span>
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

function MobilePinnedChatSheet(props: {
  open: boolean;
  chats: readonly OrcaAllBotChatItem[];
  bots: readonly OrcaBotSummary[];
  defaultBot: string;
  pinnedChats: readonly OrcaPinnedChat[];
  activeKey: string | null;
  loading: boolean;
  canCreate: boolean;
  getPinnedTitle: (pin: OrcaPinnedChat) => string;
  isPinnedWorking: (pin: OrcaPinnedChat) => boolean;
  onPin: (chat: OrcaAllBotChatItem) => void;
  onUnpin: (botName: string, sessionId: string) => void;
  onSelectPinned: (botName: string, sessionId: string) => void;
  onCreateNew: (botName: string, title?: string) => void;
  onClose: () => void;
}) {
  const [query, setQuery] = createSignal("");
  const [filterBot, setFilterBot] = createSignal<string | null>(null);
  const [manualBot, setManualBot] = createSignal(props.defaultBot);
  const [newTitle, setNewTitle] = createSignal("");
  let inputEl: HTMLInputElement | undefined;

  const pinnedKeys = createMemo(
    () => new Set(props.pinnedChats.map((p) => `${p.botName}\0${p.sessionId}`)),
  );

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
      queueMicrotask(() => inputEl?.focus());
    },
  );

  const handleCreate = () => {
    if (!props.canCreate) return;
    const title = newTitle().trim() || undefined;
    props.onCreateNew(targetCreateBot(), title);
    props.onClose();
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
    return hasQuery ? "没有匹配的会话" : "暂无可用会话";
  };

  return (
    <Show when={props.open}>
      <div class="mobile-overlay-root is-sheet">
        <div class="mobile-backdrop" onClick={props.onClose} />
        <div
          class="mobile-sheet mobile-orca-picker-sheet"
          role="dialog"
          aria-label="添加或管理 Vault 会话"
        >
          <div class="mobile-sheet-handle" />
          <div class="mobile-sheet-header">
            <span class="mobile-sheet-title">添加会话到此 Vault</span>
            <button
              type="button"
              class="mobile-orca-sheet-close"
              onClick={props.onClose}
            >
              关闭
            </button>
          </div>

          <div class="mobile-orca-sheet-search">
            <SearchIcon size={14} />
            <input
              ref={(el) => {
                inputEl = el;
              }}
              type="text"
              class="mobile-orca-sheet-input"
              placeholder="搜索会话…"
              value={query()}
              onInput={(e) => setQuery(e.currentTarget.value)}
            />
          </div>

          <Show when={botNames().length > 0}>
            <div
              class="mobile-orca-bot-filter-bar"
              role="group"
              aria-label="按 Bot 筛选"
            >
              <button
                type="button"
                class={{
                  "mobile-orca-bot-filter-pill": true,
                  "is-active": filterBot() === null,
                }}
                aria-pressed={filterBot() === null ? "true" : "false"}
                onClick={(e) => {
                  setFilterBot(null);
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
                      "mobile-orca-bot-filter-pill": true,
                      "is-active": filterBot() === name,
                    }}
                    aria-pressed={filterBot() === name ? "true" : "false"}
                    onClick={(e) => {
                      setFilterBot(name);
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

          <div class="mobile-sheet-body mobile-orca-sheet-list">
            <Show
              when={
                !query().trim() &&
                filterBot() === null &&
                props.pinnedChats.length > 0
              }
            >
              <div class="mobile-orca-sheet-section-label">已固定</div>
              <For each={props.pinnedChats}>
                {(pin) => {
                  const key = () => `${pin.botName}\0${pin.sessionId}`;
                  const isActive = () => key() === props.activeKey;
                  const title = () => props.getPinnedTitle(pin);
                  const working = () => props.isPinnedWorking(pin);
                  return (
                    <div
                      class={{
                        "mobile-orca-pinned-row": true,
                        "is-selected": isActive(),
                      }}
                    >
                      <button
                        type="button"
                        class="mobile-orca-pinned-main"
                        onClick={() => {
                          props.onSelectPinned(pin.botName, pin.sessionId);
                          props.onClose();
                        }}
                      >
                        <Show when={working()}>
                          <span class="orca-toolbar-pulse" aria-hidden="true" />
                        </Show>
                        <span class="mobile-orca-row-bot">{pin.botName}</span>
                        <span class="orca-pin-sep">/</span>
                        <span class="mobile-orca-chat-row-title">
                          {title()}
                        </span>
                      </button>
                      <button
                        type="button"
                        class="mobile-orca-unpin-btn"
                        onClick={() =>
                          props.onUnpin(pin.botName, pin.sessionId)
                        }
                      >
                        移出
                      </button>
                    </div>
                  );
                }}
              </For>
              <div class="mobile-orca-sheet-section-label">全部 Bot 会话</div>
            </Show>

            <Show
              when={filteredChats().length > 0}
              fallback={<div class="mobile-sheet-empty">{emptyListText()}</div>}
            >
              <For each={filteredChats()}>
                {(chat) => {
                  const key = () => `${chat.botName}\0${chat.sessionId}`;
                  const isPinned = () => pinnedKeys().has(key());
                  const isActive = () => key() === props.activeKey;
                  const preview = createMemo(() =>
                    stripProtocolFromPreview(chat.lastSaid || chat.lastAsked),
                  );
                  const timeLabel = createMemo(() =>
                    formatRelativeTime(chat.updatedAt),
                  );

                  return (
                    <div
                      class={{
                        "mobile-orca-chat-row": true,
                        "is-selected": isActive(),
                      }}
                      onClick={() => {
                        if (isPinned()) {
                          props.onSelectPinned(chat.botName, chat.sessionId);
                        } else {
                          props.onPin(chat);
                        }
                        props.onClose();
                      }}
                    >
                      <div class="mobile-orca-chat-row-top">
                        <span
                          class="mobile-orca-row-label"
                          title={`${chat.botName} / ${chat.title}`}
                        >
                          <Show when={chat.isWorking}>
                            <span
                              class="orca-toolbar-pulse"
                              aria-hidden="true"
                            />
                          </Show>
                          <Show when={filterBot() === null}>
                            <span class="mobile-orca-row-bot">
                              {chat.botName}
                            </span>
                            <span class="orca-pin-sep">/</span>
                          </Show>
                          <span class="mobile-orca-chat-row-title">
                            {chat.title}
                          </span>
                        </span>
                        <span class="mobile-orca-chat-row-meta">
                          <Show when={chat.isHome}>
                            <span class="orca-chat-pill">Home</span>
                          </Show>
                          <Show when={timeLabel()}>
                            {(t) => <span class="orca-chat-time">{t()}</span>}
                          </Show>
                          <button
                            type="button"
                            class={{
                              "mobile-orca-pin-toggle": true,
                              "is-pinned": isPinned(),
                            }}
                            onClick={(e) => {
                              e.stopPropagation();
                              if (isPinned()) {
                                props.onUnpin(chat.botName, chat.sessionId);
                              } else {
                                props.onPin(chat);
                                props.onClose();
                              }
                            }}
                          >
                            {isPinned() ? "已固定" : "+ 固定"}
                          </button>
                        </span>
                      </div>
                      <Show when={preview()}>
                        {(p) => (
                          <div class="mobile-orca-chat-row-preview">{p()}</div>
                        )}
                      </Show>
                    </div>
                  );
                }}
              </For>
            </Show>
          </div>

          <Show when={props.canCreate}>
            <div class="mobile-orca-new-footer">
              <Show when={filterBot() === null}>
                <select
                  class="orca-select mobile-orca-new-bot"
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
                class="mobile-orca-new-title"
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
                class="mobile-orca-new-submit"
                onClick={handleCreate}
              >
                <PlusIcon size={12} />
                <span>新建</span>
              </button>
            </div>
          </Show>
        </div>
      </div>
    </Show>
  );
}

export function MobileOrcaView(props: MobileOrcaViewProps) {
  const controller = props.controller ?? getOrcaController();
  const [pickerOpen, setPickerOpen] = createSignal(false);
  const [lightboxImage, setLightboxImage] = createSignal<{
    src: string;
    alt: string;
  } | null>(null);
  let messagesEl: HTMLDivElement | undefined;
  let textareaEl: HTMLTextAreaElement | undefined;
  let fileInputEl: HTMLInputElement | undefined;
  let stickToBottom = true;
  let isImeComposing = false;
  let compositionEndTimer: ReturnType<typeof setTimeout> | null = null;

  const scrollToBottom = () => {
    queueMicrotask(() => {
      if (messagesEl) {
        messagesEl.scrollTop = messagesEl.scrollHeight;
      }
    });
  };

  onSettled(() => {
    controller.setVaultRoot(props.vaultRoot);
    controller.ensureInitialized();
    controller.setPageVisible(document.visibilityState !== "hidden");
    controller.setViewActive(props.active);

    const handleVisibility = () => {
      controller.setPageVisible(document.visibilityState !== "hidden");
    };
    const handleWindowFocus = () => {
      controller.notifyWindowFocus();
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (lightboxImage()) setLightboxImage(null);
        else if (pickerOpen()) setPickerOpen(false);
      }
    };

    window.addEventListener("focus", handleWindowFocus);
    document.addEventListener("visibilitychange", handleVisibility);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      if (compositionEndTimer !== null) {
        clearTimeout(compositionEndTimer);
        compositionEndTimer = null;
      }
      window.removeEventListener("focus", handleWindowFocus);
      document.removeEventListener("visibilitychange", handleVisibility);
      document.removeEventListener("keydown", handleKeyDown);
      controller.setViewActive(false);
    };
  });

  createEffect(
    () => props.vaultRoot,
    (root) => {
      controller.setVaultRoot(root);
    },
    { defer: true },
  );

  createEffect(
    () => props.active,
    (isActive) => {
      controller.setViewActive(isActive);
      if (isActive && stickToBottom) {
        scrollToBottom();
      }
    },
    { defer: true },
  );

  createEffect(
    () => ({
      active: props.active,
      keyboardOpen: Boolean(props.keyboardOpen),
      viewportHeight: props.viewportHeight ?? 0,
    }),
    ({ active, keyboardOpen }) => {
      if (active && keyboardOpen && stickToBottom) {
        requestAnimationFrame(() => {
          if (messagesEl) {
            messagesEl.scrollTop = messagesEl.scrollHeight;
          }
        });
      }
    },
    { defer: true },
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
      if (props.active && stickToBottom) {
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

  const activePinKey = createMemo(() => {
    const sid = controller.activeSessionId();
    return sid ? `${controller.selectedBot()}\0${sid}` : null;
  });

  const openAddSheet = () => {
    setPickerOpen(true);
    void controller.refreshAllBotChats();
  };

  const resolvedCards = createMemo(() =>
    resolveMessageRenderCards({
      messages: controller.messages(),
      trailingCardSlots: controller.trailingCardSlots(),
      cards: controller.cards(),
      sessionId: controller.activeSessionId(),
      vaultRoot: props.vaultRoot,
      limited: controller.sessionLimited(),
      liveCardIds: controller.liveCardIds(),
    }),
  );

  const connectionState = () => controller.connectionState();
  const isRunning = () => connectionState() === "ready";
  const canSend = () =>
    Boolean(controller.draft().trim()) || controller.attachments().length > 0;

  const autoFileDeduped = createMemo(() =>
    controller.isAutoFileChipDeduped(props.activeScopePath),
  );

  const handleOpenReference = (ref: ParsedSourceReference) => {
    if (!ref.relPath) return;
    const matched = resolveMobileChatDocumentTarget(ref.relPath, {
      currentFilePath: props.currentFilePath,
      allFiles: props.allFiles,
      activeScopePath: props.activeScopePath,
    });
    props.onOpenDocument(matched?.relPath ?? ref.relPath, {
      line: ref.line > 1 ? ref.line : (matched?.line ?? null),
      anchor: matched?.anchor ?? null,
    });
  };

  const handleOpenEditorLink = (target: string): boolean => {
    const matched = resolveMobileChatDocumentTarget(target, {
      currentFilePath: props.currentFilePath,
      allFiles: props.allFiles,
      activeScopePath: props.activeScopePath,
    });
    if (!matched) return false;
    props.onOpenDocument(matched.relPath, {
      line: matched.line ?? null,
      anchor: matched.anchor ?? null,
    });
    return true;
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

  const handleFileInputChange = (e: Event) => {
    const input = e.currentTarget as HTMLInputElement;
    const files = input.files ? Array.from(input.files) : [];
    input.value = "";
    if (files.length > 0) {
      void ingestImageFiles(files);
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
          if (f && isSupportedImageFile(f)) imageFiles.push(f);
        }
      }
    }
    if (imageFiles.length === 0 && clipboard.files) {
      for (const f of Array.from(clipboard.files)) {
        if (isSupportedImageFile(f)) imageFiles.push(f);
      }
    }
    if (imageFiles.length === 0) return;
    if (!clipboard.getData("text/plain")) {
      e.preventDefault();
    }
    void ingestImageFiles(imageFiles);
  };

  const autoResizeTextarea = () => {
    if (!textareaEl) return;
    textareaEl.style.height = "auto";
    const next = Math.min(112, Math.max(36, textareaEl.scrollHeight));
    textareaEl.style.height = `${next}px`;
  };

  createEffect(
    () => controller.draft(),
    () => {
      queueMicrotask(autoResizeTextarea);
    },
  );

  const handleSend = (now = false) => {
    if (!canSend() || controller.sending()) return;
    stickToBottom = true;
    void controller.sendMessage({
      now,
      activeScope: props.activeScopePath,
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

  const handleComposerKeyDown = (e: KeyboardEvent) => {
    if (shouldSendOnComposerKeyDown(e, isImeComposing)) {
      e.preventDefault();
      handleSend(controller.working());
    }
  };

  const chipTooltip = (chip: OrcaContextChip): string => {
    if (chip.pinned) return `${chip.label}（已固定，跨轮保留）`;
    if (chip.kind === "file" && chip.autoSynced) {
      return autoFileDeduped()
        ? `${chip.label}（本会话已同步，变更前不重复发送）`
        : `${chip.label}（自动跟随当前阅读文档）`;
    }
    if (chip.kind === "selection") {
      return `${chip.label}（一次性选区，发送后自动清空）`;
    }
    return chip.label;
  };

  return (
    <div class="mobile-orca-view">
      <header class="mobile-orca-topbar">
        <div
          class="mobile-orca-pins-scroll"
          role="tablist"
          aria-label="已固定会话"
        >
          <Show
            when={controller.pinnedChats().length > 0}
            fallback={
              <button
                type="button"
                class="mobile-orca-pin-pill is-placeholder"
                disabled={!isRunning()}
                onClick={openAddSheet}
              >
                <PlusIcon size={12} />
                <span>添加会话</span>
              </button>
            }
          >
            <For each={controller.pinnedChats()}>
              {(pin) => {
                const isActive = () =>
                  pin.botName === controller.selectedBot() &&
                  pin.sessionId === controller.activeSessionId();
                const title = () => controller.getPinnedChatTitle(pin);
                const isWorking = () => controller.isPinnedChatWorking(pin);
                return (
                  <button
                    type="button"
                    role="tab"
                    aria-selected={isActive() ? "true" : "false"}
                    class={{
                      "mobile-orca-pin-pill": true,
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
                  >
                    <Show when={isWorking()}>
                      <span class="mobile-orca-pin-pulse" aria-hidden="true" />
                    </Show>
                    <span class="mobile-orca-pin-bot">{pin.botName}</span>
                    <span class="mobile-orca-pin-sep">/</span>
                    <span class="mobile-orca-pin-title">{title()}</span>
                  </button>
                );
              }}
            </For>
          </Show>
        </div>

        <div class="mobile-orca-topbar-actions">
          <button
            type="button"
            class="mobile-orca-icon-btn"
            aria-label="添加或管理会话"
            title="添加或管理会话"
            disabled={!isRunning()}
            onClick={openAddSheet}
          >
            <PlusIcon size={15} />
          </button>

          <button
            type="button"
            class={{
              "mobile-orca-icon-btn": true,
              "is-refreshing": controller.refreshing(),
            }}
            aria-label="刷新对话"
            title="刷新对话"
            disabled={controller.checkingStatus() || controller.refreshing()}
            onClick={() => void controller.refreshActiveSession()}
          >
            <ResetIcon size={14} />
          </button>
        </div>
      </header>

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
                新建会话
              </button>
            </Show>
            <button
              type="button"
              class="orca-banner-close"
              title="关闭错误提示"
              aria-label="关闭错误提示"
              onClick={() => controller.dismissError()}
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
              "mobile-orca-offline": true,
              "is-connecting": connectionState() === "connecting",
            }}
            data-orca-connection-state={connectionState()}
          >
            <p class="orca-offline-title">
              {connectionState() === "connecting"
                ? "正在连接 Orca…"
                : connectionState() === "cli_missing"
                  ? "未检测到 Orca CLI"
                  : connectionState() === "error"
                    ? "连接 Orca 失败"
                    : "Orca 未运行"}
            </p>
            <Show when={connectionState() !== "connecting"}>
              <p class="orca-offline-desc">
                {connectionState() === "cli_missing"
                  ? "请在宿主机安装 Orca 并将 `orca-ide` 或 `orca` 加入 PATH。"
                  : connectionState() === "error"
                    ? controller.status()?.error ||
                      "Orca CLI 探测异常，请检查宿主机状态后重试。"
                    : "请确认宿主机上的 Orca 正在运行，返回页面时将自动重连。"}
              </p>
              <button
                type="button"
                class="mobile-retry-btn"
                disabled={controller.checkingStatus()}
                onClick={() => void controller.refreshStatus()}
              >
                重试连接
              </button>
            </Show>
          </div>
        }
      >
        <div
          ref={(el) => {
            messagesEl = el;
            props.onScrollContainerRef?.(el);
          }}
          class="orca-messages mobile-orca-messages"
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
                  <div class="orca-empty mobile-orca-empty">
                    <div class="orca-empty-title">
                      {controller.loadingMessages() || controller.loadingChats()
                        ? "正在加载对话记录…"
                        : `与 ${controller.selectedBot()} 对话`}
                    </div>
                    <div>
                      在阅读页划选文字或使用「选块」即可带精确源码行号提问，也可以直接在此发送文字或图片。
                    </div>
                  </div>
                }
              >
                <div class="orca-empty mobile-orca-empty orca-pins-empty">
                  <div class="orca-empty-title">添加会话到此 Vault</div>
                  <div class="orca-pins-empty-desc">
                    将常用的多个 Bot
                    会话固定到顶栏，随时一键切换并携带当前阅读上下文提问。
                  </div>
                  <button
                    type="button"
                    class="orca-btn is-primary orca-pins-empty-btn"
                    onClick={openAddSheet}
                  >
                    <PlusIcon size={14} />
                    <span>添加会话</span>
                  </button>
                </div>
              </Show>
            }
          >
            <For each={controller.messages()}>
              {(msg) => (
                <MobileMessageRow
                  message={msg}
                  cards={resolvedCards().cardsByMessageId.get(msg.id) ?? []}
                  botName={controller.selectedBot()}
                  vaultRoot={props.vaultRoot}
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
                        vaultRoot={props.vaultRoot}
                        onOpenReference={handleOpenReference}
                        onOpenEditorLink={handleOpenEditorLink}
                      />
                    )}
                  </For>
                </div>
              </div>
            </Show>

            <Show when={controller.working()}>
              <MobileWorkingStatusCard
                botName={controller.selectedBot()}
                workingSource={controller.workingSource()}
                startedAt={controller.workingStartedAt()}
                tools={controller.activeTools()}
                stageSummary={controller.stageSummary()}
              />
            </Show>
          </Show>
        </div>

        <div class="orca-composer mobile-orca-composer">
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
                      aria-label={`移除 ${att.filename}`}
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
            compact={true}
          />

          <Show
            when={
              controller.chips().length > 0 || !controller.followActiveFile()
            }
          >
            <div class="orca-chips-row mobile-orca-chips-row">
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
                            ? `取消固定 ${chip.label}`
                            : `固定 ${chip.label}`
                        }
                        onClick={() => controller.togglePinChip(chip.id)}
                      >
                        <PinIcon size={10} filled={Boolean(chip.pinned)} />
                      </button>
                      <button
                        type="button"
                        class="orca-chip-remove"
                        aria-label={`移除 ${chip.label}`}
                        onClick={() => controller.removeChip(chip.id)}
                      >
                        ×
                      </button>
                    </span>
                  );
                }}
              </For>

              <Show
                when={!controller.followActiveFile() && props.currentFilePath}
              >
                <button
                  type="button"
                  class="orca-chip-add"
                  onClick={() => controller.setFollowActiveFile(true)}
                >
                  跟随当前文档
                </button>
              </Show>
            </div>
          </Show>

          <div class="mobile-orca-input-bar">
            <input
              ref={(el) => {
                fileInputEl = el;
              }}
              type="file"
              accept="image/*"
              multiple
              class="mobile-sr-only"
              onChange={handleFileInputChange}
            />

            <button
              type="button"
              class="mobile-orca-attach-btn"
              aria-label="添加图片"
              title="从相册选择图片"
              onClick={() => fileInputEl?.click()}
            >
              <ImageIcon size={17} />
            </button>

            <textarea
              ref={(el) => {
                textareaEl = el;
              }}
              rows={1}
              class="orca-textarea mobile-orca-textarea"
              placeholder={
                controller.working()
                  ? `补充指示或排队追问 ${controller.selectedBot()}…`
                  : `问 ${controller.selectedBot()}…`
              }
              value={controller.draft()}
              onInput={(e) => controller.setDraft(e.currentTarget.value)}
              onCompositionStart={handleCompositionStart}
              onCompositionEnd={handleCompositionEnd}
              onPaste={handlePaste}
              onKeyDown={handleComposerKeyDown}
            />

            <div class="mobile-orca-send-group">
              <Show
                when={controller.working()}
                fallback={
                  <button
                    type="button"
                    class="mobile-orca-send-btn is-primary"
                    disabled={!canSend() || controller.sending()}
                    onClick={() => handleSend(false)}
                  >
                    发送
                  </button>
                }
              >
                <button
                  type="button"
                  class="mobile-orca-send-btn"
                  disabled={!canSend() || controller.sending()}
                  title="当前轮次结束后发送"
                  onClick={() => handleSend(false)}
                >
                  排队
                </button>
                <button
                  type="button"
                  class="mobile-orca-send-btn is-primary"
                  disabled={!canSend() || controller.sending()}
                  title="立即发送 (--now)"
                  onClick={() => handleSend(true)}
                >
                  插入
                </button>
              </Show>
            </div>
          </div>
        </div>
      </Show>

      <MobilePinnedChatSheet
        open={pickerOpen()}
        chats={controller.allBotChats()}
        bots={botOptions()}
        defaultBot={controller.selectedBot()}
        pinnedChats={controller.pinnedChats()}
        activeKey={activePinKey()}
        loading={controller.loadingAllBotChats()}
        canCreate={Boolean(props.vaultRoot)}
        getPinnedTitle={(pin) => controller.getPinnedChatTitle(pin)}
        isPinnedWorking={(pin) => controller.isPinnedChatWorking(pin)}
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
        onClose={() => setPickerOpen(false)}
      />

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
