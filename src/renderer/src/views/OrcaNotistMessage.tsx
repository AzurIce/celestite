import {
  createEffect,
  createMemo,
  createSignal,
  onSettled,
  Show,
} from "solid-js";
import type { JSX } from "@solidjs/web";
import type { OrcaNotistCardRecord } from "@shared/orca";
import {
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CopyIcon,
} from "../components/Icons";
import { getNotistClient, type NotistClient } from "../notist/client";
import {
  parseInlineCodePathReference,
  type ParsedSourceReference,
} from "../orca/contextBuilder";
import {
  activateOrcaNotistLink,
  enhanceNotistChatDom,
  findActivatedNotistTarget,
  getSharedOrcaNotistRenderCache,
  renderChatMarkdownWithNotist,
  type OrcaNotistRenderCache,
} from "../orca/notistRenderer";

export interface OrcaNotistMessageProps {
  text: string;
  vaultRoot: string | null;
  relPath?: string;
  fallback: () => JSX.Element;
  onOpenReference: (ref: ParsedSourceReference) => void;
  onOpenEditorLink: (target: string) => Promise<boolean> | boolean;
  onOpenExternalUrl?: (href: string) => void;
  notistClient?: NotistClient;
  renderCache?: OrcaNotistRenderCache;
}

interface AsyncRenderSnapshot {
  vaultRoot: string;
  relPath: string | undefined;
  text: string;
  key: string;
  html: string | null;
}

function NotistProseHost(props: {
  html: string;
  vaultRoot: string | null;
  onOpenReference: (ref: ParsedSourceReference) => void;
  onOpenEditorLink: (target: string) => Promise<boolean> | boolean;
  onOpenExternalUrl?: (href: string) => void;
}) {
  let hostEl: HTMLDivElement | undefined;

  createEffect(
    () => ({ html: props.html, vaultRoot: props.vaultRoot }),
    ({ html, vaultRoot }) => {
      const container = hostEl;
      if (!container) return;
      container.innerHTML = html;
      if (
        typeof customElements !== "undefined" &&
        typeof customElements.upgrade === "function"
      ) {
        customElements.upgrade(container);
      }
      return enhanceNotistChatDom(container, { vaultRoot });
    },
  );

  const handleActivation = (event: Event) => {
    const container = hostEl;
    if (!container) return;
    const hit = findActivatedNotistTarget(event, container);
    if (!hit) return;

    event.preventDefault();
    event.stopPropagation();

    if (hit.kind === "code-ref") {
      const ref = parseInlineCodePathReference(hit.codeText, props.vaultRoot);
      if (ref) {
        props.onOpenReference(ref);
      }
      return;
    }

    void activateOrcaNotistLink(hit.target, {
      vaultRoot: props.vaultRoot,
      onOpenReference: props.onOpenReference,
      onOpenEditorLink: props.onOpenEditorLink,
      onOpenExternalUrl: props.onOpenExternalUrl,
      onScrollToHash: (id) => {
        const escaped =
          typeof CSS !== "undefined" && typeof CSS.escape === "function"
            ? CSS.escape(id)
            : id.replace(/"/g, '\\"');
        const targetEl =
          container.querySelector(`[id="${escaped}"]`) ??
          document.getElementById(id);
        targetEl?.scrollIntoView({ behavior: "smooth", block: "nearest" });
      },
    });
  };

  const handleKeyDown = (event: KeyboardEvent) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    handleActivation(event);
  };

  return (
    <div
      ref={(el) => {
        hostEl = el;
      }}
      class="orca-notist-prose"
      onClick={handleActivation}
      onKeyDown={handleKeyDown}
    />
  );
}

