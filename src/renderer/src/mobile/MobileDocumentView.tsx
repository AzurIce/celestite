import {
  createEffect,
  createMemo,
  createSignal,
  lazy,
  Loading,
  Match,
  Show,
  Switch,
} from "solid-js";
import { getNotistClient } from "../notist/client";
import {
  isNotistPackageViewEditorId,
  type DiscoveredPackageView,
} from "../notist/packageViews";
import type { RenderedHeading } from "../notist/types";
import type { WorkspaceState } from "../store/workspace";
import { getTransport, isAuthStatusError } from "../transport";
import type { NoteDocument } from "../types";
import type { EditorContext } from "../workbench/types";
import { MobileCodeViewer } from "./MobileCodeViewer";
import { MobilePackageViewHost } from "./MobilePackageViewHost";
import {
  classifyMobileDocumentKind,
  getFileBaseName,
  getParentDir,
} from "./mode";
import { NotistReaderView } from "./NotistReaderView";

const LazyPdfViewer = lazy(() => import("../editors/PdfViewer"), {
  export: "PdfViewer",
});
const LazyOfficeViewer = lazy(() => import("../editors/OfficeViewer"), {
  export: "OfficeViewer",
});
const LazyImageViewer = lazy(() => import("../editors/ImageViewer"), {
  export: "ImageViewer",
});
const LazyVideoViewer = lazy(() => import("../editors/VideoViewer"), {
  export: "VideoViewer",
});
const LazyAudioViewer = lazy(() => import("../editors/AudioViewer"), {
  export: "AudioViewer",
});
const LazyEmlViewer = lazy(() => import("../editors/EmlViewer"), {
  export: "EmlViewer",
});
const LazyCsvEditor = lazy(() => import("../editors/CsvEditor"), {
  export: "CsvEditor",
});

export interface MobileDocumentViewProps {
  relPath: string;
  vaultRoot: string;
  refreshTick: number;
  sourceText?: string | null;
  activeViewId?: string;
  pendingAnchor: string | null;
  targetLine: number | null;
  onConsumeAnchor: () => void;
  onConsumeTargetLine?: () => void;
  onHeadingsChange: (headings: RenderedHeading[]) => void;
  onAvailableViewsChange?: (views: DiscoveredPackageView[]) => void;
  onSelectView?: (viewId: string) => void;
  onViewMissingAuthoritatively?: () => void;
  onNavigateLink: (rawTarget: string) => void;
  onOpenLocation: (relPath: string, line?: number) => void;
  onAuthRequired: () => void;
  onOfflineCacheState?: (fromCache: boolean) => void;
  getScrollContainer: () => HTMLElement | undefined;
  onArticleHostRef?: (el: HTMLDivElement) => void;
  onContentRendered?: () => void;
}

/**
 * Lightweight read-only adapter so existing media/document viewers
 * (`PdfViewer`, `OfficeViewer`, `ImageViewer`, `VideoViewer`, `EmlViewer`,
 * `CsvEditor`) can mount cleanly inside the mobile reader without loading
 * desktop Workbench, TabManager, CodeMirror 6, or xterm.
 */
function MobileAdaptedViewer(props: {
  relPath: string;
  kind: "pdf" | "office" | "image" | "video" | "audio" | "eml" | "csv";
  refreshTick: number;
  onOpenLocation: (relPath: string, line?: number) => void;
  onAuthRequired: () => void;
}) {
  const [textContent, setTextContent] = createSignal("");
  const [textLoaded, setTextLoaded] = createSignal(props.kind !== "csv");
  const [textError, setTextError] = createSignal<string | null>(null);
  let viewStateCache: unknown = undefined;

  createEffect(
    () => ({
      relPath: props.relPath,
      kind: props.kind,
      tick: props.refreshTick,
    }),
    ({ relPath, kind }) => {
      if (kind !== "csv") {
        setTextLoaded(true);
        setTextError(null);
        return;
      }
      let cancelled = false;
      setTextLoaded(false);
      setTextError(null);
      void getTransport()
        .readFile(relPath)
        .then((content) => {
          if (cancelled) return;
          setTextContent(content);
          setTextLoaded(true);
        })
        .catch((err) => {
          if (cancelled) return;
          if (isAuthStatusError(err)) {
            props.onAuthRequired();
            return;
          }
          setTextError(err instanceof Error ? err.message : "无法读取表格");
        });
      return () => {
        cancelled = true;
      };
    },
  );

  const doc = createMemo<NoteDocument>(() => ({
    id: `mobile:${props.relPath}`,
    name: getFileBaseName(props.relPath),
    folder: getParentDir(props.relPath),
    loaded: textLoaded(),
    savedContent: textContent(),
    content: textContent(),
    readOnly: true,
    diskRevision: props.refreshTick,
  }));

  const stubWorkspace = {
    updateContent: () => {},
  } as unknown as WorkspaceState;

  const ctx: EditorContext = {
    tabId: `mobile-tab:${props.relPath}`,
    paneId: "mobile-pane",
    isActivePane: () => true,
    doc,
    workspace: stubWorkspace,
    setStatusItems: () => {},
    registerSaveHandler: () => {},
    openLocation: (relPath: string, line: number) => {
      props.onOpenLocation(relPath, line + 1);
    },
    pendingLocation: () => null,
    clearPendingLocation: () => {},
    getViewState: <T,>() => viewStateCache as T | undefined,
    setViewState: <T,>(state: T) => {
      viewStateCache = state;
    },
  };

  return (
    <Show
      when={!textError()}
      fallback={
        <div class="mobile-reader-error">
          <p class="mobile-reader-error-title">无法加载文件</p>
          <p class="mobile-reader-error-detail">{textError()}</p>
        </div>
      }
    >
      <div class={`mobile-viewer-stage is-${props.kind}`}>
        <Loading
          fallback={<div class="mobile-reader-status">正在加载查看器…</div>}
        >
          <Switch>
            <Match when={props.kind === "pdf"}>
              <LazyPdfViewer ctx={ctx} />
            </Match>
            <Match when={props.kind === "office"}>
              <LazyOfficeViewer ctx={ctx} />
            </Match>
            <Match when={props.kind === "image"}>
              <LazyImageViewer ctx={ctx} />
            </Match>
            <Match when={props.kind === "video"}>
              <LazyVideoViewer ctx={ctx} />
            </Match>
            <Match when={props.kind === "audio"}>
              <LazyAudioViewer ctx={ctx} />
            </Match>
            <Match when={props.kind === "eml"}>
              <LazyEmlViewer ctx={ctx} />
            </Match>
            <Match when={props.kind === "csv"}>
              <LazyCsvEditor ctx={ctx} />
            </Match>
          </Switch>
        </Loading>
      </div>
    </Show>
  );
}

