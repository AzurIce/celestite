import { ChangeSet } from "@codemirror/state";
import { expect, test } from "bun:test";
import { lookupNotistAnchor, openHighlightSession } from "./client";
import type {
  HighlightRequest,
  HighlightReply,
  MinimapHighlightReply,
} from "./protocol";
import type { Highlight } from "./tokens";

test("one-shot Data ID lookups do not replace an active syntax session", async () => {
  const source = "@Wide**text**";
  const range = [{ from: 0, to: source.length }];
  let receive: (reply: HighlightReply) => void;
  const first = new Promise<HighlightReply>((resolve) => {
    receive = resolve;
  });
  const session = openHighlightSession(
    "notist_markdown",
    [source],
    range,
    (reply) => receive(reply),
  );
  try {
    const [initial, line, missing] = await Promise.all([
      first,
      lookupNotistAnchor('@Data { id: "intro" }\n## Intro', "intro"),
      lookupNotistAnchor('@!{ id: "doc" }\n## Title', "doc"),
    ]);
    expect(line).toBe(1);
    expect(missing).toBeNull();
    expect("tokens" in initial && initial.tokens).toContainEqual({
      from: 1,
      to: 5,
      kind: "type",
    });
    const next = new Promise<HighlightReply>((resolve) => {
      receive = resolve;
    });
    session.update(range);
    expect(await next).toEqual(initial);
  } finally {
    session.close();
  }
});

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

test("shallow minimap highlight query reuses root tree without breaking main session", async () => {
  const lines = [
    "export function alpha(x: number): string {",
    "  return String(x);",
    "}",
    ...Array.from({ length: 20 }, (_, i) => `const v${i} = ${i};`),
    "export function omega(y: boolean): number {",
    "  return y ? 1 : 0;",
    "}",
  ];
  const fullText = lines.join("\n");
  const firstLineRange = { from: 0, to: lines[0].length };
  const minimapRange = { from: 0, to: fullText.length };

  let resolveMain!: (reply: HighlightReply) => void;
  let resolveMini!: (reply: MinimapHighlightReply) => void;
  const mainPromise = new Promise<HighlightReply>((r) => {
    resolveMain = r;
  });
  const miniPromise = new Promise<MinimapHighlightReply>((r) => {
    resolveMini = r;
  });

  const session = openHighlightSession(
    "typescript",
    lines,
    [firstLineRange],
    (reply) => resolveMain(reply),
    (reply) => resolveMini(reply),
  );
  try {
    const mainReply = await mainPromise;
    expect("tokens" in mainReply).toBe(true);

    session.requestMinimap(minimapRange, 7);
    const miniReply = await miniPromise;
    expect(miniReply.type).toBe("minimap");
    expect(miniReply.seq).toBe(7);
    expect(miniReply.range).toEqual(minimapRange);
    // Should include tokens well outside the initial firstLineRange viewport
    expect(
      miniReply.tokens.some(
        (t) =>
          t.kind === "function" && fullText.slice(t.from, t.to) === "omega",
      ),
    ).toBe(true);
  } finally {
    session.close();
  }
});
