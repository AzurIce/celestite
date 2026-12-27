import { createEffect, createMemo } from "solid-js";
import {
  parseInlineCodePathReference,
  type ParsedSourceReference,
} from "../orca/contextBuilder";
import { activateOrcaNotistLink } from "../orca/notistRenderer";
import {
  enhanceNotistDom,
  findActivatedNotistTarget,
  scrollNotistHostToHeading,
} from "./documentHost";

export interface NotistDocumentHostProps {
  html: string;
  vaultRoot: string | null;
  /** Layout variant: `"chat"` for compact Orca sidebar cards, `"article"` for full-page reading. */
  variant?: "chat" | "article";
  /** Optional extra CSS class names on the host container. */
  class?: string;
  /** Enable clickable inline `<code>` vault path references (default: true for `"chat"`, false for `"article"`). */
  enableCodePathRefs?: boolean;
  /** Defer offscreen code block highlighting via `IntersectionObserver` (default: true for `"article"`). */
  viewportLazyHighlight?: boolean;
  onOpenReference?: (ref: ParsedSourceReference) => void;
  onOpenEditorLink?: (target: string) => Promise<boolean> | boolean;
  onOpenExternalUrl?: (href: string) => void;
  onScrollToHash?: (id: string) => void;
  /** Called once the DOM host element is attached. */
  onHostRef?: (el: HTMLDivElement) => void;
}

/**
 * Shared Notist HTML rendering host used by both Orca chat cards and the
 * standalone/mobile full-page Notist reader.
 *
 * Handles innerHTML mounting, `customElements.upgrade`, versioned custom element
 * display, dark-mode Typst SVG inversion (via shared CSS), Mermaid rendering,
 * table scroll wrapping, code block copy buttons, smooth heading anchor scroll,
 * and Shadow-DOM-aware link interception.
 */
export function NotistDocumentHost(props: NotistDocumentHostProps) {
  let hostEl: HTMLDivElement | undefined;

  const isArticle = () => (props.variant ?? "article") === "article";
  const shouldEnableCodeRefs = () => props.enableCodePathRefs ?? !isArticle();

  const renderSpec = createMemo(
    () => ({
      html: props.html,
      vaultRoot: props.vaultRoot,
      enableCodePathRefs: shouldEnableCodeRefs(),
    }),
    {
      equals: (a, b) =>
        a.html === b.html &&
        a.vaultRoot === b.vaultRoot &&
        a.enableCodePathRefs === b.enableCodePathRefs,
    },
  );

  createEffect(
    () => renderSpec(),
    ({ html, vaultRoot, enableCodePathRefs }) => {
      const container = hostEl;
      if (!container) return;
      container.innerHTML = html;
      if (
        typeof customElements !== "undefined" &&
        typeof customElements.upgrade === "function"
      ) {
        customElements.upgrade(container);
      }
      return enhanceNotistDom(container, {
        vaultRoot,
        enableCodePathRefs,
        ensureHeadingIds: true,
        viewportLazyHighlight: props.viewportLazyHighlight ?? isArticle(),
      });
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
      if (props.onOpenReference) {
        const ref = parseInlineCodePathReference(hit.codeText, props.vaultRoot);
        if (ref) {
          props.onOpenReference(ref);
        }
      }
      return;
    }

    void activateOrcaNotistLink(hit.target, {
      vaultRoot: props.vaultRoot,
      onOpenReference: props.onOpenReference ?? (() => {}),
      onOpenEditorLink: props.onOpenEditorLink,
      onOpenExternalUrl: props.onOpenExternalUrl,
      onScrollToHash: (id) => {
        if (props.onScrollToHash) {
          props.onScrollToHash(id);
          return;
        }
        scrollNotistHostToHeading(container, id, {
          behavior: "smooth",
          block: isArticle() ? "start" : "nearest",
        });
      },
    });
  };

  const handleKeyDown = (event: KeyboardEvent) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    handleActivation(event);
  };

  const hostClass = () => {
    const base = isArticle()
      ? "notist-doc-prose"
      : "orca-notist-prose notist-doc-chat";
    return props.class ? `${base} ${props.class}` : base;
  };

  return (
    <div
      ref={(el) => {
        hostEl = el;
        props.onHostRef?.(el);
      }}
      class={hostClass()}
      onClick={handleActivation}
      onKeyDown={handleKeyDown}
    />
  );
}
