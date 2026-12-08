import { Show } from "solid-js";
import type { JSX } from "@solidjs/web";

interface DockViewHeaderProps {
  title: string;
  badge?: string;
  children?: JSX.Element;
}

export function DockViewHeader(props: DockViewHeaderProps) {
  return (
    <div class="dock-view-header">
      <div class="dock-view-heading">
        <span class="dock-view-title">{props.title}</span>
        <Show when={props.badge}>
          {(badge) => <span class="dock-view-badge">{badge()}</span>}
        </Show>
      </div>
      <div class="dock-view-actions">{props.children}</div>
    </div>
  );
}
