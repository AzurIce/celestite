import { describe, expect, test } from "bun:test";
import { EditorState } from "@codemirror/state";
import {
  inspectHighlightField,
  setInspectFlashEffect,
  setInspectHoverEffect,
} from "./inspectHighlight";

function collectDecorationClasses(state: EditorState): Array<{
  from: number;
  to: number;
  className: string;
}> {
  const field = state.field(inspectHighlightField);
  const items: Array<{ from: number; to: number; className: string }> = [];
  const iter = field.decorations.iter();
  while (iter.value) {
    const spec = iter.value.spec as { class?: string };
    items.push({
      from: iter.from,
      to: iter.to,
      className: spec.class ?? "",
    });
    iter.next();
  }
  return items;
}

describe("inspectHighlightField", () => {
  test("applies hover and flash decorations without altering selection", () => {
    const initial = EditorState.create({
      doc: "- 品质\n  #components.quality_utility_curve()\n",
      selection: { anchor: 0 },
      extensions: [inspectHighlightField],
    });

    const withHover = initial.update({
      effects: setInspectHoverEffect.of({ from: 7, to: 42 }),
    }).state;
    expect(withHover.selection.main.anchor).toBe(0);
    expect(collectDecorationClasses(withHover)).toEqual([
      { from: 7, to: 42, className: "cm-inspect-hover" },
    ]);

    const withBoth = withHover.update({
      effects: setInspectFlashEffect.of({ from: 7, to: 42 }),
    }).state;
    expect(
      collectDecorationClasses(withBoth)
        .map((d) => d.className)
        .sort(),
    ).toEqual(["cm-inspect-flash", "cm-inspect-hover"]);

    // Mapping across document edits preserves highlight range cleanly
    const afterEdit = withBoth.update({
      changes: { from: 0, insert: "XX" },
    }).state;
    const afterEditItems = collectDecorationClasses(afterEdit);
    expect(afterEditItems.every((d) => d.from === 9 && d.to === 44)).toBe(true);
    expect(afterEditItems.map((d) => d.className).sort()).toEqual([
      "cm-inspect-flash",
      "cm-inspect-hover",
    ]);

    // Clearing hover leaves flash intact
    const flashOnly = afterEdit.update({
      effects: setInspectHoverEffect.of(null),
    }).state;
    expect(collectDecorationClasses(flashOnly)).toEqual([
      { from: 9, to: 44, className: "cm-inspect-flash" },
    ]);
  });

  test("highlights line decoration when range is zero-width", () => {
    const initial = EditorState.create({
      doc: "line 1\nline 2\n",
      extensions: [inspectHighlightField],
    });

    const flashed = initial.update({
      effects: setInspectFlashEffect.of({ from: 7, to: 7 }),
    }).state;
    expect(collectDecorationClasses(flashed)).toEqual([
      { from: 7, to: 7, className: "cm-inspect-flash-line" },
    ]);
  });
});
