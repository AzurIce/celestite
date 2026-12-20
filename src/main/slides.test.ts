import { expect, mock, test } from "bun:test";

mock.module("electron", () => ({
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle: () => {} },
}));
const { previewUrl, SlidesPreview } = await import("./slides");

test("only accepts the local Slides server's canonical root URL", () => {
  const url = "http://127.0.0.1:49152/";
  expect(previewUrl(url)).toBe(url);
  for (const value of [
    "http://localhost:49152/",
    "http://127.0.0.1:8765/",
    "http://127.0.0.1:0/",
    "http://127.0.0.1:65536/",
    "http://127.0.0.1:49152@outside.test/",
    url + "redirect",
    url + "?next=other",
    "log " + url,
    "file:///tmp/",
  ]) {
    expect(() => previewUrl(value)).toThrow();
  }
});

test("stop invalidates pending starts, including their late errors", async () => {
  let reject!: (error: Error) => void;
  const pending = new Promise<string>((_, fail) => {
    reject = fail;
  });
  const resolve = mock(() => pending);
  const open = mock(async () => {});
  const slides = new SlidesPreview(resolve, () => {}, open);
  const first = slides.start("Talk draft.md");
  await slides.start("Other.md");
  expect(resolve).toHaveBeenCalledTimes(1);
  expect(slides.snapshot()).toEqual({
    status: "starting",
    path: "Talk draft.md",
  });
  slides.stop();
  reject(new Error("stale"));
  await first;
  await slides.open();
  expect(slides.snapshot()).toEqual({ status: "idle", error: undefined });
  expect(open).not.toHaveBeenCalled();
});

test("rejects unsupported inputs, directories and missing notes before launch", async () => {
  const open = mock(async () => {});
  const slides = new SlidesPreview(
    async (path) =>
      path === "folder.md"
        ? import.meta.dirname
        : import.meta.path + ".missing",
    () => {},
    open,
  );
  for (const path of ["image.png", "folder.md", "missing.nmd"]) {
    await slides.start(path);
    expect(slides.snapshot()).toMatchObject({
      status: "idle",
      error: expect.any(String),
    });
  }
  expect(open).not.toHaveBeenCalled();
});
