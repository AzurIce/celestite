import { afterEach, describe, expect, it } from "bun:test";
import {
  mkdir,
  mkdtemp,
  open,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WorkspaceChangeEvent } from "../shared/ipc";
import { isMediaWatchPath, TEMP_PREFIX, WorkspaceWatcher } from "./fileWatch";

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 2500,
  stepMs = 20,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  return predicate();
}

describe("WorkspaceWatcher", () => {
  const tempDirs: string[] = [];
  const watchers: WorkspaceWatcher[] = [];

  afterEach(async () => {
    for (const w of watchers.splice(0)) {
      w.stop();
    }
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  const setupTempRoot = async (): Promise<string> => {
    const raw = await mkdtemp(join(tmpdir(), "celestite-watch-test-"));
    const real = await realpath(raw);
    tempDirs.push(real);
    return real;
  };

  it("detects direct in-place writes and atomic tmp->rename edits in root and nested dirs", async () => {
    const root = await setupTempRoot();
    await mkdir(join(root, "notes", "deep"), { recursive: true });
    await writeFile(join(root, "root.md"), "initial", "utf8");
    await writeFile(join(root, "notes", "deep", "doc.not"), "v1", "utf8");

    const received: WorkspaceChangeEvent[] = [];
    const watcher = new WorkspaceWatcher(
      {
        onChanges: (event) => received.push(event),
      },
      { debounceMs: 30 },
    );
    watchers.push(watcher);
    watcher.start(root);
    await watcher.setWatchedDirs(["notes/deep", "notes"]);

    // 1. Direct in-place write in root
    await writeFile(join(root, "root.md"), "updated-in-place", "utf8");
    expect(
      await waitForCondition(() =>
        received.some((e) =>
          e.changes.some((c) => c.path === "root.md" && c.kind === "changed"),
        ),
      ),
    ).toBe(true);

    // 2. Atomic save (write temp -> rename over target) in deep subdir
    const tmpTarget = join(root, "notes", "deep", ".external-atomic-tmp");
    const finalTarget = join(root, "notes", "deep", "doc.not");
    await writeFile(tmpTarget, "v2-atomic", "utf8");
    await rename(tmpTarget, finalTarget);

    expect(
      await waitForCondition(() =>
        received.some((e) =>
          e.changes.some(
            (c) => c.path === "notes/deep/doc.not" && c.kind === "changed",
          ),
        ),
      ),
    ).toBe(true);

    // 3. External deletion emits kind === "deleted"
    await rm(finalTarget);
    expect(
      await waitForCondition(() =>
        received.some((e) =>
          e.changes.some(
            (c) => c.path === "notes/deep/doc.not" && c.kind === "deleted",
          ),
        ),
      ),
    ).toBe(true);
  });

  it("suppresses Celestite self-writes without swallowing unrelated files or immediate external overwrites", async () => {
    const root = await setupTempRoot();
    const fileA = join(root, "a.md");
    const fileB = join(root, "b.md");
    await writeFile(fileA, "init-a", "utf8");
    await writeFile(fileB, "init-b", "utf8");

    const received: WorkspaceChangeEvent[] = [];
    const watcher = new WorkspaceWatcher(
      {
        onChanges: (event) => received.push(event),
      },
      { debounceMs: 35, selfWriteTtlMs: 1200 },
    );
    watchers.push(watcher);
    watcher.start(root);

    // Self-write to a.md via Celestite atomic save pattern
    watcher.recordSelfWrite("a.md", "self-saved-a");
    const tmpA = join(root, `${TEMP_PREFIX}1234`);
    await writeFile(tmpA, "self-saved-a", "utf8");
    await rename(tmpA, fileA);

    // Simultaneous external edit to b.md must NOT be swallowed by a.md's self-write!
    await writeFile(fileB, "external-b", "utf8");

    expect(
      await waitForCondition(() =>
        received.some((e) => e.changes.some((c) => c.path === "b.md")),
      ),
    ).toBe(true);

    // Wait briefly to confirm a.md self-write remained suppressed
    await new Promise((r) => setTimeout(r, 120));
    const sawSelfA = received.some((e) =>
      e.changes.some((c) => c.path === "a.md"),
    );
    expect(sawSelfA).toBe(false);

    // Now an immediate external tool overwrites a.md with DIFFERENT content while TTL is still active!
    await writeFile(fileA, "external-overwrite-a", "utf8");
    expect(
      await waitForCondition(() =>
        received.some((e) =>
          e.changes.some((c) => c.path === "a.md" && c.kind === "changed"),
        ),
      ),
    ).toBe(true);
  });

  it("re-attaches watcher when a watched subdirectory is deleted and recreated", async () => {
    const root = await setupTempRoot();
    const subDir = join(root, "sub");
    await mkdir(subDir, { recursive: true });
    await writeFile(join(subDir, "note.md"), "v1", "utf8");

    const received: WorkspaceChangeEvent[] = [];
    const watcher = new WorkspaceWatcher(
      {
        onChanges: (event) => received.push(event),
      },
      { debounceMs: 30 },
    );
    watchers.push(watcher);
    watcher.start(root);
    await watcher.setWatchedDirs(["sub"]);

    // Replace the entire `sub` directory (new inode on Linux)
    await rm(subDir, { recursive: true, force: true });
    await mkdir(subDir, { recursive: true });
    await writeFile(join(subDir, "note.md"), "v2", "utf8");

    // Wait for re-attach flush to run
    expect(await waitForCondition(() => received.length > 0)).toBe(true);
    received.length = 0;

    // Subsequent edit inside the recreated directory must still be caught!
    await writeFile(join(subDir, "note.md"), "v3-after-recreate", "utf8");
    expect(
      await waitForCondition(() =>
        received.some((e) =>
          e.changes.some(
            (c) => c.path === "sub/note.md" && c.kind === "changed",
          ),
        ),
      ),
    ).toBe(true);
  });

  it("stabilizes slow chunked media writes and reports final size/mtimeMs without premature events", async () => {
    const root = await setupTempRoot();
    const outDir = join(root, "video", "output");
    await mkdir(outDir, { recursive: true });
    const mp4Path = join(outDir, "demo.mp4");
    await writeFile(mp4Path, Buffer.alloc(64, 1));

    const received: WorkspaceChangeEvent[] = [];
    const watcher = new WorkspaceWatcher(
      {
        onChanges: (event) => received.push(event),
      },
      {
        debounceMs: 25,
        mediaStabilityMs: 180,
        mediaPollIntervalMs: 40,
        mediaMaxWaitMs: 2500,
      },
    );
    watchers.push(watcher);
    watcher.start(root);
    await watcher.setWatchedDirs(["video/output"]);

    // Simulate an in-place encoder (e.g. Ranim/ffmpeg): truncate to 0, then
    // write 4 chunks spaced 70ms apart before closing.
    const handle = await open(mp4Path, "w");
    try {
      for (let i = 0; i < 4; i++) {
        await handle.write(Buffer.alloc(256, i + 2));
        await new Promise((r) => setTimeout(r, 70));
      }
    } finally {
      await handle.close();
    }

    // Must NOT have emitted an incomplete partial size (< 1024) during the write
    const mediaEvents = () =>
      received.flatMap((e) =>
        e.changes.filter(
          (c) => c.path === "video/output/demo.mp4" && c.kind === "changed",
        ),
      );

    expect(await waitForCondition(() => mediaEvents().length >= 1, 2500)).toBe(
      true,
    );

    const events = mediaEvents();
    expect(events.length).toBe(1);
    expect(events[0]!.size).toBe(1024);
    expect(typeof events[0]!.mtimeMs).toBe("number");
  });

  it("auto-attaches missing desired target directories and penetrates .gitignore rules", async () => {
    const root = await setupTempRoot();
    await mkdir(join(root, "video"), { recursive: true });
    await writeFile(
      join(root, "video", ".gitignore"),
      "/output/\n/output*/\n*.mp4\n",
      "utf8",
    );

    const received: WorkspaceChangeEvent[] = [];
    const watcher = new WorkspaceWatcher(
      {
        onChanges: (event) => received.push(event),
      },
      {
        debounceMs: 25,
        mediaStabilityMs: 80,
        mediaPollIntervalMs: 25,
      },
    );
    watchers.push(watcher);
    watcher.start(root);

    // `video/output` does not exist yet when watch list is configured!
    await watcher.setWatchedDirs(["video/output"]);
    expect(watcher.getWatchedDirs()).toContain("video");
    expect(watcher.getWatchedDirs()).not.toContain("video/output");

    // Create `video/output` later -> watcher should auto-attach it
    const outDir = join(root, "video", "output");
    await mkdir(outDir, { recursive: true });
    expect(
      await waitForCondition(() =>
        watcher.getWatchedDirs().includes("video/output"),
      ),
    ).toBe(true);

    received.length = 0;

    // Write a gitignored .mp4 inside `video/output` -> must still fire change!
    const mp4Path = join(outDir, "opening.mp4");
    await writeFile(mp4Path, Buffer.alloc(512, 7));

    expect(
      await waitForCondition(() =>
        received.some((e) =>
          e.changes.some(
            (c) =>
              c.path === "video/output/opening.mp4" &&
              c.kind === "changed" &&
              c.size === 512,
          ),
        ),
      ),
    ).toBe(true);

    // Deleting a media file emits deleted immediately
    await rm(mp4Path);
    expect(
      await waitForCondition(() =>
        received.some((e) =>
          e.changes.some(
            (c) =>
              c.path === "video/output/opening.mp4" && c.kind === "deleted",
          ),
        ),
      ),
    ).toBe(true);
  });

  it("recognizes all supported audio extensions and waits for in-place .wav writes to stabilize", async () => {
    for (const ext of [
      "wav",
      "mp3",
      "flac",
      "ogg",
      "oga",
      "opus",
      "m4a",
      "aac",
      "weba",
    ]) {
      expect(isMediaWatchPath(`audio/mix.${ext}`)).toBe(true);
      expect(isMediaWatchPath(`audio/MIX.${ext.toUpperCase()}`)).toBe(true);
    }

    const root = await setupTempRoot();
    await mkdir(join(root, "audio", "renders"), { recursive: true });
    const wavPath = join(root, "audio", "renders", "stem.wav");
    await writeFile(wavPath, Buffer.alloc(64, 1));

    const received: WorkspaceChangeEvent[] = [];
    const watcher = new WorkspaceWatcher(
      {
        onChanges: (event) => received.push(event),
      },
      {
        debounceMs: 25,
        mediaStabilityMs: 180,
        mediaPollIntervalMs: 40,
        mediaMaxWaitMs: 2500,
      },
    );
    watchers.push(watcher);
    watcher.start(root);
    await watcher.setWatchedDirs(["audio/renders"]);

    // Simulate Audacity/Reaper overwriting a .wav in chunks
    const handle = await open(wavPath, "w");
    try {
      for (let i = 0; i < 4; i++) {
        await handle.write(Buffer.alloc(512, i + 3));
        await new Promise((r) => setTimeout(r, 70));
      }
    } finally {
      await handle.close();
    }

    const wavEvents = () =>
      received.flatMap((e) =>
        e.changes.filter(
          (c) => c.path === "audio/renders/stem.wav" && c.kind === "changed",
        ),
      );

    expect(await waitForCondition(() => wavEvents().length >= 1, 2500)).toBe(
      true,
    );

    const events = wavEvents();
    expect(events.length).toBe(1);
    expect(events[0]!.size).toBe(2048);
  });
});
