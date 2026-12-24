import { createEffect, createSignal, For, onSettled, Show } from "solid-js";
import { CloseIcon } from "../components/Icons";
import type { RenderedHeading } from "../notist/types";
import { getTransport, isAuthStatusError } from "../transport";

export interface OutlineEntry {
  id: string;
  text: string;
  level: number;
  line?: number;
}

export interface MobileOutlineSheetProps {
  open: boolean;
  relPath: string | null;
  headings: readonly RenderedHeading[];
  onSelectHeading: (entry: OutlineEntry) => void;
  onAuthRequired: () => void;
  onClose: () => void;
}

interface RawLspSymbol {
  name?: string;
  selectionRange?: { start?: { line?: number } };
  location?: { range?: { start?: { line?: number } } };
  children?: RawLspSymbol[];
}

function flattenLspSymbols(
  symbols: readonly unknown[],
  depth = 1,
  out: OutlineEntry[] = [],
): OutlineEntry[] {
  for (const raw of symbols) {
    if (!raw || typeof raw !== "object") continue;
    const sym = raw as RawLspSymbol;
    if (!sym.name) continue;
    const line0 =
      sym.selectionRange?.start?.line ?? sym.location?.range?.start?.line;
    const line = typeof line0 === "number" ? line0 + 1 : undefined;
    out.push({
      id: `sym-${out.length}-${sym.name}`,
      text: sym.name,
      level: Math.min(6, depth),
      line,
    });
    if (Array.isArray(sym.children) && sym.children.length > 0) {
      flattenLspSymbols(sym.children, depth + 1, out);
    }
  }
  return out;
}

export function MobileOutlineSheet(props: MobileOutlineSheetProps) {
  const [fallbackItems, setFallbackItems] = createSignal<OutlineEntry[]>([]);
  const [loading, setLoading] = createSignal(false);

  // When Notist already supplied headings, consume them directly (zero extra round-trip).
  // Only fetch `/api/outline` when open for a non-Notist file lacking headings.
  createEffect(
    () => ({
      open: props.open,
      relPath: props.relPath,
      hasHeadings: props.headings.length > 0,
    }),
    ({ open, relPath, hasHeadings }) => {
      if (!open || !relPath || hasHeadings) {
        setFallbackItems([]);
        setLoading(false);
        return;
      }
      const getOutline = getTransport().getOutline;
      if (!getOutline) {
        setFallbackItems([]);
        setLoading(false);
        return;
      }
      let cancelled = false;
      setLoading(true);
      void getOutline(relPath)
        .then((res) => {
          if (cancelled) return;
          if (Array.isArray(res.headings) && res.headings.length > 0) {
            setFallbackItems(
              res.headings.map((h) => ({
                id: h.id,
                text: h.text,
                level: h.level,
                line: h.line,
              })),
            );
          } else if (Array.isArray(res.symbols) && res.symbols.length > 0) {
            setFallbackItems(flattenLspSymbols(res.symbols));
          } else {
            setFallbackItems([]);
          }
          setLoading(false);
        })
        .catch((err) => {
          if (cancelled) return;
          if (isAuthStatusError(err)) {
            props.onAuthRequired();
            return;
          }
          setFallbackItems([]);
          setLoading(false);
        });

      return () => {
        cancelled = true;
      };
    },
  );

  onSettled(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && props.open) {
        props.onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  });

  const items = (): OutlineEntry[] => {
    if (props.headings.length > 0) {
      return props.headings.map((h) => ({
        id: h.id,
        text: h.text,
        level: h.level,
        line: h.line,
      }));
    }
    return fallbackItems();
  };

  const minLevel = () => {
    const list = items();
    if (list.length === 0) return 1;
    return Math.min(...list.map((item) => Math.max(1, item.level)));
  };

  return (
    <Show when={props.open}>
      <div
        class="mobile-overlay-root is-sheet"
        role="dialog"
        aria-modal="true"
        aria-label="文档大纲"
      >
        <div class="mobile-backdrop" onClick={props.onClose} />
        <section class="mobile-sheet mobile-outline-sheet">
          <div class="mobile-sheet-handle" aria-hidden="true" />
          <div class="mobile-sheet-header">
            <span class="mobile-sheet-title">大纲</span>
            <button
              type="button"
              class="mobile-icon-btn"
              aria-label="关闭大纲"
              onClick={props.onClose}
            >
              <CloseIcon size={15} />
            </button>
          </div>

          <div class="mobile-sheet-body">
            <Show when={loading()}>
              <div class="mobile-sheet-empty">正在提取大纲…</div>
            </Show>

            <Show when={!loading() && items().length === 0}>
              <div class="mobile-sheet-empty">当前文档没有可跳转的标题</div>
            </Show>

            <Show when={!loading() && items().length > 0}>
              <nav class="mobile-outline-list" aria-label="标题列表">
                <For each={items()}>
                  {(entry) => {
                    const indent = () =>
                      Math.max(0, Math.min(4, entry.level - minLevel()));
                    return (
                      <button
                        type="button"
                        class={{
                          "mobile-outline-item": true,
                          "is-top-level": indent() === 0,
                        }}
                        style={{ "padding-left": `${16 + indent() * 14}px` }}
                        onClick={() => {
                          props.onSelectHeading(entry);
                          props.onClose();
                        }}
                      >
                        <span class="mobile-outline-level">H{entry.level}</span>
                        <span class="mobile-outline-text">{entry.text}</span>
                      </button>
                    );
                  }}
                </For>
              </nav>
            </Show>
          </div>
        </section>
      </div>
    </Show>
  );
}
