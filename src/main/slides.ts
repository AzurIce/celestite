import { execFile, spawn, type ChildProcess } from "node:child_process";
import { stat } from "node:fs/promises";
import { promisify } from "node:util";
import { randomBytes } from "node:crypto";
import type { SlideCursor, SlidesState } from "../shared/ipc";
import { isSlideDocument } from "../shared/languages";

type Tool = { cwd: string; env: NodeJS.ProcessEnv; executable: string };

async function probe(tool: Tool, signal?: AbortSignal) {
  const { executable, cwd, env } = tool;
  try {
    const { stdout } = await promisify(execFile)(
      executable,
      ["slide", "dev", "--help"],
      {
        env,
        cwd,
        timeout: 4000,
        windowsHide: true,
        signal,
      },
    );
    if (/\bslide dev\b/.test(stdout)) return tool;
  } catch {
    // A pre-slide CLI exits with a clap error for this command.
  }
  throw new Error(
    "The workspace notist must support ‘notist slide dev’. Check the executable or upgrade Notist.",
  );
}

export function previewUrl(line: string): string {
  const match = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})\/$/.exec(line);
  if (!match || Number(match[1]) > 65535 || match[1] === "8765")
    throw new Error("Invalid Slides preview address");
  return line;
}

export class SlidesPreview {
  private session?: AbortController;
  private child?: ChildProcess;
  private state: SlidesState = { status: "idle" };
  constructor(
    private resolveFile: (path: string) => Promise<string>,
    private publish: (state: SlidesState) => void,
    private resolveTool: () => Promise<Tool>,
    private openBrowser: (url: string) => Promise<void>,
    private reveal?: (cursor: SlideCursor) => void,
  ) {}

  locate(cursor: SlideCursor) {
    const state = this.state;
    if (
      state.status !== "running" ||
      !state.snapshot ||
      cursor?.path !== state.path ||
      cursor.revision !== state.snapshot.revision ||
      !Number.isSafeInteger(cursor.line) ||
      cursor.line < 0
    )
      return;
    this.child?.stdin?.write(
      JSON.stringify({ revision: cursor.revision, line: cursor.line }) + "\n",
    );
  }

  private receive(line: string) {
    const state = this.state;
    if (state.status !== "running") return;
    try {
      const { revision, source, line: row } = JSON.parse(line);
      if (typeof revision !== "string" || !/^[a-f0-9]{64}$/.test(revision))
        return;
      if (typeof source === "string")
        this.update({
          ...state,
          snapshot: { revision, source: source.replace(/\r\n/g, "\n") },
        });
      else if (
        revision === state.snapshot?.revision &&
        Number.isSafeInteger(row) &&
        row >= 0
      )
        this.reveal?.({ path: state.path, revision, line: row });
    } catch {
      // Ignore unrelated CLI output after the address.
    }
  }

  async unavailable(): Promise<string | null> {
    try {
      await probe(await this.resolveTool());
      return null;
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  }

  snapshot() {
    return this.state;
  }
  private update(state: SlidesState) {
    this.state = state;
    this.publish(state);
  }

  stop(error?: string) {
    this.session?.abort();
    this.session = undefined;
    const child = this.child;
    this.child = undefined;
    if (child && child.exitCode === null && child.signalCode === null) {
      child.kill();
      const timer = setTimeout(() => child.kill("SIGKILL"), 1000);
      timer.unref();
      child.once("exit", () => clearTimeout(timer));
    }
    this.update({ status: "idle", error });
  }

  async open() {
    const state = this.state;
    if (state.status !== "running") return;
    try {
      await this.openBrowser(state.url);
    } catch {
      if (this.state.status === "running" && this.state.url === state.url)
        this.update({
          ...this.state,
          error: "Could not open browser. Copy the link to open manually.",
        });
    }
  }

  async start(path: string) {
    if (this.session) return;
    if (typeof path !== "string" || !isSlideDocument(path))
      return this.stop("Select a saved Markdown or Notist note.");
    const session = new AbortController();
    this.session = session;
    const { signal } = session;
    this.update({ status: "starting", path });
    const fail = (message: string) => {
      if (!signal.aborted) this.stop(message);
    };
    try {
      const file = await this.resolveFile(path);
      if (!(await stat(file)).isFile())
        throw new Error("Save the note before previewing.");
      if (signal.aborted) return;
      const tool = await this.resolveTool();
      if (signal.aborted) return;
      const { executable, cwd, env } = await probe(tool, signal);
      if (signal.aborted) return;
      const child = spawn(executable, ["slide", "dev", file, "0"], {
        cwd,
        env: { ...env, NOTIST_SLIDE_SESSION: randomBytes(32).toString("hex") },
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
      child.stdin.on("error", () => {
        /* Child exit is handled below. */
      });
      this.child = child;
      const timer = setTimeout(() => fail("Slides startup timed out."), 15000);
      signal.addEventListener("abort", () => clearTimeout(timer), {
        once: true,
      });
      let output = "";
      let detail = "";
      child.stderr.setEncoding("utf8").on("data", (chunk) => {
        detail = (detail + chunk).slice(-500);
      });
      child.once("error", (err) => fail(err.message));
      child.once("exit", (code, reason) =>
        fail("Slides exited (" + (reason ?? code) + "). " + detail.trim()),
      );
      child.stdout.setEncoding("utf8").on("data", (chunk) => {
        if (signal.aborted) return;
        output += chunk;
        let end;
        while ((end = output.indexOf("\n")) >= 0) {
          const line = output.slice(0, end).replace(/\r$/, "");
          output = output.slice(end + 1);
          if (this.state.status === "starting") {
            clearTimeout(timer);
            try {
              const url = previewUrl(line);
              this.update({ status: "running", path, url });
              void this.open();
            } catch {
              return fail("Invalid Slides preview address.");
            }
          } else this.receive(line);
        }
        if (this.state.status === "starting" && output.length >= 256)
          fail("Invalid Slides preview address.");
      });
    } catch (err) {
      fail(err instanceof Error ? err.message : String(err));
    }
  }
}
