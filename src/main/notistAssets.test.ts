import { describe, expect, test } from "bun:test";
import {
  buildBufferResponse,
  decodeNotistPackageAsset,
  isNotistPackageAssetPath,
  normalizeNotistPackageAssetPath,
} from "./notistAssets";

describe("Notist package asset path helpers", () => {
  test("identifies _notist/pkgs mount paths", () => {
    expect(isNotistPackageAssetPath("_notist/pkgs/pele-abc/pele.js")).toBe(
      true,
    );
    expect(isNotistPackageAssetPath("/_notist/pkgs/typst/a.wasm")).toBe(true);
    expect(isNotistPackageAssetPath("notes/readme.md")).toBe(false);
    expect(isNotistPackageAssetPath("_notist/other/file.js")).toBe(false);
  });

  test("normalizes valid package asset paths and preserves safe percent-encoding", () => {
    expect(
      normalizeNotistPackageAssetPath("/_notist/pkgs/pele-123/dist/pele.js"),
    ).toBe("_notist/pkgs/pele-123/dist/pele.js");
    expect(
      normalizeNotistPackageAssetPath(
        "_notist/pkgs/my-pkg/assets/my%20diagram.svg",
      ),
    ).toBe("_notist/pkgs/my-pkg/assets/my%20diagram.svg");
  });

  test("rejects traversal, malformed encoding, queries, and incomplete mount paths", () => {
    expect(
      normalizeNotistPackageAssetPath("_notist/pkgs/only-slug"),
    ).toBeNull();
    expect(
      normalizeNotistPackageAssetPath("_notist/pkgs/slug/../secret.txt"),
    ).toBeNull();
    expect(
      normalizeNotistPackageAssetPath("_notist/pkgs/slug/%2e%2e/secret.txt"),
    ).toBeNull();
    expect(
      normalizeNotistPackageAssetPath("_notist/pkgs/slug/a.js?v=1"),
    ).toBeNull();
    expect(
      normalizeNotistPackageAssetPath("_notist/pkgs/slug/a.js#frag"),
    ).toBeNull();
    expect(
      normalizeNotistPackageAssetPath("_notist/pkgs/slug/%ZZ.js"),
    ).toBeNull();
    expect(
      normalizeNotistPackageAssetPath("_notist/pkgs/slug/a\\b.js"),
    ).toBeNull();
  });
});

describe("decodeNotistPackageAsset", () => {
  test("decodes base64 payloads and honors server MIME types", () => {
    const wasmBytes = Buffer.from([0x00, 0x61, 0x73, 0x6d]);
    const decoded = decodeNotistPackageAsset(
      {
        assetPath: "_notist/pkgs/typst/compiler.wasm",
        mimeType: "application/wasm",
        encoding: "base64",
        content: wasmBytes.toString("base64"),
      },
      "application/octet-stream",
    );
    expect(decoded).not.toBeNull();
    expect(decoded!.mimeType).toBe("application/wasm");
    expect(Array.from(decoded!.bytes)).toEqual([0x00, 0x61, 0x73, 0x6d]);
  });

  test("falls back to extension MIME when server returns octet-stream", () => {
    const decoded = decodeNotistPackageAsset(
      {
        assetPath: "_notist/pkgs/pkg/mod.cjs",
        mimeType: "application/octet-stream",
        encoding: "base64",
        content: Buffer.from("module.exports = {};").toString("base64"),
      },
      "text/javascript; charset=utf-8",
    );
    expect(decoded?.mimeType).toBe("text/javascript; charset=utf-8");
  });

  test("rejects unsupported encodings or invalid responses", () => {
    expect(decodeNotistPackageAsset(null)).toBeNull();
    expect(
      decodeNotistPackageAsset({
        assetPath: "_notist/pkgs/a/b.js",
        mimeType: "text/javascript",
        encoding: "utf8",
        content: "console.log(1)",
      }),
    ).toBeNull();
  });
});

describe("buildBufferResponse", () => {
  const cors = { "Access-Control-Allow-Origin": "*" };

  test("serves GET, HEAD, and byte Range requests accurately", async () => {
    const buf = Buffer.from("0123456789", "ascii");

    const getRes = buildBufferResponse(buf, "text/plain", "GET", null, cors);
    expect(getRes.status).toBe(200);
    expect(getRes.headers.get("Content-Type")).toBe("text/plain");
    expect(getRes.headers.get("Content-Length")).toBe("10");
    expect(await getRes.text()).toBe("0123456789");

    const headRes = buildBufferResponse(buf, "text/plain", "HEAD", null, cors);
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get("Content-Length")).toBe("10");
    expect(await headRes.text()).toBe("");

    const rangeRes = buildBufferResponse(
      buf,
      "text/plain",
      "GET",
      "bytes=2-5",
      cors,
    );
    expect(rangeRes.status).toBe(206);
    expect(rangeRes.headers.get("Content-Range")).toBe("bytes 2-5/10");
    expect(await rangeRes.text()).toBe("2345");

    const badRange = buildBufferResponse(
      buf,
      "text/plain",
      "GET",
      "bytes=20-25",
      cors,
    );
    expect(badRange.status).toBe(416);
  });
});
