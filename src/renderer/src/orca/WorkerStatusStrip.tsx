import {
  createEffect,
  createMemo,
  createSignal,
  For,
  onSettled,
  Show,
} from "solid-js";
import type { OrcaBotWorkItem } from "../../../shared/orca";
import { ChevronDownIcon, ChevronRightIcon } from "../components/Icons";
import { formatElapsedDuration } from "./contextBuilder";

const RECENT_WORKER_REFERENCE_WINDOW_MS = 10 * 60 * 1000;
const MAX_RECENT_WORKERS_SHOWN = 4;

export interface WorkerStatusStripProps {
  active: readonly OrcaBotWorkItem[];
  recent: readonly OrcaBotWorkItem[];
  compact?: boolean;
}

function formatWorkStateBadge(state: string): string {
  const lower = state.trim().toLowerCase();
  if (lower === "completed" || lower === "done" || lower === "succeeded") {
    return "done";
  }
  if (lower === "failed" || lower === "error") return "failed";
  if (lower === "stopped" || lower === "cancelled" || lower === "canceled") {
    return "stopped";
  }
  return lower || "done";
}

export function WorkerStatusStrip(props: WorkerStatusStripProps) {
  const [expanded, setExpanded] = createSignal(false);
  const [nowMs, setNowMs] = createSignal(Date.now());

  onSettled(() => {
    setNowMs(Date.now());
    const id = setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => clearInterval(id);
  });

  createEffect(
    () => props.active.length,
    (count) => {
      if (count === 0) {
        setExpanded(false);
      }
    },
  );

  const recentReference = createMemo(() => {
    const now = nowMs();
    return props.recent
      .filter(
        (item) =>
          item.startedAt <= 0 ||
          now - item.startedAt <= RECENT_WORKER_REFERENCE_WINDOW_MS,
      )
      .slice(0, MAX_RECENT_WORKERS_SHOWN);
  });

  const canExpand = () =>
    props.active.length > 1 || recentReference().length > 0;

  const primary = () => props.active[0];

  const elapsedFor = (startedAt: number) => {
    if (!startedAt || startedAt <= 0) return "";
    return formatElapsedDuration(Math.max(0, nowMs() - startedAt));
  };

  return (
    <Show when={props.active.length > 0}>
      <div
        class={{
          "orca-worker-strip": true,
          "is-compact": Boolean(props.compact),
          "is-expanded": expanded(),
        }}
        role="status"
        aria-live="polite"
      >
        <div
          class={{
            "orca-worker-strip-header": true,
            "is-clickable": canExpand(),
          }}
          onClick={() => {
            if (canExpand()) {
              setExpanded((prev) => !prev);
            }
          }}
        >
          <span class="orca-worker-dot is-running" aria-hidden="true" />
          <Show
            when={props.active.length === 1 && primary()}
            fallback={
              <>
                <span class="orca-worker-count">
                  {props.active.length} workers
                </span>
                <Show when={primary()}>
                  {(first) => (
                    <span class="orca-worker-title" title={first().title}>
                      {first().title}
                    </span>
                  )}
                </Show>
              </>
            }
          >
            {(item) => (
              <>
                <span class="orca-worker-title" title={item().title}>
                  {item().title}
                </span>
                <Show when={item().workspace}>
                  {(ws) => (
                    <span class="orca-worker-ws" title={ws()}>
                      {ws()}
                    </span>
                  )}
                </Show>
              </>
            )}
          </Show>

          <Show when={primary()?.startedAt}>
            {(ts) => (
              <span class="orca-worker-elapsed">{elapsedFor(ts())}</span>
            )}
          </Show>

          <Show when={canExpand()}>
            <button
              type="button"
              class="orca-worker-toggle"
              aria-expanded={expanded() ? "true" : "false"}
              aria-label={
                expanded() ? "Collapse worker details" : "Expand worker details"
              }
              onClick={(e) => {
                e.stopPropagation();
                setExpanded((prev) => !prev);
              }}
            >
              <Show when={expanded()} fallback={<ChevronRightIcon size={11} />}>
                <ChevronDownIcon size={11} />
              </Show>
            </button>
          </Show>
        </div>

        <Show when={expanded() && canExpand()}>
          <div class="orca-worker-strip-body">
            <Show when={props.active.length > 1}>
              <div class="orca-worker-group">
                <For each={props.active}>
                  {(item) => (
                    <div class="orca-worker-item">
                      <span
                        class="orca-worker-dot is-running"
                        aria-hidden="true"
                      />
                      <span class="orca-worker-item-title" title={item.title}>
                        {item.title}
                      </span>
                      <Show when={item.workspace}>
                        {(ws) => (
                          <span class="orca-worker-ws" title={ws()}>
                            {ws()}
                          </span>
                        )}
                      </Show>
                      <Show when={item.startedAt > 0}>
                        <span class="orca-worker-elapsed">
                          {elapsedFor(item.startedAt)}
                        </span>
                      </Show>
                    </div>
                  )}
                </For>
              </div>
            </Show>

            <Show when={recentReference().length > 0}>
              <div class="orca-worker-group is-recent">
                <div class="orca-worker-group-label">Recent</div>
                <For each={recentReference()}>
                  {(item) => {
                    const badge = () => formatWorkStateBadge(item.state);
                    const isFailed = () => badge() === "failed";
                    return (
                      <div class="orca-worker-item is-recent">
                        <span
                          class={{
                            "orca-worker-dot": true,
                            "is-error": isFailed(),
                            "is-done": !isFailed(),
                          }}
                          aria-hidden="true"
                        />
                        <span class="orca-worker-item-title" title={item.title}>
                          {item.title}
                        </span>
                        <Show when={item.workspace}>
                          {(ws) => (
                            <span class="orca-worker-ws" title={ws()}>
                              {ws()}
                            </span>
                          )}
                        </Show>
                        <span
                          class={{
                            "orca-worker-state-tag": true,
                            "is-error": isFailed(),
                          }}
                        >
                          {badge()}
                        </span>
                      </div>
                    );
                  }}
                </For>
              </div>
            </Show>
          </div>
        </Show>
      </div>
    </Show>
  );
}
