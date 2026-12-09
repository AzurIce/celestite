import { createMemo, onSettled, Show } from "solid-js";
import { CloseIcon } from "../../components/Icons";
import { formatFileSize } from "../media";
import { EmlDownloadIcon } from "./EmlIcons";
import type { ParsedAttachment } from "./parser";

interface AttachmentPreviewModalProps {
  attachment: ParsedAttachment;
  onClose: () => void;
  onDownload: (att: ParsedAttachment) => void;
}

const MAX_TEXT_PREVIEW_BYTES = 512 * 1024;

export function AttachmentPreviewModal(props: AttachmentPreviewModalProps) {
  const decodedText = createMemo(() => {
    if (!props.attachment.isText) return null;
    const slice =
      props.attachment.bytes.byteLength > MAX_TEXT_PREVIEW_BYTES
        ? props.attachment.bytes.subarray(0, MAX_TEXT_PREVIEW_BYTES)
        : props.attachment.bytes;
    try {
      return new TextDecoder("utf-8", { fatal: false }).decode(slice);
    } catch {
      return "";
    }
  });

  const isTruncated = () =>
    props.attachment.isText &&
    props.attachment.bytes.byteLength > MAX_TEXT_PREVIEW_BYTES;

  onSettled(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        props.onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  });

  return (
    <div
      class="eml-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={`Preview ${props.attachment.filename}`}
      onClick={(e) => {
        if (e.target === e.currentTarget) {
          props.onClose();
        }
      }}
    >
      <div class="eml-modal">
        <div class="eml-modal-header">
          <div class="eml-modal-title-group">
            <span class="eml-modal-title">{props.attachment.filename}</span>
            <span class="eml-modal-meta">
              {props.attachment.mimeType} ·{" "}
              {formatFileSize(props.attachment.size)}
            </span>
          </div>
          <div class="eml-modal-actions">
            <button
              type="button"
              class="subtle-btn eml-modal-btn"
              onClick={() => props.onDownload(props.attachment)}
            >
              <EmlDownloadIcon size={13} />
              <span>Save</span>
            </button>
            <button
              type="button"
              class="eml-tool-btn"
              title="Close (Esc)"
              onClick={props.onClose}
            >
              <CloseIcon size={14} />
            </button>
          </div>
        </div>

        <div class="eml-modal-body">
          <Show when={props.attachment.isImage}>
            <div class="eml-modal-image-wrap">
              <img
                class="eml-modal-image"
                src={props.attachment.blobUrl}
                alt={props.attachment.filename}
              />
            </div>
          </Show>

          <Show when={props.attachment.isText}>
            <div class="eml-modal-text-wrap">
              <Show when={isTruncated()}>
                <div class="eml-modal-truncated-note">
                  Showing first {formatFileSize(MAX_TEXT_PREVIEW_BYTES)} of{" "}
                  {formatFileSize(props.attachment.size)}. Save file to view
                  full content.
                </div>
              </Show>
              <pre class="eml-modal-pre">{decodedText()}</pre>
            </div>
          </Show>

          <Show when={props.attachment.isPdf}>
            <iframe
              class="eml-modal-pdf"
              title={props.attachment.filename}
              src={props.attachment.blobUrl}
            />
          </Show>
        </div>
      </div>
    </div>
  );
}
