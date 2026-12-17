import { ChangeSet } from "@codemirror/state";
import { expect, test } from "bun:test";
import type { HighlightRequest, HighlightReply } from "./protocol";
import type { Highlight } from "./tokens";

test("real Worker isolates split panes across open, delta, scroll and close", async () => {
  const worker = new Worker(new URL("./worker.ts", import.meta.url), {
    type: "module",
  });
  function request(message: Exclude<HighlightRequest, { type: "close" }>) {
    return new Promise<Highlight[]>((resolve, reject) => {
      function received({ data }: MessageEvent<HighlightReply>) {
        if (data.id !== message.id) return;
        worker.removeEventListener("message", received);
        if ("error" in data) reject(new Error(data.error));
        else resolve(data.tokens);
      }
      worker.addEventListener("message", received);
      worker.postMessage(message);
    });
  }
  const source = "fn greet() -> Inline;";
  const open: HighlightRequest = {
    id: 1,
    type: "open",
    language: "notist",
    lines: [source],
    viewports: [{ from: 0, to: source.length }],
  };
  try {
    const [left, right] = await Promise.all([
      request(open),
      request({ ...open, id: 2 }),
    ]);
    expect(left).toEqual(right);
    expect(left).toContainEqual({ from: 3, to: 8, kind: "function" });

    const edit = ChangeSet.of(
      [
        { from: 0, insert: "// 🍊\n" },
        { from: 3, to: 8, insert: "你好" },
      ],
      source.length,
    );
    const updated = await request({
      type: "update",
      id: 1,
      changes: edit.toJSON(),
      viewports: [{ from: 0, to: edit.newLength }],
    });
    expect(updated).toContainEqual({ from: 9, to: 11, kind: "function" });
    worker.postMessage({ type: "close", id: 1 } satisfies HighlightRequest);

    const viewport = { from: 3, to: 8 };
    const remaining = await request({
      type: "update",
      id: 2,
      viewports: [viewport],
    });
    expect(remaining).toEqual([{ ...viewport, kind: "function" }]);
    const error = await request({
      type: "update",
      id: 1,
      viewports: [viewport],
    }).catch((e: Error) => e.message);
    expect(error).toContain("Unknown highlighting session");
  } finally {
    worker.terminate();
  }
});
