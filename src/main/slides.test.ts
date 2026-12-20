import { expect, mock, test } from "bun:test";

mock.module("electron", () => ({
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle: () => {} },
}));
const missing = async () => {
  throw new Error("notist missing from PATH");
};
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
  const slides = new SlidesPreview(resolve, () => {}, missing, open);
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
    missing,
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

test("missing and pre-slide executables explain why preview is disabled", async () => {
  const show = (resolve: ConstructorParameters<typeof SlidesPreview>[2]) =>
    new SlidesPreview(
      async () => import.meta.path,
      () => {},
      resolve,
      async () => {},
    );
  expect(await show(missing).unavailable()).toContain("PATH");
  const old = show(async () => ({
    executable: process.execPath,
    env: process.env,
    cwd: import.meta.dirname,
  }));
  expect(await old.unavailable()).toContain("notist slide dev");
});

test("launch and stop a capable workspace CLI without opening a browser", async () => {
  const { mkdtemp, writeFile, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const cwd = await mkdtemp(join(tmpdir(), "slides-test-"));
  const executable = join(cwd, "notist");
  const file = join(cwd, "demo with spaces.md");
  const open = mock(async () => {});
  const slides = new SlidesPreview(
    async () => file,
    () => {},
    async () => ({ cwd, executable, env: { ...process.env, FILE: file } }),
    open,
  );
  try {
    await writeFile(file, "# Hello");
    await writeFile(
      executable,
      `#!/bin/sh
test "$1 $2" = "slide dev" || exit 1
if test "$3" = --help; then echo 'Usage: notist slide dev'; exit; fi
test "$3" = "$FILE" && test "$4" = 0 || exit 1
echo http://127.0.0.1:45678/
exec sleep 10
`,
      { mode: 0o755 },
    );
    expect(await slides.unavailable()).toBeNull();
    await slides.start("demo with spaces.md");
    for (let i = 0; i < 100 && slides.snapshot().status === "starting"; i++)
      await Bun.sleep(10);
    expect(slides.snapshot().status).toBe("running");
    expect(open).toHaveBeenCalledWith("http://127.0.0.1:45678/");
  } finally {
    slides.stop();
    await rm(cwd, { recursive: true, force: true });
  }
  expect(slides.snapshot().status).toBe("idle");
});
