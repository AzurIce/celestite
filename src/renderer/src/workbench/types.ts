import type { JSX } from "@solidjs/web";
import type { WorkspaceState } from "../store/workspace";

export type DockSide = "left" | "right";

export interface WorkbenchViewContext {
  workspace: WorkspaceState;
  side: DockSide;
}

/**
 * Self-contained workbench view contribution.
 * Registering a view binds its icon in whichever DockRail it currently lives in
 * and mounts its panel inside the corresponding DockPanel when active.
 */
export interface WorkbenchViewDefinition {
  id: string;
  title: string;
  defaultSide: DockSide;
  icon: () => JSX.Element;
  render: (ctx: WorkbenchViewContext) => JSX.Element;
}

export interface DockSlotState {
  viewIds: string[];
  activeViewId: string | null;
  open: boolean;
  width: number;
}
