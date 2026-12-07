import { FilesRailIcon } from "../components/Icons";
import type { WorkbenchViewDefinition } from "../workbench/types";
import { FileExplorerView } from "./FileExplorerView";

/**
 * Central registry of workbench dock views.
 * Adding a new sidebar/dock widget only requires defining an entry here.
 */
export const WORKBENCH_VIEWS: readonly WorkbenchViewDefinition[] = [
  {
    id: "files",
    title: "Files",
    defaultSide: "left",
    icon: () => <FilesRailIcon size={16} />,
    render: (ctx) => (
      <FileExplorerView workspace={ctx.workspace} tabs={ctx.tabs} />
    ),
  },
];
