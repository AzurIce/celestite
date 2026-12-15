import { describe, expect, test } from "bun:test";
import { DEFAULT_WORKSPACE_SETTINGS } from "../../../shared/ipc";
import type { LspServerStatus } from "../../../shared/lsp";
import {
  formatStatusBarLspLabel,
  formatStatusBarLspTooltip,
  resolveStatusBarLsp,
} from "./statusBarLsp";

function makeStatus(
  serverId: string,
  state: LspServerStatus["state"],
  message?: string,
): LspServerStatus {
  return {
    serverId,
    name: serverId === "notist" ? "Notist" : serverId,
    state,
    command: serverId,
    args: serverId === "notist" ? ["lsp"] : [],
    ...(message !== undefined ? { message } : {}),
  };
}

describe("resolveStatusBarLsp", () => {
  test("returns matched server with live startup stage when matching file is open", () => {
    const info = resolveStatusBarLsp({
      activeRelPath: "notes/guide.md",
      activeLoadsText: true,
      settings: DEFAULT_WORKSPACE_SETTINGS,
      statuses: {
        notist: makeStatus("notist", "starting", "Loading direnv environment…"),
      },
    });

    expect(info?.server.id).toBe("notist");
    expect(info?.state).toBe("starting");
    expect(info?.message).toBe("Loading direnv environment…");
    expect(formatStatusBarLspLabel(info!)).toBe(
      "Notist · Loading direnv environment…",
    );
    expect(formatStatusBarLspTooltip(info!)).toContain(
      "Notist (notist lsp) · Loading direnv environment…",
    );
  });

  test("surfaces background starting server when no file tab is active", () => {
    const info = resolveStatusBarLsp({
      activeRelPath: null,
      activeLoadsText: false,
      settings: DEFAULT_WORKSPACE_SETTINGS,
      statuses: {
        notist: makeStatus("notist", "starting", "Initializing LSP…"),
      },
    });

    expect(info?.server.id).toBe("notist");
    expect(info?.state).toBe("starting");
    expect(formatStatusBarLspLabel(info!)).toBe("Notist · Initializing LSP…");
  });

  test("surfaces background starting server when a non-matching preview tab is active", () => {
    const info = resolveStatusBarLsp({
      activeRelPath: "assets/diagram.png",
      activeLoadsText: false,
      settings: DEFAULT_WORKSPACE_SETTINGS,
      statuses: {
        notist: makeStatus("notist", "starting"),
      },
    });

    expect(info?.server.id).toBe("notist");
    expect(info?.state).toBe("starting");
    expect(formatStatusBarLspLabel(info!)).toBe("Notist…");
  });

  test("hides server chip when no matching file is open and all servers are idle or ready", () => {
    const info = resolveStatusBarLsp({
      activeRelPath: null,
      activeLoadsText: false,
      settings: DEFAULT_WORKSPACE_SETTINGS,
      statuses: {
        notist: makeStatus("notist", "ready"),
        nil: makeStatus("nil", "idle"),
      },
    });

    expect(info).toBeNull();
  });

  test("clears startup detail once server transitions to ready", () => {
    const info = resolveStatusBarLsp({
      activeRelPath: "notes/guide.not",
      activeLoadsText: true,
      settings: DEFAULT_WORKSPACE_SETTINGS,
      statuses: {
        notist: makeStatus("notist", "ready"),
      },
    });

    expect(info?.state).toBe("ready");
    expect(formatStatusBarLspLabel(info!)).toBe("Notist");
    expect(formatStatusBarLspTooltip(info!)).toContain("Ready");
  });
});
