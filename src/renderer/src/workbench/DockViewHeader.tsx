import type { JSX } from "@solidjs/web";

interface DockViewHeaderProps {
  title: string;
  children?: JSX.Element;
}

export function DockViewHeader(props: DockViewHeaderProps) {
  return (
    <div class="dock-view-header">
      <span class="dock-view-title">{props.title}</span>
      <div class="dock-view-actions">{props.children}</div>
    </div>
  );
}
