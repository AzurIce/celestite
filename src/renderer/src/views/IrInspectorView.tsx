import {
  createEffect,
  createMemo,
  createSignal,
  For,
  onSettled,
  Show,
} from "solid-js";
import type { LspDiagnostic } from "../../../shared/lsp";
import {
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CopyIcon,
  ResetIcon,
  SplitRightIcon,
} from "../components/Icons";
import {
  clearInspectHoverHighlightIfDoc,
  setInspectHoverHighlight,
} from "../editors/cm/inspectHighlight";
import { getLspClient, relPathToFileUri } from "../lsp/client";
import { getNotistClient } from "../notist/client";
import type {
  EditorDocument,
  EvaluateDocumentResponse,
  InspectDocumentResponse,
  InspectStage,
  PreviewWidgetsOutput,
} from "../notist/types";
import { activeEditorSnapshot } from "../orca/editorSnapshot";
import { getDocPath, type WorkspaceState } from "../store/workspace";
import { DockViewHeader } from "../workbench/DockViewHeader";
import type { TabManager } from "../workbench/tabs";
import type { EditorContext } from "../workbench/types";
import {
  buildAstTree,
  buildEditorMapTree,
  buildEvaluatedTree,
  buildLoweredTree,
  buildWireEvaluatedTree,
  createSourceOffsetIndex,
  findDeepestNodeAtUtf16,
  formatLineRange,
  isNotistInspectablePath,
  validateQuerySelector,
  type IrTreeNode,
  type SourceOffsetIndex,
} from "./irTreeModel";

export type IrInspectorPhase = "phase1" | "phase2" | "editor-map" | "compare";
export type IrInspectorScope = "around" | "all";

export interface IrInspectorViewProps {
  workspace: WorkspaceState;
  tabs?: TabManager;
  /** When rendered as a read-only split tab (`notist-ir`), pass its EditorContext. */
  editorCtx?: EditorContext;
}

const AROUND_WINDOW_RADIUS = 25;
const FULL_DOC_MAX_NODES = 400;
const CONTENT_DEBOUNCE_MS = 260;
const SELECTOR_DEBOUNCE_MS = 180;

function formatNodeTooltip(node: IrTreeNode): string {
  const parts: string[] = [node.label];
  if (node.tags?.length) {
    parts.push(`[${node.tags.join(" ")}]`);
  }
  if (node.detail) {
    parts.push(node.detail);
  }
  if (node.range) {
    parts.push(
      `${formatLineRange(node.range)} (utf8 ${node.range.utf8Start}..${node.range.utf8End}, utf16 ${node.range.utf16From}..${node.range.utf16To})`,
    );
  }
  if (node.meta) {
    for (const [k, v] of Object.entries(node.meta)) {
      if (k === "function" || k === "symbol" || k === "error") {
        parts.push(`${k}: ${String(v)}`);
      }
    }
  }
  return parts.join("\n");
}

interface IrTreeListProps {
  nodes: IrTreeNode[];
  collapsedIds: Record<string, boolean>;
  activeNodeId: string | null;
  emptyMessage: string;
  loading: boolean;
  onToggle: (id: string) => void;
  onHoverNode: (node: IrTreeNode | null) => void;
  onSelectNode: (node: IrTreeNode) => void;
}

