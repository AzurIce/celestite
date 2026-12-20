import { execFile, spawn, type ChildProcess } from "node:child_process";
import { stat } from "node:fs/promises";
import { promisify } from "node:util";
import type { SlidesState } from "../shared/ipc";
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
  ) {}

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
      if (this.state === state)
        this.update({
          ...state,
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
        env,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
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
        if (signal.aborted || this.state.status !== "starting") return;
        output += chunk;
        const end = output.indexOf("\n");
        if (end < 0) {
          if (output.length >= 256) fail("Invalid Slides preview address.");
          return;
        }
        clearTimeout(timer);
        let url: string;
        try {
          url = previewUrl(output.slice(0, end).replace(/\r$/, ""));
        } catch {
          return fail("Invalid Slides preview address.");
        }
        this.update({ status: "running", path, url });
        void this.open();
      });
    } catch (err) {
      fail(err instanceof Error ? err.message : String(err));
    }
  }
}
