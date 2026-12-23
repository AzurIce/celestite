import {
  createEffect,
  createMemo,
  createSignal,
  onSettled,
  Show,
} from "solid-js";
import type { JSX } from "@solidjs/web";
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
  fallback: () => JSX.Element;
  onOpenReference: (ref: ParsedSourceReference) => void;
  onOpenEditorLink: (target: string) => Promise<boolean> | boolean;
  onOpenExternalUrl?: (href: string) => void;
  notistClient?: NotistClient;
  renderCache?: OrcaNotistRenderCache;
}

interface AsyncRenderSnapshot {
  vaultRoot: string;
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
    const enabled = canUseNotist();
    const version = hotReloadVersion();
    if (!enabled || !vaultRoot || !text.trim()) {
      return null;
    }
    return {
      vaultRoot,
      text,
      version,
      key: cache.makeKey(vaultRoot, text, version),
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
        text: req.text,
        hotReloadVersion: req.version,
      }).then((res) => {
        if (cancelled) return;
        const nextVersion = client.getHotReloadVersion();
        const resolvedKey =
          nextVersion !== req.version
            ? cache.makeKey(req.vaultRoot, req.text, nextVersion)
            : req.key;
        setAsyncSnapshot({
          vaultRoot: req.vaultRoot,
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
    // cached messages across 700ms polling, scrolling, and sidebar view switches.
    const cached = cache.getByKey(req.key);
    if (cached) {
      return cached.status === "ok" ? cached.html : null;
    }

    const snap = asyncSnapshot();
    if (snap && snap.vaultRoot === req.vaultRoot && snap.text === req.text) {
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