function IrTreeList(props: IrTreeListProps) {
  const renderBranch = (list: IrTreeNode[], depth: number) => (
    <For each={list}>
      {(node) => {
        const hasChildren = () => node.children.length > 0;
        const collapsed = () => Boolean(props.collapsedIds[node.id]);
        const isActive = () => props.activeNodeId === node.id;
        const lineText = () => formatLineRange(node.range);

        return (
          <div class="ir-node">
            <div
              class={{
                "ir-row": true,
                "is-active": isActive(),
                "is-clickable": node.range !== null,
              }}
              data-ir-node-id={node.id}
              style={{ "padding-left": `${6 + depth * 12}px` }}
              title={formatNodeTooltip(node)}
              onMouseEnter={() => props.onHoverNode(node)}
              onMouseLeave={() => props.onHoverNode(null)}
              onClick={() => props.onSelectNode(node)}
            >
              <Show
                when={hasChildren()}
                fallback={<span class="ir-chevron-spacer" />}
              >
                <button
                  type="button"
                  class="ir-chevron-btn"
                  aria-label={collapsed() ? "Expand node" : "Collapse node"}
                  onClick={(e) => {
                    e.stopPropagation();
                    props.onToggle(node.id);
                  }}
                >
                  <Show
                    when={collapsed()}
                    fallback={<ChevronDownIcon size={11} />}
                  >
                    <ChevronRightIcon size={11} />
                  </Show>
                </button>
              </Show>

              <span class={`ir-ctor-badge is-${node.tone}`}>{node.label}</span>

              <Show when={node.tags && node.tags.length > 0}>
                <span class="ir-tags">
                  <For each={node.tags}>
                    {(tag) => <span class="ir-tag">{tag}</span>}
                  </For>
                </span>
              </Show>

              <Show when={node.detail}>
                <span class="ir-detail">{node.detail}</span>
              </Show>

              <Show when={lineText()}>
                <span class="ir-line-range">{lineText()}</span>
              </Show>
            </div>

            <Show when={hasChildren() && !collapsed()}>
              <div class="ir-children">
                {renderBranch(node.children, depth + 1)}
              </div>
            </Show>
          </div>
        );
      }}
    </For>
  );

  return (
    <Show
      when={props.nodes.length > 0}
      fallback={
        <div class="side-list-empty">
          {props.loading ? "Inspecting…" : props.emptyMessage}
        </div>
      }
    >
      <div class="ir-tree-root">{renderBranch(props.nodes, 0)}</div>
    </Show>
  );
}

