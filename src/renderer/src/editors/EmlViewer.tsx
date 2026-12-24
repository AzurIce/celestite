import {
  createEffect,
  createMemo,
  createSignal,
  For,
  onSettled,
  Show,
} from "solid-js";
import { renderFileTypeIcon } from "../components/FileIcons";
import { getDocPath } from "../store/workspace";
import { getTransport } from "../transport";
import type { EditorContext, StatusItem } from "../workbench/types";
import { AttachmentPreviewModal } from "./eml/AttachmentPreviewModal";
import {
  EmlBackIcon,
  EmlCheckIcon,
  EmlCopyIcon,
  EmlDarkSurfaceIcon,
  EmlDownloadIcon,
  EmlEyeIcon,
  EmlHeadersIcon,
  EmlImageIcon,
  EmlMinusIcon,
  EmlPaperclipIcon,
  EmlPlusIcon,
  EmlPrintIcon,
  EmlShieldIcon,
} from "./eml/EmlIcons";
import { HtmlEmailFrame } from "./eml/HtmlEmailFrame";
import {
  formatAddressDisplay,
  formatEmailDateFull,
  formatEmailDateShort,
  getAvatarInitials,
  parseEmlBuffer,
  type ParsedAddress,
  type ParsedAttachment,
  type ParsedEmail,
} from "./eml/parser";
import { PlainTextBody } from "./eml/PlainTextBody";
import { prepareEmailHtml } from "./eml/sanitize";
import { buildWorkspaceFileUrl, formatFileSize } from "./media";

interface EmlViewerProps {
  ctx: EditorContext;
}

interface EmailFrameEntry {
  label: string;
  email: ParsedEmail;
}

type BodyViewMode = "html" | "text";

const MIN_ZOOM = 0.7;
const MAX_ZOOM = 2;
const ZOOM_STEP = 0.1;
const RECIPIENT_COLLAPSE_LIMIT = 6;

