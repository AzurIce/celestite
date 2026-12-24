import { EditorView } from "@codemirror/view";
import type { SlidesState } from "@shared/ipc";
import { getTransport } from "../../transport";

// CodeMirror and the snapshot both use LF. Keep a single edited row in
// place and skip ambiguous multi-line replacements until the next build.
export function mapLine(from: string, to: string, line: number) {
  const a = from.split("\n"),
    b = to.split("\n");
  if (line < 0 || line >= a.length || !Number.isInteger(line)) return;
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  if (line < i) return line;
  let j = a.length,
    k = b.length;
  while (j > i && k > i && a[j - 1] === b[k - 1]) {
    j--;
    k--;
  }
  if (line >= j) return line + k - j;
  if (j - i === 1 && k - i === 1) return line;
}

export function connectSlides(view: EditorView, path: () => string) {
  const transport = getTransport();
  if (!transport.capabilities.slides) return () => {};
  let state: SlidesState = { status: "idle" };
  const stopState = transport.onSlidesState((s) => {
    state = s;
  });
  const snapshot = () =>
    state.status === "running" && state.path === path()
      ? state.snapshot
      : undefined;
  let down: PointerEvent | undefined;
  const press = (e: PointerEvent) => {
    down = e;
  };
  const drag = (e: PointerEvent) => {
    if (
      down &&
      Math.hypot(e.clientX - down.clientX, e.clientY - down.clientY) > 4
    )
      down = undefined;
  };
  const click = (e: MouseEvent) => {
    const start = down;
    down = undefined;
    const saved = snapshot();
    if (
      !saved ||
      !start ||
      e.button ||
      e.defaultPrevented ||
      e.shiftKey ||
      e.metaKey ||
      e.altKey ||
      e.ctrlKey ||
      Math.hypot(e.clientX - start.clientX, e.clientY - start.clientY) > 4 ||
      (e.target as Element).closest(
        "a,button,input,select,textarea,[role=button],[role=link],[contenteditable=false]",
      )
    )
      return;
    const doc = view.state.doc;
    const pos = view.posAtCoords({ x: e.clientX, y: e.clientY });
    if (pos == null) return;
    const line = mapLine(
      doc.toString(),
      saved.source,
      doc.lineAt(pos).number - 1,
    );
    if (line !== undefined)
      transport.slideCursor({
        path: path(),
        revision: saved.revision,
        line,
      });
  };
  view.contentDOM.addEventListener("pointerdown", press);
  view.contentDOM.addEventListener("pointermove", drag);
  view.contentDOM.addEventListener("click", click);
  let flash: Animation | undefined;
  let frame = 0;
  const stopCursor = transport.onSlideCursor((cursor) => {
    const saved = snapshot();
    if (
      !saved ||
      cursor.path !== path() ||
      cursor.revision !== saved.revision ||
      !view.dom.getClientRects().length
    )
      return;
    const doc = view.state.doc;
    const line = mapLine(saved.source, doc.toString(), cursor.line);
    if (line === undefined) return;
    const anchor = doc.line(line + 1).from;
    view.dispatch({
      selection: { anchor },
      effects: EditorView.scrollIntoView(anchor, { y: "center" }),
    });
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(() => {
      if (view.state.doc !== doc || snapshot() !== saved) return;
      const { node } = view.domAtPos(anchor);
      const el = node instanceof Element ? node : node.parentElement;
      flash?.cancel();
      flash = el
        ?.closest(".cm-line")
        ?.animate(
          [
            { backgroundColor: "rgba(80,155,255,.36)" },
            { backgroundColor: "transparent" },
          ],
          1450,
        );
    });
  });
  return () => {
    stopState();
    stopCursor();
    flash?.cancel();
    cancelAnimationFrame(frame);
    view.contentDOM.removeEventListener("pointerdown", press);
    view.contentDOM.removeEventListener("pointermove", drag);
    view.contentDOM.removeEventListener("click", click);
  };
}