export function MobileDocumentView(props: MobileDocumentViewProps) {
  const notistClient = getNotistClient();
  const docKind = createMemo(() => classifyMobileDocumentKind(props.relPath));

  // Track discovered `@!View` dynamic views for Notist documents reactively
  createEffect(
    () => ({
      relPath: props.relPath,
      kind: docKind(),
      views:
        docKind() === "notist"
          ? notistClient.getDocumentPackageViews(props.relPath)
          : [],
    }),
    ({ kind, views }) => {
      if (kind !== "notist") {
        props.onHeadingsChange([]);
        props.onAvailableViewsChange?.([]);
        return;
      }
      props.onAvailableViewsChange?.(views);
    },
  );

  const isPackageView = createMemo(
    () =>
      docKind() === "notist" &&
      Boolean(
        props.activeViewId && isNotistPackageViewEditorId(props.activeViewId),
      ),
  );

  // Keyed descriptor guarantees heavy viewers (PDF.js / Office WASM / EML / CSV / Package Views)
  // fully unmount and dispose their resources whenever the user switches files or views.
  const viewerKey = createMemo(() =>
    isPackageView()
      ? `pkg-view::${props.activeViewId}::${props.relPath}`
      : `${docKind()}::${props.relPath}`,
  );

  return (
    <Show when={viewerKey()} keyed>
      {(_key) => {
        const kind = docKind();
        if (kind === "notist") {
          if (isPackageView() && props.activeViewId) {
            return (
              <MobilePackageViewHost
                relPath={props.relPath}
                vaultRoot={props.vaultRoot}
                editorId={props.activeViewId}
                refreshTick={props.refreshTick}
                sourceText={props.sourceText}
                onOpenLocation={props.onOpenLocation}
                onSwitchToReader={() => props.onSelectView?.("reader")}
                onViewMissingAuthoritatively={
                  props.onViewMissingAuthoritatively
                }
                onAuthRequired={props.onAuthRequired}
              />
            );
          }
          return (
            <NotistReaderView
              relPath={props.relPath}
              vaultRoot={props.vaultRoot}
              refreshTick={props.refreshTick}
              sourceText={props.sourceText}
              pendingAnchor={props.pendingAnchor}
              targetLine={props.targetLine}
              onConsumeAnchor={props.onConsumeAnchor}
              onConsumeTargetLine={props.onConsumeTargetLine}
              onHeadingsChange={props.onHeadingsChange}
              onNavigateLink={props.onNavigateLink}
              onAuthRequired={props.onAuthRequired}
              onOfflineCacheState={props.onOfflineCacheState}
              getScrollContainer={props.getScrollContainer}
              onHostRef={props.onArticleHostRef}
              onContentRendered={props.onContentRendered}
            />
          );
        }

        if (kind === "code") {
          return (
            <MobileCodeViewer
              relPath={props.relPath}
              refreshTick={props.refreshTick}
              targetLine={props.targetLine}
              onAuthRequired={props.onAuthRequired}
              onHostRef={props.onArticleHostRef}
              onContentRendered={props.onContentRendered}
            />
          );
        }

        if (kind === "unsupported") {
          const downloadUrl = getTransport().assets.workspaceFileUrl(
            props.relPath,
          );
          return (
            <div class="mobile-reader-error">
              <p class="mobile-reader-error-title">
                暂不支持内嵌预览此文件格式
              </p>
              <p class="mobile-reader-error-detail">{props.relPath}</p>
              <a
                class="mobile-download-btn"
                href={downloadUrl}
                target="_blank"
                rel="noopener noreferrer"
              >
                下载或在新标签打开
              </a>
            </div>
          );
        }

        return (
          <MobileAdaptedViewer
            relPath={props.relPath}
            kind={kind}
            refreshTick={props.refreshTick}
            onOpenLocation={props.onOpenLocation}
            onAuthRequired={props.onAuthRequired}
          />
        );
      }}
    </Show>
  );
}