export function IrInspectorView(props: IrInspectorViewProps) {
  const notistClient = getNotistClient();
  const lspClient = getLspClient();
  const isSplitMode = () => Boolean(props.editorCtx);

  const [phase, setPhase] = createSignal<IrInspectorPhase>(
    props.editorCtx ? "compare" : "phase1",
  );
  const [showAst, setShowAst] = createSignal(false);
  const [showWireIr, setShowWireIr] = createSignal(false);
  const [scope, setScope] = createSignal<IrInspectorScope>("around");
  const [followCursor, setFollowCursor] = createSignal(true);
  const [selectorInput, setSelectorInput] = createSignal("");
  const [appliedSelector, setAppliedSelector] = createSignal("");
  const [refreshTick, setRefreshTick] = createSignal(0);

  const [inspectRes, setInspectRes] =
    createSignal<InspectDocumentResponse | null>(null);
  const [evaluateRes, setEvaluateRes] =
    createSignal<EvaluateDocumentResponse | null>(null);
  const [editorDoc, setEditorDoc] = createSignal<EditorDocument | null>(null);
  const [evalWidgets, setEvalWidgets] =
    createSignal<PreviewWidgetsOutput | null>(null);
  const [loading, setLoading] = createSignal(false);
  const [copied, setCopied] = createSignal(false);
  const [collapsedIds, setCollapsedIds] = createSignal<Record<string, boolean>>(
    {},
  );
  const [activeNodeIdP1, setActiveNodeIdP1] = createSignal<string | null>(null);
  const [activeNodeIdP2, setActiveNodeIdP2] = createSignal<string | null>(null);
  const [activeNodeIdMap, setActiveNodeIdMap] = createSignal<string | null>(
    null,
  );
  const [windowAnchorLine, setWindowAnchorLine] = createSignal(1);

  let hostEl: HTMLDivElement | undefined;
  let reqSeq = 0;
  let lastDocId: string | null = null;
  let lastScrolledIds = { p1: "", p2: "", map: "" };

  const activeDoc = createMemo(() => {
    if (props.editorCtx) {
      return props.editorCtx.doc();
    }
    return props.tabs?.activeDoc();
  });

  const activeContext = createMemo(() => {
    const rootPath = props.workspace.rootPath();
    const doc = activeDoc();
    if (!rootPath || !doc) return null;
    const relPath = getDocPath(doc);
    const inspectable = !doc.virtualUri && isNotistInspectablePath(relPath);
    const status = lspClient.statuses()["notist"];
    const caps = notistClient.getLivePreviewCaps();
    return {
      rootPath,
      docId: doc.id,
      relPath,
      loaded: doc.loaded,
      content: doc.loaded ? doc.content : "",
      inspectable,
      lspState: status?.state ?? "idle",
      supportsInspect: Boolean(caps?.inspectDocument),
      supportsEvaluate: Boolean(caps?.evaluateDocument),
      supportsEditorDecor: Boolean(caps?.editorDecor),
      supportsEvalWidgets: Boolean(caps?.evalWidgets),
    };
  });

  const offsetIndex = createMemo<SourceOffsetIndex>(() =>
    createSourceOffsetIndex(activeContext()?.content ?? ""),
  );

  const selectorValidation = createMemo(() =>
    validateQuerySelector(selectorInput()),
  );

  // Debounce selector edits before querying LSP
  createEffect(
    () => selectorInput(),
    (raw) => {
      const check = validateQuerySelector(raw);
      if (!check.valid) return;
      const trimmed = raw.trim();
      if (trimmed === appliedSelector()) return;
      const timer = window.setTimeout(() => {
        setAppliedSelector(trimmed);
      }, SELECTOR_DEBOUNCE_MS);
      return () => window.clearTimeout(timer);
    },
  );

  // Reset per-document state & hover highlights when switching documents
  createEffect(
    () => activeContext()?.docId ?? null,
    (docId) => {
      if (lastDocId && lastDocId !== docId) {
        clearInspectHoverHighlightIfDoc(lastDocId);
      }
      if (lastDocId !== docId) {
        lastDocId = docId;
        setCollapsedIds({});
        setActiveNodeIdP1(null);
        setActiveNodeIdP2(null);
        setActiveNodeIdMap(null);
        lastScrolledIds = { p1: "", p2: "", map: "" };
        const snap = activeEditorSnapshot();
        setWindowAnchorLine(
          snap && snap.docId === docId && snap.cursor ? snap.cursor.line : 1,
        );
      }
    },
  );

  // Listen to active document edits (260ms debounce) & Notist dependency changes
  onSettled(() => {
    let editTimer: number | null = null;
    const scheduleRefresh = () => {
      if (editTimer !== null) window.clearTimeout(editTimer);
      editTimer = window.setTimeout(() => {
        editTimer = null;
        setRefreshTick((t) => t + 1);
      }, CONTENT_DEBOUNCE_MS);
    };

    const unsubDoc = props.workspace.onDocContentChanged((ev) => {
      const ctx = activeContext();
      if (!ctx || ev.docId !== ctx.docId) return;
      scheduleRefresh();
    });

    const unsubDeps = notistClient.onDependencyChanged(() => {
      const ctx = activeContext();
      if (!ctx || !ctx.inspectable) return;
      scheduleRefresh();
    });

    return () => {
      if (editTimer !== null) window.clearTimeout(editTimer);
      unsubDoc();
      unsubDeps();
      if (lastDocId) {
        clearInspectHoverHighlightIfDoc(lastDocId);
      }
      if (props.editorCtx) {
        props.editorCtx.setStatusItems([]);
      }
    };
  });

  // Compute active lineRange when scope is "around"
  const activeLineRange = createMemo<
    | {
        startLine: number;
        endLine: number;
      }
    | undefined
  >(() => {
    if (scope() !== "around") return undefined;
    const idx = offsetIndex();
    const total = Math.max(1, idx.lineCount);
    const center = Math.max(1, Math.min(windowAnchorLine(), total));
    return {
      startLine: Math.max(1, center - AROUND_WINDOW_RADIUS),
      endLine: Math.min(total, center + AROUND_WINDOW_RADIUS),
    };
  });

  // Main data fetch effect (guarded by monotonic reqSeq)
  createEffect(
    () => ({
      ctx: activeContext(),
      phase: phase(),
      showAst: showAst(),
      showWire: showWireIr(),
      lineRange: activeLineRange(),
      selector: appliedSelector(),
      tick: refreshTick(),
    }),
    ({
      ctx,
      phase: curPhase,
      showAst: wantAst,
      showWire,
      lineRange,
      selector,
    }) => {
      if (!ctx || !ctx.inspectable || !ctx.loaded) {
        reqSeq += 1;
        setInspectRes(null);
        setEvaluateRes(null);
        setEditorDoc(null);
        setEvalWidgets(null);
        setLoading(false);
        return;
      }

      const mySeq = ++reqSeq;
      const uri = relPathToFileUri(ctx.rootPath, ctx.relPath);
      const isOpenInLsp = lspClient.isDocumentOpen("notist", uri);
      // Layer 2 when open in LSP; Layer 3 transient text when unopened or read-only
      const transientText = isOpenInLsp ? undefined : ctx.content;

      const needWire =
        showWire &&
        ctx.supportsEvaluate &&
        (curPhase === "phase2" || curPhase === "compare");
      const needInspect =
        ctx.supportsInspect &&
        (curPhase === "phase1" ||
          curPhase === "compare" ||
          (curPhase === "phase2" && !needWire));
      const needEditorMap = curPhase === "editor-map";

      if (!needInspect && !needWire && !needEditorMap) {
        setLoading(false);
        return;
      }

      setLoading(true);

      const tasks: Promise<void>[] = [];

      if (needInspect) {
        const stages: InspectStage[] = [];
        if (curPhase === "phase1" || curPhase === "compare") {
          stages.push("lowered");
          if (wantAst) stages.push("ast");
        }
        if ((curPhase === "phase2" || curPhase === "compare") && !needWire) {
          stages.push("evaluated");
        }
        const effectiveSelector =
          curPhase === "phase2" || curPhase === "compare" ? selector : "";
        if (stages.length > 0) {
          tasks.push(
            notistClient
              .inspectDocument(ctx.rootPath, ctx.relPath, {
                ...(transientText !== undefined ? { text: transientText } : {}),
                stages,
                ...(lineRange
                  ? { lineRange }
                  : { maxNodes: FULL_DOC_MAX_NODES }),
                ...(effectiveSelector ? { selector: effectiveSelector } : {}),
              })
              .then((res) => {
                if (mySeq !== reqSeq) return;
                setInspectRes(res);
              }),
          );
        }
      }

      if (needWire) {
        tasks.push(
          notistClient
            .evaluateDocument(
              ctx.rootPath,
              ctx.relPath,
              transientText !== undefined ? { text: transientText } : {},
            )
            .catch(() => null)
            .then((res) => {
              if (mySeq !== reqSeq) return;
              setEvaluateRes(res);
            }),
        );
      }

      if (needEditorMap) {
        tasks.push(
          Promise.all([
            ctx.supportsEditorDecor
              ? notistClient.parseDecor(ctx.rootPath, ctx.relPath, ctx.content)
              : Promise.resolve(null),
            ctx.supportsEvalWidgets
              ? notistClient.evalWidgets(ctx.rootPath, ctx.relPath, ctx.content)
              : Promise.resolve(null),
          ]).then(([decor, widgets]) => {
            if (mySeq !== reqSeq) return;
            setEditorDoc(decor);
            setEvalWidgets(widgets);
          }),
        );
      }

      void Promise.all(tasks).finally(() => {
        if (mySeq === reqSeq) {
          setLoading(false);
        }
      });
    },
  );

  // Normalized trees
  const loweredResult = createMemo(() =>
    buildLoweredTree(inspectRes()?.stages.lowered, offsetIndex()),
  );

  const astNodes = createMemo(() =>
    buildAstTree(inspectRes()?.stages.ast, offsetIndex()),
  );

  const phase1Nodes = createMemo(() =>
    showAst() ? astNodes() : loweredResult().nodes,
  );

  const evaluatedResult = createMemo(() => {
    if (showWireIr() && activeContext()?.supportsEvaluate) {
      return buildWireEvaluatedTree(evaluateRes()?.ir, offsetIndex());
    }
    return buildEvaluatedTree(inspectRes()?.stages.evaluated, offsetIndex());
  });

  const diagnostics = createMemo<LspDiagnostic[]>(() => {
    const res = inspectRes();
    if (res?.diagnostics && res.diagnostics.length > 0) {
      return res.diagnostics;
    }
    const ctx = activeContext();
    if (!ctx) return [];
    return lspClient.getDiagnosticsForPath(ctx.rootPath, ctx.relPath);
  });

  const editorMapNodes = createMemo(() =>
    buildEditorMapTree({
      index: offsetIndex(),
      editorDoc: editorDoc(),
      widgets: evalWidgets(),
      diagnostics: diagnostics(),
      lineRange: activeLineRange(),
    }),
  );

  // Update split tab status items
  createEffect(
    () => ({
      isSplit: isSplitMode(),
      ctx: activeContext(),
      diagCount: diagnostics().length,
      p1Count: phase1Nodes().length,
      p2Count: evaluatedResult().nodes.length,
    }),
    ({ isSplit, ctx, diagCount, p1Count, p2Count }) => {
      if (!isSplit || !props.editorCtx) return;
      if (!ctx || !ctx.inspectable) {
        props.editorCtx.setStatusItems([
          { id: "ir-mode", label: "Notist IR (Read-only)" },
        ]);
        return;
      }
      props.editorCtx.setStatusItems([
        { id: "ir-mode", label: "Notist IR (Read-only)" },
        { id: "ir-counts", label: `P1: ${p1Count} · P2: ${p2Count}` },
        ...(diagCount > 0
          ? [{ id: "ir-diag", label: `${diagCount} diag` }]
          : []),
      ]);
    },
  );

  // Bidirectional sync: Editor cursor -> auto-expand & highlight deepest IR node
  createEffect(
    () => ({
      follow: followCursor(),
      snap: activeEditorSnapshot(),
      ctx: activeContext(),
      curPhase: phase(),
      p1: phase1Nodes(),
      p2: evaluatedResult().nodes,
      emap: editorMapNodes(),
    }),
    ({ follow, snap, ctx, curPhase, p1, p2, emap }) => {
      if (
        !follow ||
        !snap ||
        !ctx ||
        snap.docId !== ctx.docId ||
        !snap.cursor
      ) {
        return;
      }

      // Slide ±25L window smoothly when cursor moves near/beyond its margin
      if (scope() === "around") {
        const dist = Math.abs(snap.cursor.line - windowAnchorLine());
        if (dist > 14) {
          setWindowAnchorLine(snap.cursor.line);
        }
      }

      const utf16Offset = offsetIndex().lineColToUtf16(
        snap.cursor.line,
        snap.cursor.column,
      );

      const expandAndHighlight = (
        nodes: readonly IrTreeNode[],
        slot: "p1" | "p2" | "map",
        setter: (id: string | null) => void,
      ) => {
        const match = findDeepestNodeAtUtf16(nodes, utf16Offset);
        if (!match) {
          setter(null);
          return;
        }
        setter(match.node.id);
        if (match.ancestorIds.length > 0) {
          setCollapsedIds((prev) => {
            let changed = false;
            const next = { ...prev };
            for (const ancId of match.ancestorIds) {
              if (next[ancId]) {
                delete next[ancId];
                changed = true;
              }
            }
            return changed ? next : prev;
          });
        }
        if (lastScrolledIds[slot] !== match.node.id) {
          lastScrolledIds[slot] = match.node.id;
          queueMicrotask(() => {
            if (!hostEl) return;
            const escaped =
              typeof CSS !== "undefined" && typeof CSS.escape === "function"
                ? CSS.escape(match.node.id)
                : match.node.id.replace(/["\\]/g, "\\$&");
            const row = hostEl.querySelector<HTMLElement>(
              `[data-ir-node-id="${escaped}"]`,
            );
            row?.scrollIntoView({ block: "nearest" });
          });
        }
      };

      if (curPhase === "phase1" || curPhase === "compare") {
        expandAndHighlight(p1, "p1", setActiveNodeIdP1);
      }
      if (curPhase === "phase2" || curPhase === "compare") {
        expandAndHighlight(p2, "p2", setActiveNodeIdP2);
      }
      if (curPhase === "editor-map") {
        expandAndHighlight(emap, "map", setActiveNodeIdMap);
      }
    },
  );

  const toggleNode = (id: string) => {
    setCollapsedIds((prev) => ({
      ...prev,
      [id]: !prev[id],
    }));
  };

  const handleHoverNode = (node: IrTreeNode | null) => {
    const ctx = activeContext();
    if (!ctx || !node?.range) {
      setInspectHoverHighlight(null);
      return;
    }
    setInspectHoverHighlight({
      docId: ctx.docId,
      from: node.range.utf16From,
      to: node.range.highlightUtf16To,
    });
  };

  const handleSelectNode = (node: IrTreeNode) => {
    const ctx = activeContext();
    if (!ctx || !node.range) return;
    const r = node.range;
    const opts = {
      endLine: r.highlightEndLine - 1,
      endCharacter: r.highlightEndColumn - 1,
      highlightFlash: true,
      preferTextEditorPane: true,
    };
    if (props.editorCtx) {
      props.editorCtx.openLocation(
        ctx.relPath,
        r.startLine - 1,
        r.startColumn - 1,
        opts,
      );
    } else if (props.tabs) {
      props.tabs.openLocation(
        ctx.relPath,
        r.startLine - 1,
        r.startColumn - 1,
        opts,
      );
    }
  };

  const copyStageJson = () => {
    const curPhase = phase();
    let payload: unknown = null;
    if (curPhase === "phase1") {
      payload = showAst()
        ? inspectRes()?.stages.ast
        : inspectRes()?.stages.lowered;
    } else if (curPhase === "phase2") {
      payload =
        showWireIr() && activeContext()?.supportsEvaluate
          ? evaluateRes()
          : inspectRes()?.stages.evaluated;
    } else if (curPhase === "compare") {
      payload =
        showWireIr() && activeContext()?.supportsEvaluate
          ? {
              ...(inspectRes()?.stages ?? {}),
              evaluatedWire: evaluateRes(),
            }
          : inspectRes()?.stages;
    } else {
      payload = {
        editorDecor: editorDoc(),
        evalWidgets: evalWidgets(),
        diagnostics: diagnostics(),
      };
    }
    if (!payload) return;
    const json = JSON.stringify(payload, null, 2);
    void navigator.clipboard?.writeText(json).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1200);
    });
  };

  const popOutToSplitTab = () => {
    const ctx = activeContext();
    if (!ctx || !props.tabs) return;
    props.tabs.openSplitEditor(ctx.docId, "notist-ir", "right");
  };

  const triggerManualRefresh = () => {
    const snap = activeEditorSnapshot();
    const ctx = activeContext();
    if (snap && ctx && snap.docId === ctx.docId && snap.cursor) {
      setWindowAnchorLine(snap.cursor.line);
    }
    setRefreshTick((t) => t + 1);
  };

  const hasAlerts = createMemo(() => {
    const res = inspectRes();
    if (!res) return false;
    return Boolean(
      res.truncated ||
      (res.missingImports && res.missingImports.length > 0) ||
      (res.missingData && res.missingData.length > 0),
    );
  });

  const symbolCount = createMemo(
    () => Object.keys(loweredResult().symbols).length,
  );

  const renderToolbar = () => (
    <div class="ir-toolbar">
      <div class="ir-segmented" role="tablist" aria-label="IR inspection phase">
        <Show when={isSplitMode()}>
          <button
            type="button"
            role="tab"
            aria-selected={phase() === "compare" ? "true" : "false"}
            class={{ "ir-seg-btn": true, "is-active": phase() === "compare" }}
            onClick={() => setPhase("compare")}
            title="Side-by-side Phase 1 (Lowered) and Phase 2 (Evaluated)"
          >
            Compare
          </button>
        </Show>
        <button
          type="button"
          role="tab"
          aria-selected={phase() === "phase1" ? "true" : "false"}
          class={{ "ir-seg-btn": true, "is-active": phase() === "phase1" }}
          onClick={() => setPhase("phase1")}
          title="Phase 1 · Lowered IR (with optional + AST toggle)"
        >
          P1 · Lowered
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={phase() === "phase2" ? "true" : "false"}
          class={{ "ir-seg-btn": true, "is-active": phase() === "phase2" }}
          onClick={() => setPhase("phase2")}
          title="Phase 2 · Evaluated Content IR"
        >
          P2 · Evaluated
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={phase() === "editor-map" ? "true" : "false"}
          class={{ "ir-seg-btn": true, "is-active": phase() === "editor-map" }}
          onClick={() => setPhase("editor-map")}
          title="Editor Map · editorDecor + evalWidgets + diagnostics"
        >
          <span>Editor Map</span>
          <Show when={diagnostics().length > 0}>
            <span
              class="ir-diag-dot"
              title={`${diagnostics().length} diagnostic${diagnostics().length === 1 ? "" : "s"}`}
            />
          </Show>
        </button>
      </div>

      <div class="ir-toolbar-controls">
        <button
          type="button"
          class={{ "ir-mini-toggle": true, "is-active": scope() === "around" }}
          onClick={() => setScope((s) => (s === "around" ? "all" : "around"))}
          title={
            scope() === "around"
              ? `Inspecting ±${AROUND_WINDOW_RADIUS} lines around cursor (click for full document)`
              : `Inspecting full document (maxNodes: ${FULL_DOC_MAX_NODES}; click for ±${AROUND_WINDOW_RADIUS} lines)`
          }
        >
          {scope() === "around" ? "±25L" : "All"}
        </button>

        <button
          type="button"
          class={{ "ir-mini-toggle": true, "is-active": followCursor() }}
          onClick={() => setFollowCursor((v) => !v)}
          title="Follow active editor cursor"
        >
          Follow
        </button>

        <Show when={isSplitMode()}>
          <button
            type="button"
            class="icon-btn ir-icon-btn"
            onClick={copyStageJson}
            title="Copy current stage JSON"
            aria-label="Copy current stage JSON"
          >
            <Show when={copied()} fallback={<CopyIcon size={12} />}>
              <CheckIcon size={12} />
            </Show>
          </button>
          <button
            type="button"
            class="icon-btn ir-icon-btn"
            onClick={triggerManualRefresh}
            title="Refresh IR snapshot"
            aria-label="Refresh IR snapshot"
          >
            <ResetIcon size={12} />
          </button>
        </Show>
      </div>
    </div>
  );

  const renderPhase1Subbar = () => (
    <div class="ir-subbar">
      <span class="ir-subbar-title">
        {showAst() ? "AST · BlockPiece" : "Lowered IR"}
      </span>
      <div class="ir-subbar-actions">
        <Show when={!showAst() && symbolCount() > 0}>
          <span class="ir-subbar-meta">
            {symbolCount()} sym{symbolCount() === 1 ? "" : "s"}
          </span>
        </Show>
        <button
          type="button"
          class={{ "ir-mini-toggle": true, "is-active": showAst() }}
          onClick={() => setShowAst((v) => !v)}
          title="Toggle raw AST BlockPiece tree"
        >
          + AST
        </button>
      </div>
    </div>
  );

  const renderPhase2Subbar = () => (
    <div class="ir-subbar ir-subbar-query">
      <Show
        when={!showWireIr()}
        fallback={
          <span class="ir-subbar-title">
            Lossless Wire IR (v{evaluateRes()?.irVersion ?? 1})
          </span>
        }
      >
        <input
          type="text"
          class={{
            "ir-selector-input": true,
            "is-invalid": !selectorValidation().valid,
          }}
          placeholder="notist::query  e.g. ctor:list  function:math"
          aria-label="Filter evaluated IR with notist::query selector"
          value={selectorInput()}
          onInput={(e) => setSelectorInput(e.currentTarget.value)}
        />
        <Show when={evaluatedResult().selector}>
          <span class="ir-subbar-meta">
            {evaluatedResult().matchCount ?? 0} match
            {evaluatedResult().matchCount === 1 ? "" : "es"}
          </span>
        </Show>
        <Show when={!selectorValidation().valid}>
          <span class="ir-subbar-hint" title={selectorValidation().hint}>
            prefix:value
          </span>
        </Show>
      </Show>
      <Show when={activeContext()?.supportsEvaluate}>
        <button
          type="button"
          class={{ "ir-mini-toggle": true, "is-active": showWireIr() }}
          onClick={() => setShowWireIr((v) => !v)}
          title="Toggle lossless Phase-2 Wire IR (notist/evaluateDocument)"
        >
          Wire
        </button>
      </Show>
    </div>
  );

  const renderAlertsStrip = () => (
    <Show when={hasAlerts()}>
      <div class="ir-alerts-strip" role="status">
        <Show when={inspectRes()?.truncated}>
          <span class="ir-alert-chip is-warn">
            Truncated (maxNodes={FULL_DOC_MAX_NODES})
          </span>
        </Show>
        <Show when={(inspectRes()?.missingImports?.length ?? 0) > 0}>
          <span
            class="ir-alert-chip is-error"
            title={inspectRes()?.missingImports?.join(", ")}
          >
            Missing imports ({inspectRes()?.missingImports?.length}):{" "}
            {inspectRes()?.missingImports?.slice(0, 2).join(", ")}
          </span>
        </Show>
        <Show when={(inspectRes()?.missingData?.length ?? 0) > 0}>
          <span
            class="ir-alert-chip is-warn"
            title={inspectRes()?.missingData?.join(", ")}
          >
            Missing data ({inspectRes()?.missingData?.length}):{" "}
            {inspectRes()?.missingData?.slice(0, 2).join(", ")}
          </span>
        </Show>
      </div>
    </Show>
  );

  const renderBody = () => {
    const ctx = activeContext();
    if (!ctx) {
      return (
        <div class="side-list-empty">
          Open a Markdown or Notist document to inspect its IR.
        </div>
      );
    }
    if (!ctx.inspectable) {
      return (
        <div class="side-list-empty">
          IR inspection is available for Notist and Markdown documents (
          <code>.md</code>, <code>.nmd</code>, <code>.not</code>).
        </div>
      );
    }
    if (ctx.lspState !== "ready") {
      return (
        <div class="side-list-empty">
          {ctx.lspState === "starting"
            ? "Starting notist lsp…"
            : "notist lsp is not ready. Check LSP status to enable IR inspection."}
        </div>
      );
    }

    const curPhase = phase();

    if (curPhase === "editor-map") {
      if (!ctx.supportsEditorDecor && !ctx.supportsEvalWidgets) {
        return (
          <div class="side-list-empty">
            The active <code>notist lsp</code> binary does not advertise{" "}
            <code>notist/editorDecor</code> or <code>notist/evalWidgets</code>.
          </div>
        );
      }
      return (
        <div class="ir-scroll">
          <IrTreeList
            nodes={editorMapNodes()}
            collapsedIds={collapsedIds()}
            activeNodeId={activeNodeIdMap()}
            emptyMessage="No editor decorations, widget slots, or diagnostics in range."
            loading={loading()}
            onToggle={toggleNode}
            onHoverNode={handleHoverNode}
            onSelectNode={handleSelectNode}
          />
        </div>
      );
    }

    if (!ctx.supportsInspect) {
      return (
        <div class="side-list-empty">
          The active <code>notist lsp</code> binary does not advertise{" "}
          <code>notist/inspectDocument</code>. Update <code>notist</code> or
          switch to Editor Map.
        </div>
      );
    }

    if (curPhase === "compare") {
      return (
        <>
          {renderAlertsStrip()}
          <div class="ir-compare-grid">
            <section class="ir-compare-col">
              {renderPhase1Subbar()}
              <div class="ir-scroll">
                <IrTreeList
                  nodes={phase1Nodes()}
                  collapsedIds={collapsedIds()}
                  activeNodeId={activeNodeIdP1()}
                  emptyMessage={
                    showAst()
                      ? "No AST nodes in range."
                      : "No lowered IR nodes in range."
                  }
                  loading={loading()}
                  onToggle={toggleNode}
                  onHoverNode={handleHoverNode}
                  onSelectNode={handleSelectNode}
                />
              </div>
            </section>
            <section class="ir-compare-col">
              {renderPhase2Subbar()}
              <div class="ir-scroll">
                <IrTreeList
                  nodes={evaluatedResult().nodes}
                  collapsedIds={collapsedIds()}
                  activeNodeId={activeNodeIdP2()}
                  emptyMessage={
                    appliedSelector()
                      ? `No nodes match "${appliedSelector()}".`
                      : "No evaluated nodes in range."
                  }
                  loading={loading()}
                  onToggle={toggleNode}
                  onHoverNode={handleHoverNode}
                  onSelectNode={handleSelectNode}
                />
              </div>
            </section>
          </div>
        </>
      );
    }

    if (curPhase === "phase1") {
      return (
        <>
          {renderPhase1Subbar()}
          {renderAlertsStrip()}
          <div class="ir-scroll">
            <IrTreeList
              nodes={phase1Nodes()}
              collapsedIds={collapsedIds()}
              activeNodeId={activeNodeIdP1()}
              emptyMessage={
                showAst()
                  ? "No AST nodes in range."
                  : "No lowered IR nodes in range."
              }
              loading={loading()}
              onToggle={toggleNode}
              onHoverNode={handleHoverNode}
              onSelectNode={handleSelectNode}
            />
          </div>
        </>
      );
    }

    return (
      <>
        {renderPhase2Subbar()}
        {renderAlertsStrip()}
        <div class="ir-scroll">
          <IrTreeList
            nodes={evaluatedResult().nodes}
            collapsedIds={collapsedIds()}
            activeNodeId={activeNodeIdP2()}
            emptyMessage={
              appliedSelector()
                ? `No nodes match "${appliedSelector()}".`
                : "No evaluated nodes in range."
            }
            loading={loading()}
            onToggle={toggleNode}
            onHoverNode={handleHoverNode}
            onSelectNode={handleSelectNode}
          />
        </div>
      </>
    );
  };

  return (
    <div
      ref={(el) => {
        hostEl = el;
      }}
      class={{
        "side-list-view": true,
        "ir-inspector-view": true,
        "is-split": isSplitMode(),
      }}
    >
      <Show when={!isSplitMode()}>
        <DockViewHeader title="Notist IR">
          <button
            type="button"
            class="icon-btn"
            onClick={copyStageJson}
            disabled={!activeContext()?.inspectable}
            title="Copy current stage JSON"
            aria-label="Copy current stage JSON"
          >
            <Show when={copied()} fallback={<CopyIcon size={12} />}>
              <CheckIcon size={12} />
            </Show>
          </button>
          <button
            type="button"
            class="icon-btn"
            onClick={triggerManualRefresh}
            disabled={!activeContext()?.inspectable}
            title="Refresh IR snapshot"
            aria-label="Refresh IR snapshot"
          >
            <ResetIcon size={12} />
          </button>
          <button
            type="button"
            class="icon-btn"
            onClick={popOutToSplitTab}
            disabled={!activeContext()?.inspectable}
            title="Open Notist IR in split tab"
            aria-label="Open Notist IR in split tab"
          >
            <SplitRightIcon size={13} />
          </button>
        </DockViewHeader>
      </Show>

      {renderToolbar()}
      {renderBody()}
    </div>
  );
}