export function EmlViewer(props: EmlViewerProps) {
  let scrollEl: HTMLDivElement | undefined;
  let attachmentsEl: HTMLDivElement | undefined;
  let printHtmlFrame: (() => void) | null = null;
  let copyFeedbackTimer: number | null = null;
  let lastFileStat: { size: number; mtimeMs: number } | null = null;

  const [emailStack, setEmailStack] = createSignal<EmailFrameEntry[]>([]);
  const [loading, setLoading] = createSignal(true);
  const [errorMessage, setErrorMessage] = createSignal<string | null>(null);
  const [fileSize, setFileSize] = createSignal<number | null>(null);
  const [reloadToken, setReloadToken] = createSignal(0);

  const [bodyMode, setBodyMode] = createSignal<BodyViewMode>("html");
  const [allowRemoteImages, setAllowRemoteImages] = createSignal(false);
  const [darkSurface, setDarkSurface] = createSignal(false);
  const [zoom, setZoom] = createSignal(1);
  const [headersOpen, setHeadersOpen] = createSignal(false);
  const [headersFilter, setHeadersFilter] = createSignal("");
  const [recipientsExpanded, setRecipientsExpanded] = createSignal(false);
  const [copiedKey, setCopiedKey] = createSignal<string | null>(null);
  const [previewAttachment, setPreviewAttachment] =
    createSignal<ParsedAttachment | null>(null);
  const [nestedLoadError, setNestedLoadError] = createSignal<string | null>(
    null,
  );

  const filePath = () => {
    const doc = props.ctx.doc();
    return doc ? getDocPath(doc) : "";
  };

  const fileName = () => props.ctx.doc()?.name ?? "";

  const fileUrl = () => {
    const path = filePath();
    return path ? buildWorkspaceFileUrl(path) : "";
  };

  const activeEntry = createMemo<EmailFrameEntry | null>(() => {
    const stack = emailStack();
    return stack.length > 0 ? stack[stack.length - 1]! : null;
  });

  const activeEmail = createMemo<ParsedEmail | null>(
    () => activeEntry()?.email ?? null,
  );

  const hasBothBodies = createMemo(() => {
    const email = activeEmail();
    return Boolean(email?.html && email?.text);
  });

  const effectiveBodyMode = createMemo<BodyViewMode | "empty">(() => {
    const email = activeEmail();
    if (!email) return "empty";
    if (bodyMode() === "html" && email.html) return "html";
    if (bodyMode() === "text" && email.text) return "text";
    if (email.html) return "html";
    if (email.text) return "text";
    return "empty";
  });

  const sanitizedHtml = createMemo(() => {
    const email = activeEmail();
    if (!email?.html) return null;
    return prepareEmailHtml(email.html, email.cidMap, {
      allowRemoteImages: allowRemoteImages(),
      darkMode: darkSurface(),
      zoom: zoom(),
    });
  });

  const visibleAttachments = createMemo<ParsedAttachment[]>(() => {
    const email = activeEmail();
    if (!email) return [];
    const mode = effectiveBodyMode();
    const sanitized = sanitizedHtml();
    if (mode === "html" && sanitized) {
      return email.allParts.filter(
        (part) =>
          !(
            part.related &&
            part.contentId &&
            sanitized.referencedCids.has(part.contentId)
          ),
      );
    }
    return email.allParts;
  });

  const filteredHeaders = createMemo(() => {
    const email = activeEmail();
    if (!email) return [];
    const q = headersFilter().trim().toLowerCase();
    if (!q) return email.headers;
    return email.headers.filter(
      (h) =>
        h.originalKey.toLowerCase().includes(q) ||
        h.value.toLowerCase().includes(q),
    );
  });

  const disposeStack = (stack: readonly EmailFrameEntry[]) => {
    for (const entry of stack) {
      entry.email.dispose();
    }
  };

  const resetViewStateForEmail = (email: ParsedEmail | null) => {
    setBodyMode(email?.html ? "html" : "text");
    setAllowRemoteImages(false);
    setHeadersOpen(false);
    setHeadersFilter("");
    setRecipientsExpanded(false);
    setPreviewAttachment(null);
    setNestedLoadError(null);
    if (scrollEl) {
      scrollEl.scrollTop = 0;
    }
  };

  const copyText = (key: string, text: string) => {
    if (!text) return;
    void navigator.clipboard
      ?.writeText(text)
      .then(() => {
        setCopiedKey(key);
        if (copyFeedbackTimer !== null) {
          window.clearTimeout(copyFeedbackTimer);
        }
        copyFeedbackTimer = window.setTimeout(() => {
          copyFeedbackTimer = null;
          setCopiedKey((curr) => (curr === key ? null : curr));
        }, 1500);
      })
      .catch(() => undefined);
  };

  const downloadAttachment = (att: ParsedAttachment) => {
    const link = document.createElement("a");
    link.href = att.blobUrl;
    link.download = att.filename;
    link.rel = "noopener noreferrer";
    document.body.appendChild(link);
    link.click();
    link.remove();
  };

  const openNestedEml = async (att: ParsedAttachment) => {
    setNestedLoadError(null);
    try {
      const parsed = await parseEmlBuffer(att.bytes);
      const label = parsed.subject || att.filename;
      setEmailStack((prev) => [...prev, { label, email: parsed }]);
      resetViewStateForEmail(parsed);
    } catch (err) {
      setNestedLoadError(
        err instanceof Error ? err.message : "Failed to parse attached message",
      );
    }
  };

  const navigateStackTo = (targetIndex: number) => {
    const current = emailStack();
    if (targetIndex < 0 || targetIndex >= current.length - 1) return;
    const kept = current.slice(0, targetIndex + 1);
    const removed = current.slice(targetIndex + 1);
    disposeStack(removed);
    setEmailStack(kept);
    resetViewStateForEmail(kept[kept.length - 1]?.email ?? null);
  };

  const handleAttachmentPrimaryClick = (att: ParsedAttachment) => {
    if (att.isNestedEml) {
      void openNestedEml(att);
      return;
    }
    if (att.isImage || att.isText || att.isPdf) {
      setPreviewAttachment(att);
      return;
    }
    downloadAttachment(att);
  };

  const stepZoom = (delta: number) => {
    setZoom((prev) => {
      const next = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, prev + delta));
      return Math.round(next * 100) / 100;
    });
  };

  const handlePrint = () => {
    if (effectiveBodyMode() === "html" && printHtmlFrame) {
      printHtmlFrame();
    } else {
      window.print();
    }
  };

  const copyAllHeaders = () => {
    const email = activeEmail();
    if (!email) return;
    const text = email.headers
      .map((h) => `${h.originalKey}: ${h.value}`)
      .join("\n");
    copyText("all-headers", text);
  };

  // Track file stat when switching files
  createEffect(
    () => filePath(),
    (path) => {
      lastFileStat = null;
      setFileSize(null);
      setZoom(1);
      if (!path) return;
      let cancelled = false;
      void getTransport()
        .statFile(path)
        .then((info) => {
          if (!cancelled) {
            lastFileStat = info;
            setFileSize(info.size);
          }
        })
        .catch(() => undefined);
      return () => {
        cancelled = true;
      };
    },
  );

  // Watch for external disk edits to the active .eml file
  const checkDiskStatAndReload = () => {
    const path = filePath();
    if (!path) return;
    void getTransport()
      .statFile(path)
      .then((info) => {
        if (
          lastFileStat &&
          (info.mtimeMs !== lastFileStat.mtimeMs ||
            info.size !== lastFileStat.size)
        ) {
          lastFileStat = info;
          setFileSize(info.size);
          setReloadToken((t) => t + 1);
        } else if (!lastFileStat) {
          lastFileStat = info;
          setFileSize(info.size);
        }
      })
      .catch(() => undefined);
  };

  createEffect(
    () => props.ctx.doc()?.diskRevision ?? 0,
    () => {
      checkDiskStatAndReload();
    },
    { defer: true },
  );

  onSettled(() => {
    const transport = getTransport();
    const unsubscribe = transport.onWorkspaceChanged(() => {
      checkDiskStatAndReload();
    });
    return () => unsubscribe();
  });

  // Fetch & parse raw EML bytes whenever URL or reloadToken changes
  createEffect(
    () => ({
      url: fileUrl(),
      name: fileName(),
      reload: reloadToken(),
    }),
    ({ url, name, reload }) => {
      setErrorMessage(null);
      if (!url) {
        disposeStack(emailStack());
        setEmailStack([]);
        setLoading(false);
        return;
      }

      if (reload === 0 || emailStack().length === 0) {
        setLoading(true);
      }

      let cancelled = false;
      const cacheBustedUrl = reload > 0 ? `${url}?v=${reload}` : url;

      void fetch(cacheBustedUrl)
        .then(async (res) => {
          if (!res.ok) {
            throw new Error(`HTTP ${res.status} while reading email file`);
          }
          return res.arrayBuffer();
        })
        .then(async (buffer) => {
          if (cancelled) return;
          const parsed = await parseEmlBuffer(buffer);
          if (cancelled) {
            parsed.dispose();
            return;
          }
          disposeStack(emailStack());
          const rootLabel = parsed.subject || name || "Message";
          setEmailStack([{ label: rootLabel, email: parsed }]);
          resetViewStateForEmail(parsed);
          setLoading(false);
        })
        .catch((err: unknown) => {
          if (cancelled) return;
          disposeStack(emailStack());
          setEmailStack([]);
          setErrorMessage(
            err instanceof Error ? err.message : "Unable to parse .eml file",
          );
          setLoading(false);
        });

      return () => {
        cancelled = true;
      };
    },
  );

  // Sync status bar items
  createEffect(
    () => ({
      email: activeEmail(),
      size: fileSize(),
      mode: effectiveBodyMode(),
      both: hasBothBodies(),
      attCount: visibleAttachments().length,
      z: zoom(),
    }),
    ({ email, size, mode, both, attCount, z }) => {
      const items: StatusItem[] = [];
      if (size !== null) {
        items.push({ id: "eml-size", label: formatFileSize(size) });
      }
      if (email) {
        const modeLabel =
          mode === "html"
            ? "HTML"
            : mode === "text"
              ? "Plain text"
              : "Empty body";
        items.push({
          id: "eml-mode",
          label: modeLabel,
          title: both ? "Switch between HTML and Plain text view" : undefined,
          onClick: both
            ? () => setBodyMode((m) => (m === "html" ? "text" : "html"))
            : undefined,
        });
        if (attCount > 0) {
          items.push({
            id: "eml-attachments",
            label: `${attCount} ${attCount === 1 ? "attachment" : "attachments"}`,
            title: "Scroll to attachments",
            onClick: () =>
              attachmentsEl?.scrollIntoView({
                behavior: "smooth",
                block: "nearest",
              }),
          });
        }
        if (z !== 1) {
          items.push({
            id: "eml-zoom",
            label: `${Math.round(z * 100)}%`,
            title: "Reset zoom to 100%",
            onClick: () => setZoom(1),
          });
        }
      }
      props.ctx.setStatusItems(items);
      return () => {
        props.ctx.setStatusItems([]);
      };
    },
  );

  // Keyboard shortcuts & cleanup on unmount (scoped to focused pane)
  onSettled(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (!props.ctx.isActivePane()) return;
      if (!(e.metaKey || e.ctrlKey)) return;
      if (e.key === "=" || e.key === "+") {
        e.preventDefault();
        stepZoom(ZOOM_STEP);
      } else if (e.key === "-") {
        e.preventDefault();
        stepZoom(-ZOOM_STEP);
      } else if (e.key === "0") {
        e.preventDefault();
        setZoom(1);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      if (copyFeedbackTimer !== null) {
        window.clearTimeout(copyFeedbackTimer);
      }
      disposeStack(emailStack());
      props.ctx.setStatusItems([]);
    };
  });

  const renderAddressChips = (addresses: ParsedAddress[], fieldKey: string) => {
    const visible = () =>
      recipientsExpanded() || addresses.length <= RECIPIENT_COLLAPSE_LIMIT
        ? addresses
        : addresses.slice(0, RECIPIENT_COLLAPSE_LIMIT);
    const hiddenCount = () => addresses.length - visible().length;

    return (
      <div class="eml-address-list">
        <For each={visible()}>
          {(addr, idx) => {
            const key = `${fieldKey}-${idx()}`;
            const isCopied = () => copiedKey() === key;
            const copyTarget = addr.address || addr.name;
            return (
              <button
                type="button"
                class={{ "eml-address-chip": true, "is-copied": isCopied() }}
                title={`Click to copy ${formatAddressDisplay(addr)}`}
                onClick={() => copyText(key, copyTarget)}
              >
                <Show when={addr.name}>
                  <span class="eml-address-name">{addr.name}</span>
                </Show>
                <Show when={addr.address}>
                  <span class="eml-address-addr">
                    {addr.name ? `<${addr.address}>` : addr.address}
                  </span>
                </Show>
                <Show when={isCopied()}>
                  <span class="eml-copied-tag">Copied</span>
                </Show>
              </button>
            );
          }}
        </For>
        <Show when={hiddenCount() > 0}>
          <button
            type="button"
            class="eml-address-more"
            onClick={() => setRecipientsExpanded(true)}
          >
            +{hiddenCount()} more
          </button>
        </Show>
      </div>
    );
  };

  return (
    <div class="eml-viewer">
      <div class="eml-toolbar" role="toolbar" aria-label="Email controls">
        <div class="eml-toolbar-group">
          <Show when={hasBothBodies()}>
            <div
              class="eml-segmented"
              role="tablist"
              aria-label="Email body format"
            >
              <button
                type="button"
                role="tab"
                aria-selected={
                  effectiveBodyMode() === "html" ? "true" : "false"
                }
                class={{
                  "eml-seg-btn": true,
                  "is-active": effectiveBodyMode() === "html",
                }}
                onClick={() => setBodyMode("html")}
              >
                HTML
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={
                  effectiveBodyMode() === "text" ? "true" : "false"
                }
                class={{
                  "eml-seg-btn": true,
                  "is-active": effectiveBodyMode() === "text",
                }}
                onClick={() => setBodyMode("text")}
              >
                Text
              </button>
            </div>
            <span class="eml-toolbar-sep" />
          </Show>

          <button
            type="button"
            class={{ "eml-tool-btn": true, "is-active": headersOpen() }}
            title="Toggle raw email headers"
            disabled={!activeEmail()}
            onClick={() => setHeadersOpen((v) => !v)}
          >
            <EmlHeadersIcon />
          </button>

          <Show when={visibleAttachments().length > 0}>
            <button
              type="button"
              class="eml-toolbar-pill"
              title="Jump to attachments"
              onClick={() =>
                attachmentsEl?.scrollIntoView({
                  behavior: "smooth",
                  block: "nearest",
                })
              }
            >
              <EmlPaperclipIcon size={13} />
              <span>{visibleAttachments().length}</span>
            </button>
          </Show>
        </div>

        <div class="eml-toolbar-group">
          <button
            type="button"
            class="eml-tool-btn"
            title="Zoom out (Ctrl/Cmd + -)"
            disabled={!activeEmail() || zoom() <= MIN_ZOOM}
            onClick={() => stepZoom(-ZOOM_STEP)}
          >
            <EmlMinusIcon />
          </button>
          <button
            type="button"
            class="eml-zoom-readout"
            title="Reset zoom to 100% (Ctrl/Cmd + 0)"
            disabled={!activeEmail()}
            onClick={() => setZoom(1)}
          >
            {Math.round(zoom() * 100)}%
          </button>
          <button
            type="button"
            class="eml-tool-btn"
            title="Zoom in (Ctrl/Cmd + +)"
            disabled={!activeEmail() || zoom() >= MAX_ZOOM}
            onClick={() => stepZoom(ZOOM_STEP)}
          >
            <EmlPlusIcon />
          </button>
        </div>

        <div class="eml-toolbar-group">
          <Show
            when={
              effectiveBodyMode() === "html" &&
              sanitizedHtml()?.hasRemoteResources
            }
          >
            <button
              type="button"
              class={{
                "eml-tool-btn": true,
                "is-active": allowRemoteImages(),
              }}
              title={
                allowRemoteImages()
                  ? "Block remote images"
                  : "Load remote images"
              }
              onClick={() => setAllowRemoteImages((v) => !v)}
            >
              <EmlImageIcon />
            </button>
          </Show>

          <Show when={effectiveBodyMode() === "html"}>
            <button
              type="button"
              class={{
                "eml-tool-btn": true,
                "is-active": darkSurface(),
              }}
              title="Toggle dark reading surface for HTML email"
              onClick={() => setDarkSurface((v) => !v)}
            >
              <EmlDarkSurfaceIcon />
            </button>
          </Show>

          <button
            type="button"
            class="eml-tool-btn"
            title="Print email"
            disabled={!activeEmail()}
            onClick={handlePrint}
          >
            <EmlPrintIcon />
          </button>
        </div>
      </div>

      <Show when={emailStack().length > 1}>
        <div class="eml-nested-bar">
          <button
            type="button"
            class="eml-nested-back"
            onClick={() => navigateStackTo(emailStack().length - 2)}
          >
            <EmlBackIcon size={13} />
            <span>Back</span>
          </button>
          <div class="eml-nested-trail">
            <For each={emailStack()}>
              {(entry, idx) => (
                <>
                  <Show when={idx() > 0}>
                    <span class="eml-nested-sep">›</span>
                  </Show>
                  <button
                    type="button"
                    class={{
                      "eml-nested-crumb": true,
                      "is-current": idx() === emailStack().length - 1,
                    }}
                    disabled={idx() === emailStack().length - 1}
                    onClick={() => navigateStackTo(idx())}
                  >
                    {entry.label}
                  </button>
                </>
              )}
            </For>
          </div>
        </div>
      </Show>

      <Show
        when={
          effectiveBodyMode() === "html" &&
          sanitizedHtml()?.hasRemoteResources &&
          !allowRemoteImages()
        }
      >
        <div class="eml-privacy-banner">
          <div class="eml-privacy-msg">
            <EmlShieldIcon size={14} />
            <span>Remote images are blocked to protect your privacy.</span>
          </div>
          <button
            type="button"
            class="subtle-btn eml-privacy-btn"
            onClick={() => setAllowRemoteImages(true)}
          >
            Load remote images
          </button>
        </div>
      </Show>

      <Show when={nestedLoadError()}>
        {(err) => (
          <div class="eml-error-banner">
            <span>Unable to open attached message: {err()}</span>
            <button
              type="button"
              class="eml-banner-dismiss"
              onClick={() => setNestedLoadError(null)}
            >
              Dismiss
            </button>
          </div>
        )}
      </Show>

      <div
        ref={(el) => {
          scrollEl = el;
        }}
        class="eml-scroll"
      >
        <Show when={loading()}>
          <div class="eml-state-view">
            <p class="media-fallback-hint">Loading email…</p>
          </div>
        </Show>

        <Show when={!loading() && errorMessage()}>
          {(err) => (
            <div class="eml-state-view">
              <p class="media-fallback-title">Unable to display email</p>
              <p class="media-fallback-hint">{err()}</p>
            </div>
          )}
        </Show>

        <Show when={!loading() && activeEmail()} keyed>
          {(email) => (
            <div class="eml-document">
              <header class="eml-header-card">
                <h1
                  class={{
                    "eml-subject": true,
                    "is-empty": !email.subject,
                  }}
                >
                  {email.subject || "(No subject)"}
                </h1>

                <div class="eml-sender-row">
                  <div class="eml-avatar" aria-hidden="true">
                    {getAvatarInitials(email.from)}
                  </div>
                  <div class="eml-sender-meta">
                    <div class="eml-sender-primary">
                      <Show
                        when={email.from.length > 0}
                        fallback={
                          <span class="eml-sender-unknown">Unknown sender</span>
                        }
                      >
                        <For each={email.from}>
                          {(sender, idx) => {
                            const key = `from-${idx()}`;
                            const isCopied = () => copiedKey() === key;
                            return (
                              <>
                                <Show when={idx() > 0}>
                                  <span class="eml-sender-comma">, </span>
                                </Show>
                                <button
                                  type="button"
                                  class="eml-sender-btn"
                                  title={`Click to copy ${formatAddressDisplay(sender)}`}
                                  onClick={() =>
                                    copyText(key, sender.address || sender.name)
                                  }
                                >
                                  <span class="eml-sender-name">
                                    {sender.name || sender.address}
                                  </span>
                                  <Show when={sender.name && sender.address}>
                                    <span class="eml-sender-email">
                                      &lt;{sender.address}&gt;
                                    </span>
                                  </Show>
                                  <Show when={isCopied()}>
                                    <span class="eml-copied-tag">Copied</span>
                                  </Show>
                                </button>
                              </>
                            );
                          }}
                        </For>
                      </Show>
                    </div>

                    <Show when={email.dateObj || email.rawDate}>
                      <time
                        class="eml-date"
                        datetime={email.dateIso ?? undefined}
                        title={formatEmailDateFull(
                          email.dateObj,
                          email.rawDate,
                        )}
                      >
                        {formatEmailDateShort(email.dateObj, email.rawDate)}
                      </time>
                    </Show>
                  </div>
                </div>

                <Show
                  when={
                    email.to.length > 0 ||
                    email.cc.length > 0 ||
                    email.bcc.length > 0 ||
                    email.replyTo.length > 0 ||
                    email.sender !== null
                  }
                >
                  <div class="eml-recipients">
                    <Show when={email.sender}>
                      {(sender) => (
                        <div class="eml-recipient-row">
                          <span class="eml-recipient-label">Sender</span>
                          {renderAddressChips([sender()], "sender")}
                        </div>
                      )}
                    </Show>
                    <Show when={email.to.length > 0}>
                      <div class="eml-recipient-row">
                        <span class="eml-recipient-label">To</span>
                        {renderAddressChips(email.to, "to")}
                      </div>
                    </Show>
                    <Show when={email.cc.length > 0}>
                      <div class="eml-recipient-row">
                        <span class="eml-recipient-label">Cc</span>
                        {renderAddressChips(email.cc, "cc")}
                      </div>
                    </Show>
                    <Show when={email.bcc.length > 0}>
                      <div class="eml-recipient-row">
                        <span class="eml-recipient-label">Bcc</span>
                        {renderAddressChips(email.bcc, "bcc")}
                      </div>
                    </Show>
                    <Show when={email.replyTo.length > 0}>
                      <div class="eml-recipient-row">
                        <span class="eml-recipient-label">Reply-To</span>
                        {renderAddressChips(email.replyTo, "replyto")}
                      </div>
                    </Show>
                  </div>
                </Show>

                <Show when={headersOpen()}>
                  <div class="eml-headers-drawer">
                    <div class="eml-headers-bar">
                      <span class="eml-headers-title">
                        Headers ({email.headers.length})
                      </span>
                      <div class="eml-headers-controls">
                        <input
                          type="text"
                          class="eml-headers-filter"
                          placeholder="Filter headers…"
                          value={headersFilter()}
                          onInput={(e) =>
                            setHeadersFilter(e.currentTarget.value)
                          }
                        />
                        <button
                          type="button"
                          class="subtle-btn eml-headers-copy-btn"
                          onClick={copyAllHeaders}
                        >
                          <Show
                            when={copiedKey() === "all-headers"}
                            fallback={<EmlCopyIcon size={12} />}
                          >
                            <EmlCheckIcon size={12} />
                          </Show>
                          <span>
                            {copiedKey() === "all-headers" ? "Copied" : "Copy"}
                          </span>
                        </button>
                      </div>
                    </div>

                    <div class="eml-headers-table">
                      <For
                        each={filteredHeaders()}
                        fallback={
                          <div class="eml-headers-empty">
                            No matching headers
                          </div>
                        }
                      >
                        {(header) => (
                          <div class="eml-header-row">
                            <span class="eml-header-key">
                              {header.originalKey}
                            </span>
                            <span class="eml-header-val">{header.value}</span>
                          </div>
                        )}
                      </For>
                    </div>
                  </div>
                </Show>

                <Show when={visibleAttachments().length > 0}>
                  <div
                    ref={(el) => {
                      attachmentsEl = el;
                    }}
                    class="eml-attachments-section"
                  >
                    <div class="eml-attachments-label">
                      <EmlPaperclipIcon size={13} />
                      <span>
                        {visibleAttachments().length}{" "}
                        {visibleAttachments().length === 1
                          ? "Attachment"
                          : "Attachments"}
                      </span>
                    </div>
                    <div class="eml-attachments-grid">
                      <For each={visibleAttachments()}>
                        {(att) => {
                          const canPreview =
                            att.isImage ||
                            att.isText ||
                            att.isPdf ||
                            att.isNestedEml;
                          return (
                            <div class="eml-attachment-card">
                              <button
                                type="button"
                                class="eml-attachment-main"
                                title={
                                  att.isNestedEml
                                    ? `Open message: ${att.filename}`
                                    : canPreview
                                      ? `Preview ${att.filename}`
                                      : `Save ${att.filename}`
                                }
                                onClick={() =>
                                  handleAttachmentPrimaryClick(att)
                                }
                              >
                                <span class="eml-attachment-icon">
                                  {renderFileTypeIcon(att.filename)}
                                </span>
                                <span class="eml-attachment-info">
                                  <span class="eml-attachment-name">
                                    {att.filename}
                                  </span>
                                  <span class="eml-attachment-meta">
                                    {formatFileSize(att.size)}
                                    <Show when={att.isNestedEml}>
                                      {" · Message"}
                                    </Show>
                                  </span>
                                </span>
                              </button>
                              <div class="eml-attachment-actions">
                                <Show when={canPreview}>
                                  <button
                                    type="button"
                                    class="eml-att-action-btn"
                                    title={
                                      att.isNestedEml
                                        ? "Open message"
                                        : "Preview"
                                    }
                                    onClick={() =>
                                      handleAttachmentPrimaryClick(att)
                                    }
                                  >
                                    <EmlEyeIcon size={13} />
                                  </button>
                                </Show>
                                <button
                                  type="button"
                                  class="eml-att-action-btn"
                                  title={`Save ${att.filename}`}
                                  onClick={() => downloadAttachment(att)}
                                >
                                  <EmlDownloadIcon size={13} />
                                </button>
                              </div>
                            </div>
                          );
                        }}
                      </For>
                    </div>
                  </div>
                </Show>
              </header>

              <section class="eml-body-card">
                <Show when={effectiveBodyMode() === "html" && sanitizedHtml()}>
                  {(sanitized) => (
                    <HtmlEmailFrame
                      srcdoc={sanitized().srcdoc}
                      darkMode={darkSurface()}
                      registerPrintHandler={(fn) => {
                        printHtmlFrame = fn;
                      }}
                    />
                  )}
                </Show>

                <Show when={effectiveBodyMode() === "text" && email.text}>
                  {(text) => <PlainTextBody text={text()} zoom={zoom()} />}
                </Show>

                <Show when={effectiveBodyMode() === "empty"}>
                  <div class="eml-empty-body">
                    This message has no text or HTML body content.
                  </div>
                </Show>
              </section>
            </div>
          )}
        </Show>
      </div>

      <Show when={previewAttachment()}>
        {(att) => (
          <AttachmentPreviewModal
            attachment={att()}
            onClose={() => setPreviewAttachment(null)}
            onDownload={downloadAttachment}
          />
        )}
      </Show>
    </div>
  );
}
