import { createMemo, createSignal, For, onSettled, Show } from "solid-js";
import { Portal } from "@solidjs/web";
import type {
  PickVaultIconResult,
  RecentWorkspace,
  VaultAppearance,
  VaultColorId,
  VaultIconSpec,
  VaultPresetIcon,
} from "@shared/ipc";
import {
  getVaultDisplayName,
  getVaultMonogram,
  sanitizeAlias,
  sanitizeShortLabel,
  VAULT_COLOR_IDS,
  VAULT_PRESET_ICONS,
} from "@shared/vaultRail";
import {
  CheckIcon,
  CloseIcon,
  FolderIcon,
  ResetIcon,
  VaultPresetIconGlyph,
} from "../components/Icons";

const COLOR_LABELS: Record<VaultColorId, string> = {
  neutral: "Neutral",
  slate: "Slate",
  blue: "Blue",
  indigo: "Indigo",
  teal: "Teal",
  sage: "Sage",
  amber: "Amber",
  terracotta: "Terracotta",
  rose: "Rose",
  plum: "Plum",
};

const PRESET_LABELS: Record<VaultPresetIcon, string> = {
  book: "Book",
  code: "Code",
  crystal: "Crystal",
  layers: "Layers",
  terminal: "Terminal",
  compass: "Compass",
  gamepad: "Gamepad",
  globe: "Globe",
  database: "Database",
  cpu: "CPU",
  feather: "Feather",
  folder: "Folder",
};

export interface VaultTileVisualProps {
  name: string;
  alias?: string;
  shortLabel?: string;
  icon?: VaultIconSpec;
  autoIconDataUrl?: string;
  customIconDataUrl?: string;
  iconSize?: number;
}

export function resolveVaultImageUrl(props: {
  icon?: VaultIconSpec;
  autoIconDataUrl?: string;
  customIconDataUrl?: string;
}): string | undefined {
  const mode = props.icon?.kind ?? "auto";
  if (mode === "image") {
    return props.customIconDataUrl || props.autoIconDataUrl;
  }
  if (mode === "auto") {
    return props.autoIconDataUrl;
  }
  return undefined;
}

export function VaultTileVisual(props: VaultTileVisualProps) {
  const displayName = () => getVaultDisplayName(props);
  const monogram = () => getVaultMonogram(displayName(), props.shortLabel);
  const isCompactMonogram = () => Array.from(monogram()).length >= 3;
  const mode = () => props.icon?.kind ?? "auto";
  const imageUrl = () => resolveVaultImageUrl(props);

  return (
    <Show
      when={mode() === "preset" && props.icon?.kind === "preset"}
      fallback={
        <Show
          when={imageUrl()}
          fallback={
            <span
              class={{
                "vault-rail-monogram": true,
                "is-compact": isCompactMonogram(),
              }}
            >
              {monogram()}
            </span>
          }
        >
          {(src) => (
            <img class="vault-rail-img" src={src()} alt="" draggable={false} />
          )}
        </Show>
      }
    >
      <VaultPresetIconGlyph
        name={props.icon?.kind === "preset" ? props.icon.name : "crystal"}
        size={props.iconSize ?? 15}
      />
    </Show>
  );
}

function getFileBaseName(filePath: string): string {
  const cleaned = filePath.replace(/\\/g, "/");
  const idx = cleaned.lastIndexOf("/");
  return idx >= 0 ? cleaned.slice(idx + 1) : cleaned;
}

function clampPopoverPosition(
  el: HTMLDivElement,
  anchorX: number,
  anchorY: number,
) {
  const pad = 10;
  const rect = el.getBoundingClientRect();
  const maxLeft = Math.max(pad, window.innerWidth - rect.width - pad);
  const maxTop = Math.max(pad, window.innerHeight - rect.height - pad);
  const left = Math.max(pad, Math.min(anchorX, maxLeft));
  const top = Math.max(pad, Math.min(anchorY - 18, maxTop));
  el.style.left = `${left}px`;
  el.style.top = `${top}px`;
}

interface VaultCustomizePopoverProps {
  vault: RecentWorkspace;
  anchorX: number;
  anchorY: number;
  onSave: (appearance: VaultAppearance) => void;
  onPickImage: () => Promise<PickVaultIconResult>;
  onClose: () => void;
}

type IconModeTab = "auto" | "monogram" | "preset" | "image";

