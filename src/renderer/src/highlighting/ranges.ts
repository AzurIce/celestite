export interface Span {
  from: number;
  to: number;
}

// The 0.26 web binding converts node offsets, included ranges and edits to
// UTF-16, but passes the query cursor's index bounds directly as byte offsets.
export function queryBounds(viewport: Span) {
  return { startIndex: viewport.from * 2, endIndex: viewport.to * 2 };
}

export function intersection(a: Span, b: Span): Span | undefined {
  const from = Math.max(a.from, b.from),
    to = Math.min(a.to, b.to);
  return from < to ? { from, to } : undefined;
}

// Also intersect nested injections with the parent's disjoint included ranges.
export function inRanges(span: Span, ranges: readonly Span[]): Span[] {
  if (!ranges.length) return [span];
  const result: Span[] = [];
  // A quotation can have one separate range per line. Skip the prefix
  // without scanning all previous lines for every token in the viewport.
  let lo = 0,
    hi = ranges.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (ranges[mid].to <= span.from) lo = mid + 1;
    else hi = mid;
  }
  for (let i = lo; i < ranges.length; i++) {
    const range = ranges[i];
    if (range.from >= span.to) break;
    const part = intersection(span, range);
    if (part) result.push(part);
  }
  return result;
}

// CodeMirror's visible ranges may be separated by folds, widgets or elided
// parts of long lines. Merge nearby ranges while leaving large gaps alone.
export function expandedRanges(visible: readonly Span[], length: number) {
  const margin = 1500;
  const ranges: Span[] = [];
  for (const span of visible) {
    const from = Math.max(0, span.from - margin);
    const to = Math.min(length, span.to + margin);
    const previous = ranges.at(-1);
    if (previous && previous.to >= from)
      previous.to = Math.max(previous.to, to);
    else ranges.push({ from, to });
  }
  return ranges;
}

export function covers(ranges: readonly Span[], visible: readonly Span[]) {
  let i = 0;
  for (const { from, to } of visible) {
    while (i < ranges.length && ranges[i].to < from) i++;
    if (i === ranges.length || ranges[i].from > from || ranges[i].to < to)
      return false;
  }
  return true;
}
