import { expect, test } from "bun:test";
import { covers, expandedRanges, inRanges } from "./ranges";

test("prefetch coalesces nearby fragments without painting through large folds", () => {
  const visible = [
    { from: 0, to: 6 },
    { from: 50, to: 300 },
    { from: 9000, to: 9990 },
  ];
  const ranges = expandedRanges(visible, 10000);
  expect(ranges).toHaveLength(2);
  expect(ranges[0].from).toBe(0);
  expect(ranges[1].to).toBe(10000);
  expect(covers(ranges, visible)).toBeTrue();
  expect(
    covers(ranges, [
      { from: 1, to: 350 },
      { from: 8800, to: 9800 },
    ]),
  ).toBeTrue();
  expect(covers(ranges, [{ from: 300, to: 9000 }])).toBeFalse();
  expect(covers(ranges, [{ from: 4200, to: 5000 }])).toBeFalse();
});

test("clips tokens to disjoint included ranges and skips prefix markers", () => {
  const ranges = [
    { from: 5, to: 10 },
    { from: 12, to: 18 },
    { from: 20, to: 22 },
  ];
  expect(inRanges({ from: 10, to: 12 }, ranges)).toEqual([]);
  expect(inRanges({ from: 8, to: 21 }, ranges)).toEqual([
    { from: 8, to: 10 },
    ranges[1],
    { from: 20, to: 21 },
  ]);
});
