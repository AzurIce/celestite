import { expect, test } from "bun:test";
import { mapLine } from "./slideSync";

test("maps a dirty document both ways without counting UTF-8 bytes", () => {
  const saved = "# 中文😀\n\n---\n\n```js\nlet n = 1;\n```";
  const dirty = "草稿\n\n" + saved;
  expect(mapLine(saved, dirty, 5)).toBe(7);
  expect(mapLine(dirty, saved, 7)).toBe(5);
  expect(mapLine(dirty, saved, 0)).toBeUndefined();
  expect(mapLine(saved, saved.replace("中文", "标题"), 0)).toBe(0);
  expect(mapLine(saved, dirty, 7)).toBeUndefined();
  expect(mapLine("A\nB", "B\nA", 0)).toBeUndefined();
  expect(mapLine(saved, dirty, -1)).toBeUndefined();
});
