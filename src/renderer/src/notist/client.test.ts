import { describe, expect, test } from "bun:test";
import type { LspServerStatus } from "../../../shared/lsp";
import {
  buildNotistComponentCandidates,
  extractNotistLivePreviewCaps,
  WORKSPACE_ASSET_BASE_URL,
} from "./protocol";

describe("extractNotistLivePreviewCaps", () => {
  test("extracts all Notist experimental capabilities when ready", () => {
    const status: LspServerStatus = {
      serverId: "notist",
      name: "Notist",
      state: "ready",
      command: "notist",
      capabilities: {
        experimental: {
          notist: {
            protocolVersion: 1,
            editorDecor: true,
            evalWidgets: true,
            renderDocument: true,
            readPackageAsset: true,
            readVirtualDocument: true,
          },
        },
      },
    };

    expect(extractNotistLivePreviewCaps(status)).toEqual({
      protocolVersion: 1,
      editorDecor: true,
      evalWidgets: true,
      renderDocument: true,
      readPackageAsset: true,
      readVirtualDocument: true,
    });
  });

  test("returns null when server is not ready or lacks notist capabilities", () => {
    expect(
      extractNotistLivePreviewCaps({
        serverId: "notist",
        name: "Notist",
        state: "starting",
        command: "notist",
      }),
    ).toBeNull();
    expect(
      extractNotistLivePreviewCaps({
        serverId: "notist",
        name: "Notist",
        state: "ready",
        command: "notist",
        capabilities: { experimental: {} },
      }),
    ).toBeNull();
  });
});

describe("Notist component candidate resolution", () => {
  test("uses safe celestite-file://workspace/ assetBaseUrl", () => {
    expect(WORKSPACE_ASSET_BASE_URL).toBe("celestite-file://workspace/");
  });

  test("prioritizes _notist/pkgs package component entries without prefixing componentsDir", () => {
    const candidates = buildNotistComponentCandidates(
      {
        tag: "notist-pele-diagram",
        modulePath: "pkg:notist-components/pele/lib.not",
        name: "diagram",
        entryPath: "_notist/pkgs/notist-components-abc123/pele/diagram.js",
        scriptCandidates: [
          "_notist/pkgs/notist-components-abc123/pele/diagram.js",
        ],
      },
      "components",
    );

    expect(candidates[0]).toBe(
      "_notist/pkgs/notist-components-abc123/pele/diagram.js",
    );
    expect(
      candidates.some((c) => c.startsWith("components/_notist/pkgs/")),
    ).toBe(false);
  });
});