export function VaultCustomizePopover(props: VaultCustomizePopoverProps) {
  let popoverEl: HTMLDivElement | undefined;

  const initialIcon = props.vault.icon;
  const [alias, setAlias] = createSignal(props.vault.alias ?? "");
  const [shortLabel, setShortLabel] = createSignal(
    props.vault.shortLabel ?? "",
  );
  const [color, setColor] = createSignal<VaultColorId>(
    props.vault.color ?? "neutral",
  );
  const [iconMode, setIconMode] = createSignal<IconModeTab>(
    initialIcon?.kind ?? "auto",
  );
  const [presetName, setPresetName] = createSignal<VaultPresetIcon>(
    initialIcon?.kind === "preset" ? initialIcon.name : "crystal",
  );
  const [imagePath, setImagePath] = createSignal<string>(
    initialIcon?.kind === "image" ? initialIcon.path : "",
  );
  const [imageDataUrl, setImageDataUrl] = createSignal<string | undefined>(
    props.vault.customIconDataUrl,
  );
  const [imageError, setImageError] = createSignal<string | null>(null);
  const [pickingImage, setPickingImage] = createSignal(false);

  const buildIconSpec = (): VaultIconSpec | undefined => {
    switch (iconMode()) {
      case "auto":
        return undefined;
      case "monogram":
        return { kind: "monogram" };
      case "preset":
        return { kind: "preset", name: presetName() };
      case "image":
        return imagePath() ? { kind: "image", path: imagePath() } : undefined;
    }
  };

  const buildAppearance = (): VaultAppearance => {
    const next: VaultAppearance = {};
    const cleanAlias = sanitizeAlias(alias());
    if (cleanAlias) next.alias = cleanAlias;
    const cleanShort = sanitizeShortLabel(shortLabel());
    if (cleanShort) next.shortLabel = cleanShort;
    if (color() !== "neutral") next.color = color();
    const icon = buildIconSpec();
    if (icon) next.icon = icon;
    return next;
  };

  const commit = () => {
    props.onSave(buildAppearance());
  };

  const handleReset = () => {
    setAlias("");
    setShortLabel("");
    setColor("neutral");
    setIconMode("auto");
    setPresetName("crystal");
    setImagePath("");
    setImageDataUrl(undefined);
    setImageError(null);
    props.onSave({});
  };

  const handleChooseImage = async () => {
    if (pickingImage()) return;
    setPickingImage(true);
    setImageError(null);
    try {
      const result = await props.onPickImage();
      if (result.kind === "selected") {
        setImagePath(result.path);
        setImageDataUrl(result.dataUrl);
        setIconMode("image");
        commit();
      } else if (result.kind === "error") {
        setImageError(result.message);
      }
    } finally {
      setPickingImage(false);
    }
  };

  const previewMonogramPlaceholder = createMemo(() =>
    getVaultMonogram(alias().trim() || props.vault.name),
  );

  const previewDisplayName = createMemo(
    () => alias().trim() || props.vault.name,
  );

  const hasCustomizations = createMemo(
    () =>
      alias().trim().length > 0 ||
      shortLabel().trim().length > 0 ||
      color() !== "neutral" ||
      iconMode() !== "auto",
  );

  onSettled(() => {
    if (popoverEl) {
      clampPopoverPosition(popoverEl, props.anchorX, props.anchorY);
    }

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        commit();
        props.onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  });

  return (
    <Portal>
      <div
        class="vault-popover-backdrop"
        onMouseDown={(e) => {
          if (e.target === e.currentTarget) {
            commit();
            props.onClose();
          }
        }}
      >
        <div
          ref={(el) => {
            popoverEl = el;
          }}
          class="vault-popover"
          role="dialog"
          aria-modal="true"
          aria-label={`Customize ${props.vault.name}`}
          style={{ left: `${props.anchorX}px`, top: `${props.anchorY}px` }}
          onContextMenu={(e) => e.preventDefault()}
        >
          <div class="vault-popover-header">
            <div
              class="vault-popover-preview"
              data-vault-color={color()}
              aria-hidden="true"
            >
              <VaultTileVisual
                name={props.vault.name}
                alias={alias()}
                shortLabel={shortLabel()}
                icon={buildIconSpec()}
                autoIconDataUrl={props.vault.autoIconDataUrl}
                customIconDataUrl={imageDataUrl()}
                iconSize={17}
              />
            </div>
            <div class="vault-popover-title-group">
              <div class="vault-popover-title">{previewDisplayName()}</div>
              <div class="vault-popover-subtitle">
                {props.vault.displayPath}
              </div>
            </div>
            <button
              type="button"
              class="icon-btn vault-popover-close"
              aria-label="Close"
              onClick={() => {
                commit();
                props.onClose();
              }}
            >
              <CloseIcon size={12} />
            </button>
          </div>

          <div class="vault-popover-body">
            <div class="vault-popover-row-split">
              <label class="vault-popover-field vault-popover-field-grow">
                <span class="vault-popover-label">Display alias</span>
                <input
                  type="text"
                  class="vault-popover-input"
                  value={alias()}
                  placeholder={props.vault.name}
                  maxlength={64}
                  onInput={(e) => setAlias(e.currentTarget.value)}
                  onBlur={() => commit()}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      commit();
                      props.onClose();
                    }
                  }}
                />
              </label>

              <label class="vault-popover-field vault-popover-field-short">
                <span class="vault-popover-label">Label</span>
                <input
                  type="text"
                  class="vault-popover-input is-centered"
                  value={shortLabel()}
                  placeholder={previewMonogramPlaceholder()}
                  maxlength={6}
                  onInput={(e) => {
                    const limited = Array.from(e.currentTarget.value)
                      .slice(0, 3)
                      .join("");
                    setShortLabel(limited);
                    if (e.currentTarget.value !== limited) {
                      e.currentTarget.value = limited;
                    }
                  }}
                  onBlur={() => commit()}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      commit();
                      props.onClose();
                    }
                  }}
                />
              </label>
            </div>

            <div class="vault-popover-field">
              <span class="vault-popover-label">Color</span>
              <div
                class="vault-swatch-row"
                role="radiogroup"
                aria-label="Color"
              >
                <For each={VAULT_COLOR_IDS}>
                  {(c) => (
                    <button
                      type="button"
                      role="radio"
                      aria-checked={color() === c ? "true" : "false"}
                      aria-label={COLOR_LABELS[c]}
                      class={{
                        "vault-swatch-btn": true,
                        "is-selected": color() === c,
                      }}
                      data-vault-color={c}
                      onClick={() => {
                        setColor(c);
                        commit();
                      }}
                    >
                      <Show when={color() === c}>
                        <CheckIcon size={10} />
                      </Show>
                    </button>
                  )}
                </For>
              </div>
            </div>

            <div class="vault-popover-field">
              <span class="vault-popover-label">Icon</span>
              <div
                class="vault-icon-mode-tabs"
                role="tablist"
                aria-label="Icon mode"
              >
                {(
                  [
                    ["auto", "Auto"],
                    ["monogram", "Label"],
                    ["preset", "Icon"],
                    ["image", "Image"],
                  ] as const
                ).map(([modeId, modeLabel]) => (
                  <button
                    type="button"
                    role="tab"
                    aria-selected={iconMode() === modeId ? "true" : "false"}
                    class={{
                      "vault-icon-mode-btn": true,
                      "is-active": iconMode() === modeId,
                    }}
                    onClick={() => {
                      setIconMode(modeId);
                      setImageError(null);
                      if (modeId !== "image" || imagePath()) {
                        commit();
                      }
                    }}
                  >
                    {modeLabel}
                  </button>
                ))}
              </div>

              <Show when={iconMode() === "auto"}>
                <div class="vault-popover-hint">
                  <Show
                    when={props.vault.autoIconDataUrl}
                    fallback="No project favicon detected — displaying short label."
                  >
                    {(src) => (
                      <span class="vault-popover-hint-inline">
                        <img
                          class="vault-popover-mini-logo"
                          src={src()}
                          alt=""
                        />
                        <span>Using auto-discovered project icon.</span>
                      </span>
                    )}
                  </Show>
                </div>
              </Show>

              <Show when={iconMode() === "monogram"}>
                <div class="vault-popover-hint">
                  Displays your short label (1–3 chars) or automatic monogram.
                </div>
              </Show>

              <Show when={iconMode() === "preset"}>
                <div
                  class="vault-preset-grid"
                  role="radiogroup"
                  aria-label="Preset icons"
                >
                  <For each={VAULT_PRESET_ICONS}>
                    {(iconName) => (
                      <button
                        type="button"
                        role="radio"
                        aria-checked={
                          presetName() === iconName ? "true" : "false"
                        }
                        aria-label={PRESET_LABELS[iconName]}
                        class={{
                          "vault-preset-btn": true,
                          "is-selected": presetName() === iconName,
                        }}
                        data-vault-color={color()}
                        onClick={() => {
                          setPresetName(iconName);
                          setIconMode("preset");
                          commit();
                        }}
                      >
                        <VaultPresetIconGlyph name={iconName} size={15} />
                      </button>
                    )}
                  </For>
                </div>
              </Show>

              <Show when={iconMode() === "image"}>
                <div class="vault-image-picker">
                  <button
                    type="button"
                    class="vault-popover-btn"
                    disabled={pickingImage()}
                    onClick={() => void handleChooseImage()}
                  >
                    {imagePath() ? "Change image…" : "Choose image…"}
                  </button>
                  <Show when={imagePath()}>
                    <span class="vault-image-name" title={imagePath()}>
                      {getFileBaseName(imagePath())}
                    </span>
                  </Show>
                </div>
                <Show when={imageError()}>
                  {(msg) => <div class="vault-popover-error">{msg()}</div>}
                </Show>
                <div class="vault-popover-hint">
                  SVG, PNG, JPG, WebP, or ICO up to 256 KiB.
                </div>
              </Show>
            </div>
          </div>

          <div class="vault-popover-footer">
            <button
              type="button"
              class="vault-popover-reset"
              disabled={!hasCustomizations()}
              onClick={handleReset}
            >
              <ResetIcon size={12} />
              <span>Reset</span>
            </button>
            <button
              type="button"
              class="vault-popover-btn is-primary"
              onClick={() => {
                commit();
                props.onClose();
              }}
            >
              Done
            </button>
          </div>
        </div>
      </div>
    </Portal>
  );
}

