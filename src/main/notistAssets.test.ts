import { afterEach, describe, expect, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildBufferResponse,
  collectNotistWatchDirs,
  decodeNotistPackageAsset,
  isNotistPackageAssetPath,
  normalizeNotistPackageAssetPath,
  parseNotistManifestLocalDepPaths,
  stripNotistRevisionPrefix,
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

describe("stripNotistRevisionPrefix", () => {
  test("strips valid _notist/rev/<rev>/ prefixes for package mounts and workspace files", () => {
    expect(
      stripNotistRevisionPrefix(
        "_notist/rev/1/_notist/pkgs/my-pkg/components/pacing/index.js",
      ),
    ).toBe("_notist/pkgs/my-pkg/components/pacing/index.js");
    expect(
      stripNotistRevisionPrefix(
        "/_notist/rev/r42_abc-1/components/my%20widget/worker.js",
      ),
    ).toBe("components/my%20widget/worker.js");
    expect(stripNotistRevisionPrefix("notes/readme.md")).toBe(
      "notes/readme.md",
    );
    expect(
      stripNotistRevisionPrefix("/_notist/pkgs/my-pkg/components/a/index.js"),
    ).toBe("_notist/pkgs/my-pkg/components/a/index.js");
  });

  test("rejects malformed revision tokens, nested prefixes, traversal, queries, and hashes", () => {
    expect(stripNotistRevisionPrefix("_notist/rev")).toBeNull();
    expect(stripNotistRevisionPrefix("_notist/rev/")).toBeNull();
    expect(stripNotistRevisionPrefix("_notist/rev/1/")).toBeNull();
    expect(stripNotistRevisionPrefix("_notist/rev/bad!rev/a.js")).toBeNull();
    expect(stripNotistRevisionPrefix("_notist/rev/1 2/a.js")).toBeNull();
    expect(stripNotistRevisionPrefix("_notist/rev/../a.js")).toBeNull();
    expect(
      stripNotistRevisionPrefix("_notist/rev/1/_notist/rev/2/a.js"),
    ).toBeNull();
    expect(stripNotistRevisionPrefix("_notist/rev/1/../secret.txt")).toBeNull();
    expect(
      stripNotistRevisionPrefix(
        "_notist/rev/1/_notist/pkgs/slug/%2e%2e/secret.txt",
      ),
    ).toBeNull();
    expect(
      stripNotistRevisionPrefix("_notist/rev/1/_notist/pkgs/slug/a.js?v=1"),
    ).toBeNull();
    expect(
      stripNotistRevisionPrefix("_notist/rev/1/_notist/pkgs/slug/a.js#frag"),
    ).toBeNull();
    expect(
      stripNotistRevisionPrefix("_notist/rev/1/_notist/pkgs/slug/a\\b.js"),
    ).toBeNull();
    expect(
      stripNotistRevisionPrefix("_notist/rev/1/_notist/pkgs/slug/%ZZ.js"),
    ).toBeNull();
    expect(
      stripNotistRevisionPrefix("_notist/rev/1/_notist/pkgs/slug//a.js"),
    ).toBeNull();
  });
});

describe("parseNotistManifestLocalDepPaths & collectNotistWatchDirs", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  test("extracts local path dependencies from inline tables and subtables while ignoring git deps and comments", () => {
    const manifest = `
[package]
name = "vault"
path = "./ignored-package-field"

[dependencies]
# commented = { path = "./should-not-parse" }
components = { path = "./__Notist/components" } # trailing comment
remote = { git = "https://example.com/pkg.git", rev = "abc123" }
single = { path = './local/pkg#with-hash', version = "0.1" }
multiline = {
  optional = true,
  path = "packages/multi",
}
dup = { path = "./__Notist/components" }

[dependencies.subpkg]
path = "packages/subpkg"

[dependencies."quoted-pkg"]
path = './packages/quoted'

[build]
path = "./ignored-build-field"
`;

    expect(parseNotistManifestLocalDepPaths(manifest)).toEqual([
      "./__Notist/components",
      "./local/pkg#with-hash",
      "packages/multi",
      "packages/subpkg",
      "./packages/quoted",
    ]);
  });

  test("discovers local package roots, components subtrees, and componentsDir while skipping ignored and external paths", async () => {
    const parent = await realpath(
      await mkdtemp(join(tmpdir(), "celestite-notist-watch-")),
    );
    tempDirs.push(parent);

    const vaultRoot = join(parent, "vault");
    const externalPkg = join(parent, "external-pkg");
    await mkdir(vaultRoot, { recursive: true });
    await mkdir(join(externalPkg, "components", "ext"), { recursive: true });

    await writeFile(
      join(vaultRoot, "Notist.toml"),
      `[dependencies]\ncomponents = { path = "./__Notist/components" }\next = { path = "../external-pkg" }\nmissing = { path = "./does-not-exist" }\n`,
      "utf8",
    );

    await mkdir(join(vaultRoot, "__Notist/components/components/pacing"), {
      recursive: true,
    });
    await mkdir(
      join(vaultRoot, "__Notist/components/components/content_ir/nested"),
      { recursive: true },
    );
    await mkdir(
      join(vaultRoot, "__Notist/components/components/node_modules/foo"),
      { recursive: true },
    );
    await mkdir(
      join(vaultRoot, "__Notist/components/components/target/debug"),
      {
        recursive: true,
      },
    );
    await mkdir(join(vaultRoot, "custom-components/card"), {
      recursive: true,
    });
    await symlink(
      externalPkg,
      join(vaultRoot, "__Notist/components/components/escape-link"),
    );

    const result = await collectNotistWatchDirs(vaultRoot, {
      componentsDir: "custom-components",
    });

    expect(result.watchDirs).toEqual(
      expect.arrayContaining([
        "__Notist/components",
        "__Notist/components/components",
        "__Notist/components/components/pacing",
        "__Notist/components/components/content_ir",
        "__Notist/components/components/content_ir/nested",
        "custom-components",
        "custom-components/card",
      ]),
    );
    expect(
      result.watchDirs.some(
        (d) =>
          d.includes("node_modules") ||
          d.includes("target") ||
          d.includes("external-pkg") ||
          d.includes("escape-link"),
      ),
    ).toBe(false);

    // Respects maxDirs cap
    const capped = await collectNotistWatchDirs(vaultRoot, {
      componentsDir: "custom-components",
      maxDirs: 2,
    });
    expect(capped.watchDirs).toHaveLength(2);
  });
});