export function OrcaNotistMessage(props: OrcaNotistMessageProps) {
  const client = props.notistClient ?? getNotistClient();
  const cache = props.renderCache ?? getSharedOrcaNotistRenderCache();
  const [hotReloadVersion, setHotReloadVersion] = createSignal(
    client.getHotReloadVersion(),
  );
  const [asyncSnapshot, setAsyncSnapshot] =
    createSignal<AsyncRenderSnapshot | null>(null);

  onSettled(() => {
    setHotReloadVersion(client.getHotReloadVersion());
    return client.onHotReload(() => {
      setHotReloadVersion(client.getHotReloadVersion());
    });
  });

  const canUseNotist = createMemo(() =>
    Boolean(props.vaultRoot && client.supportsRenderDocument()),
  );

  const requestState = createMemo(() => {
    const vaultRoot = props.vaultRoot;
    const text = props.text;
    const relPath = props.relPath;
    const enabled = canUseNotist();
    const version = hotReloadVersion();
    if (!enabled || !vaultRoot || !text.trim()) {
      return null;
    }
    return {
      vaultRoot,
      relPath,
      text,
      version,
      key: cache.makeKey(vaultRoot, text, version, relPath),
    };
  });

  createEffect(
    () => requestState(),
    (req) => {
      if (!req) return;
      const cached = cache.getByKey(req.key);
      if (cached) {
        setAsyncSnapshot({
          vaultRoot: req.vaultRoot,
          relPath: req.relPath,
          text: req.text,
          key: req.key,
          html: cached.status === "ok" ? cached.html : null,
        });
        return;
      }

      let cancelled = false;
      void renderChatMarkdownWithNotist({
        client,
        cache,
        vaultRoot: req.vaultRoot,
        relPath: req.relPath,
        text: req.text,
        hotReloadVersion: req.version,
      }).then((res) => {
        if (cancelled) return;
        const nextVersion = client.getHotReloadVersion();
        const resolvedKey =
          nextVersion !== req.version
            ? cache.makeKey(req.vaultRoot, req.text, nextVersion, req.relPath)
            : req.key;
        setAsyncSnapshot({
          vaultRoot: req.vaultRoot,
          relPath: req.relPath,
          text: req.text,
          key: resolvedKey,
          html: res.status === "ok" ? res.html : null,
        });
      });

      return () => {
        cancelled = true;
      };
    },
  );

  const renderedHtml = createMemo<string | null>(() => {
    const req = requestState();
    if (!req) return null;

    // Fast synchronous cache lookup guarantees zero flicker & zero delay on
    // cached cards across polling, scrolling, and sidebar view switches.
    const cached = cache.getByKey(req.key);
    if (cached) {
      return cached.status === "ok" ? cached.html : null;
    }

    const snap = asyncSnapshot();
    if (
      snap &&
      snap.vaultRoot === req.vaultRoot &&
      snap.relPath === req.relPath &&
      snap.text === req.text
    ) {
      return snap.html;
    }

    return null;
  });

  return (
    <Show when={renderedHtml()} fallback={props.fallback()}>
      {(html) => (
        <NotistProseHost
          html={html()}
          vaultRoot={props.vaultRoot}
          onOpenReference={props.onOpenReference}
          onOpenEditorLink={props.onOpenEditorLink}
          onOpenExternalUrl={props.onOpenExternalUrl}
        />
      )}
    </Show>
  );
}

export interface OrcaNotistCardProps {
  card: OrcaNotistCardRecord;
  vaultRoot: string | null;
  onOpenReference: (ref: ParsedSourceReference) => void;
  onOpenEditorLink: (target: string) => Promise<boolean> | boolean;
  onOpenExternalUrl?: (href: string) => void;
  notistClient?: NotistClient;
  renderCache?: OrcaNotistRenderCache;
}

export function OrcaNotistCard(props: OrcaNotistCardProps) {
  const [collapsed, setCollapsed] = createSignal(false);
  const [showSource, setShowSource] = createSignal(false);
  const [copied, setCopied] = createSignal(false);
  let copyTimer: ReturnType<typeof setTimeout> | null = null;

  const handleCopySource = () => {
    void navigator.clipboard?.writeText(props.card.source).then(() => {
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

  const effectiveVaultRoot = () => props.vaultRoot || props.card.vaultRoot;
  const displayTitle = () => props.card.title?.trim() || "Notist Card";

  return (
    <div
      class={{
        "orca-notist-card": true,
        "is-collapsed": collapsed(),
      }}
      data-orca-card-id={props.card.cardId}
    >
      <div class="orca-notist-card-header">
        <button
          type="button"
          class="orca-notist-card-toggle"
          aria-expanded={collapsed() ? "false" : "true"}
          title={collapsed() ? "Expand Notist card" : "Collapse Notist card"}
          onClick={() => setCollapsed((prev) => !prev)}
        >
          <Show when={!collapsed()} fallback={<ChevronRightIcon size={11} />}>
            <ChevronDownIcon size={11} />
          </Show>
          <span class="orca-notist-card-badge">Notist</span>
          <span class="orca-notist-card-title" title={displayTitle()}>
            {displayTitle()}
          </span>
        </button>

        <div class="orca-notist-card-actions">
          <button
            type="button"
            class={{
              "orca-notist-card-btn": true,
              "is-active": showSource(),
            }}
            title={
              showSource() ? "Show rendered preview" : "View Notist source"
            }
            onClick={() => {
              if (collapsed()) setCollapsed(false);
              setShowSource((prev) => !prev);
            }}
          >
            {showSource() ? "Preview" : "Source"}
          </button>

          <Show when={showSource()}>
            <button
              type="button"
              class={{
                "orca-md-copy-btn": true,
                "is-copied": copied(),
              }}
              title="Copy Notist source"
              onClick={handleCopySource}
            >
              <Show when={copied()} fallback={<CopyIcon size={11} />}>
                <CheckIcon size={11} />
              </Show>
              <span>{copied() ? "Copied" : "Copy"}</span>
            </button>
          </Show>
        </div>
      </div>

      <Show when={!collapsed()}>
        <div class="orca-notist-card-body">
          <Show
            when={!showSource()}
            fallback={
              <pre class="orca-md-pre orca-notist-card-source">
                <code>{props.card.source}</code>
              </pre>
            }
          >
            <OrcaNotistMessage
              text={props.card.source}
              relPath={props.card.relPath}
              vaultRoot={effectiveVaultRoot()}
              onOpenReference={props.onOpenReference}
              onOpenEditorLink={props.onOpenEditorLink}
              onOpenExternalUrl={props.onOpenExternalUrl}
              notistClient={props.notistClient}
              renderCache={props.renderCache}
              fallback={() => (
                <pre class="orca-md-pre orca-notist-card-source">
                  <code>{props.card.source}</code>
                </pre>
              )}
            />
          </Show>
        </div>
      </Show>
    </div>
  );
}