interface FolderEditPopoverProps {
  mode: "create" | "edit";
  initialName: string;
  initialColor?: VaultColorId;
  anchorX: number;
  anchorY: number;
  onSubmit: (name: string, color: VaultColorId | null) => void;
  onClose: () => void;
}

export function FolderEditPopover(props: FolderEditPopoverProps) {
  let popoverEl: HTMLDivElement | undefined;
  let inputEl: HTMLInputElement | undefined;

  const [name, setName] = createSignal(props.initialName);
  const [color, setColor] = createSignal<VaultColorId>(
    props.initialColor ?? "neutral",
  );

  const handleSubmit = () => {
    const trimmed = name().trim() || "Group";
    props.onSubmit(trimmed, color() === "neutral" ? null : color());
    props.onClose();
  };

  onSettled(() => {
    if (popoverEl) {
      clampPopoverPosition(popoverEl, props.anchorX, props.anchorY);
    }
    inputEl?.focus();
    inputEl?.select();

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
    <Portal>
      <div
        class="vault-popover-backdrop"
        onMouseDown={(e) => {
          if (e.target === e.currentTarget) {
            props.onClose();
          }
        }}
      >
        <div
          ref={(el) => {
            popoverEl = el;
          }}
          class="vault-popover is-compact"
          role="dialog"
          aria-modal="true"
          aria-label={props.mode === "create" ? "New folder" : "Edit folder"}
          style={{ left: `${props.anchorX}px`, top: `${props.anchorY}px` }}
          onContextMenu={(e) => e.preventDefault()}
        >
          <div class="vault-popover-header">
            <div
              class="vault-popover-preview"
              data-vault-color={color()}
              aria-hidden="true"
            >
              <FolderIcon size={16} />
            </div>
            <div class="vault-popover-title-group">
              <div class="vault-popover-title">
                {props.mode === "create" ? "New folder" : "Edit folder"}
              </div>
              <div class="vault-popover-subtitle">
                Group related vaults in the rail
              </div>
            </div>
            <button
              type="button"
              class="icon-btn vault-popover-close"
              aria-label="Close"
              onClick={() => props.onClose()}
            >
              <CloseIcon size={12} />
            </button>
          </div>

          <div class="vault-popover-body">
            <label class="vault-popover-field">
              <span class="vault-popover-label">Folder name</span>
              <input
                ref={(el) => {
                  inputEl = el;
                }}
                type="text"
                class="vault-popover-input"
                value={name()}
                placeholder="Group"
                maxlength={48}
                onInput={(e) => setName(e.currentTarget.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    handleSubmit();
                  }
                }}
              />
            </label>

            <div class="vault-popover-field">
              <span class="vault-popover-label">Color</span>
              <div
                class="vault-swatch-row"
                role="radiogroup"
                aria-label="Color"
              >
                <For each={VAULT_COLOR_IDS}>
                  {(c) => (
                    <button
                      type="button"
                      role="radio"
                      aria-checked={color() === c ? "true" : "false"}
                      aria-label={COLOR_LABELS[c]}
                      class={{
                        "vault-swatch-btn": true,
                        "is-selected": color() === c,
                      }}
                      data-vault-color={c}
                      onClick={() => setColor(c)}
                    >
                      <Show when={color() === c}>
                        <CheckIcon size={10} />
                      </Show>
                    </button>
                  )}
                </For>
              </div>
            </div>
          </div>

          <div class="vault-popover-footer">
            <button
              type="button"
              class="vault-popover-btn"
              onClick={() => props.onClose()}
            >
              Cancel
            </button>
            <button
              type="button"
              class="vault-popover-btn is-primary"
              onClick={handleSubmit}
            >
              {props.mode === "create" ? "Create" : "Save"}
            </button>
          </div>
        </div>
      </div>
    </Portal>
  );
}
