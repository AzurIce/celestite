import {
  FilesRailIcon,
  IrInspectorRailIcon,
  OrcaBotRailIcon,
  OutlineRailIcon,
  ProblemsRailIcon,
  ReferencesRailIcon,
  SearchIcon,
} from "../components/Icons";
import { getLspClient } from "../lsp/client";
import { getOrcaController } from "../orca/controller";
import type { WorkbenchViewDefinition } from "../workbench/types";
import { FileExplorerView } from "./FileExplorerView";
import { IrInspectorView } from "./IrInspectorView";
import { OrcaBotView } from "./OrcaBotView";
import { OutlineView } from "./OutlineView";
import { ProblemsView } from "./ProblemsView";
import { ReferencesView } from "./ReferencesView";
import { SearchView } from "./SearchView";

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
  {
    id: "search",
    title: "Search",
    defaultSide: "left",
    icon: () => <SearchIcon size={16} />,
    render: (ctx) => <SearchView workspace={ctx.workspace} tabs={ctx.tabs} />,
  },
  {
    id: "problems",
    title: "Problems",
    defaultSide: "left",
    icon: () => <ProblemsRailIcon size={16} />,
    badge: (workspace) => {
      const counts = getLspClient().getTotalDiagnosticCounts(
        workspace.rootPath(),
      );
      if (counts.errors > 0) {
        return { count: counts.errors, tone: "error" };
      }
      if (counts.warnings > 0) {
        return { count: counts.warnings, tone: "warn" };
      }
      return null;
    },
    render: (ctx) => <ProblemsView workspace={ctx.workspace} tabs={ctx.tabs} />,
  },
  {
    id: "outline",
    title: "Outline",
    defaultSide: "right",
    icon: () => <OutlineRailIcon size={16} />,
    render: (ctx) => <OutlineView workspace={ctx.workspace} tabs={ctx.tabs} />,
  },
  {
    id: "references",
    title: "References",
    defaultSide: "right",
    icon: () => <ReferencesRailIcon size={16} />,
    render: (ctx) => (
      <ReferencesView workspace={ctx.workspace} tabs={ctx.tabs} />
    ),
  },
  {
    id: "ir-inspector",
    title: "Notist IR",
    defaultSide: "right",
    icon: () => <IrInspectorRailIcon size={16} />,
    render: (ctx) => (
      <IrInspectorView workspace={ctx.workspace} tabs={ctx.tabs} />
    ),
  },
  {
    id: "orca",
    title: "Life",
    defaultSide: "right",
    icon: () => <OrcaBotRailIcon size={16} />,
    badge: () =>
      getOrcaController().hasAnyWorkingChat()
        ? { count: 0, tone: "neutral", pulse: true }
        : null,
    render: (ctx) => <OrcaBotView workspace={ctx.workspace} tabs={ctx.tabs} />,
  },
];
