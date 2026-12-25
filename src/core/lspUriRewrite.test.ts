import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  relPathToVaultUri,
  rewriteClientToHostLspPayload,
  rewriteClientUriToHostUri,
  rewriteHostToClientLspPayload,
  tryHostFileUriToVaultUri,
} from "./lspUriRewrite";
import { ForbiddenPathError } from "./pathSecurity";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe("lspUriRewrite — inbound client-to-host URI rewriting & security", () => {
  const root = "/home/tester/my vault";

  test("rewrites vault:/// URIs including spaces, CJK (raw & percent-encoded), and trailing slashes", () => {
    expect(rewriteClientUriToHostUri("vault:///", root)).toBe(
      pathToFileURL(root).href,
    );
    expect(rewriteClientUriToHostUri("vault:///notes/hello.md", root)).toBe(
      pathToFileURL("/home/tester/my vault/notes/hello.md").href,
    );
    expect(
      rewriteClientUriToHostUri("vault:///notes/hello%20world.md", root),
    ).toBe(pathToFileURL("/home/tester/my vault/notes/hello world.md").href);
    expect(
      rewriteClientUriToHostUri("vault:///notes/hello world.md", root),
    ).toBe(pathToFileURL("/home/tester/my vault/notes/hello world.md").href);

    // Chinese paths: both raw UTF-8 and percent-encoded
    const expectedCjk = pathToFileURL(
      "/home/tester/my vault/笔记/2026 开题/文档.md",
    ).href;
    expect(
      rewriteClientUriToHostUri("vault:///笔记/2026 开题/文档.md", root),
    ).toBe(expectedCjk);
    expect(
      rewriteClientUriToHostUri(
        "vault:///%E7%AC%94%E8%AE%B0/2026%20%E5%BC%80%E9%A2%98/%E6%96%87%E6%A1%A3.md",
        root,
      ),
    ).toBe(expectedCjk);

    // Trailing slash normalized cleanly
    expect(rewriteClientUriToHostUri("vault:///notes/", root)).toBe(
      pathToFileURL("/home/tester/my vault/notes").href,
    );

    // Legacy Phase 1 file:///vault/... alias
    expect(rewriteClientUriToHostUri("file:///vault/docs/spec.md", root)).toBe(
      pathToFileURL("/home/tester/my vault/docs/spec.md").href,
    );
  });

  test("passes through notist-builtin:/// and notist-git:/// untouched", () => {
    const builtinUri = "notist-builtin:///std/callout.not";
    const gitUri = "notist-git:///github.com/org/pkg/index.js";

    expect(rewriteClientUriToHostUri(builtinUri, root)).toBe(builtinUri);
    expect(rewriteClientUriToHostUri(gitUri, root)).toBe(gitUri);

    const payload = {
      textDocument: { uri: builtinUri },
      extra: [gitUri, "vault:///notes/a.md"],
    };
    const rewritten = rewriteClientToHostLspPayload(payload, root);
    expect(rewritten.textDocument.uri).toBe(builtinUri);
    expect(rewritten.extra[0]).toBe(gitUri);
    expect(rewritten.extra[1]).toBe(
      pathToFileURL("/home/tester/my vault/notes/a.md").href,
    );
  });

  test("rejects path traversal, encoded traversal, non-empty authority, and direct host file:// URIs", () => {
    const maliciousUris = [
      "vault:///../etc/passwd",
      "vault:///notes/../../etc/passwd",
      "vault:///%2e%2e/etc/passwd",
      "vault:///notes/%2e%2e%2f%2e%2e%2fetc/passwd",
      "vault:///notes/..\\..\\etc/passwd",
      "vault:///notes/sub%5c..%5c..%5csecret",
      "vault:///notes/./a.md",
      "vault:///notes//a.md",
      "vault:///notes/bad\0name.md",
      "vault:///notes/%E0%A4%A",
      "vault://evil-host/notes/a.md",
      "file:///etc/passwd",
      "file://localhost/etc/passwd",
      pathToFileURL("/home/tester/my vault/notes/a.md").href,
      "file:///vault/../etc/passwd",
    ];

    for (const bad of maliciousUris) {
      expect(() => rewriteClientUriToHostUri(bad, root)).toThrow(
        ForbiddenPathError,
      );
      expect(() =>
        rewriteClientToHostLspPayload({ textDocument: { uri: bad } }, root),
      ).toThrow(ForbiddenPathError);
    }
  });

  test("blocks sensitive .git and .env paths when blockSensitivePaths is enabled", () => {
    expect(() =>
      rewriteClientUriToHostUri("vault:///.git/config", root, {
        blockSensitivePaths: true,
      }),
    ).toThrow(ForbiddenPathError);
    expect(() =>
      rewriteClientUriToHostUri("vault:///sub/.env.local", root, {
        blockSensitivePaths: true,
      }),
    ).toThrow(ForbiddenPathError);
  });

  test("blocks symlink escape pointing outside real vault root on disk", async () => {
    const vault = await mkdtemp(join(tmpdir(), "celestite-uri-vault-"));
    const outside = await mkdtemp(join(tmpdir(), "celestite-uri-outside-"));
    tempDirs.push(vault, outside);

    await writeFile(join(outside, "secret.md"), "top secret\n");
    await mkdir(join(vault, "notes"), { recursive: true });
    await symlink(outside, join(vault, "notes", "escape-link"));

    expect(() =>
      rewriteClientToHostLspPayload(
        { textDocument: { uri: "vault:///notes/escape-link/secret.md" } },
        vault,
      ),
    ).toThrow(ForbiddenPathError);
  });

  test("rewrites WorkspaceEdit.changes object keys inbound while preserving literal document text", () => {
    const inbound = {
      textDocument: {
        uri: "vault:///notes/doc.md",
        text: "Literal prose mentioning file:///etc/passwd and vault:///../foo",
      },
      contentChanges: [
        {
          text: "file:///etc/passwd is just markdown text here",
        },
      ],
      edit: {
        changes: {
          "vault:///notes/a.md": [
            {
              range: {
                start: { line: 0, character: 0 },
                end: { line: 0, character: 3 },
              },
              newText: "file:///not-a-uri-field",
            },
          ],
        },
      },
    };

    const rewritten = rewriteClientToHostLspPayload(inbound, root);
    const expectedDocUri = pathToFileURL(
      "/home/tester/my vault/notes/doc.md",
    ).href;
    const expectedKeyUri = pathToFileURL(
      "/home/tester/my vault/notes/a.md",
    ).href;

    expect(rewritten.textDocument.uri).toBe(expectedDocUri);
    expect(rewritten.textDocument.text).toBe(inbound.textDocument.text);
    expect(rewritten.contentChanges[0]?.text).toBe(
      inbound.contentChanges[0]?.text,
    );
    expect(rewritten.edit.changes[expectedKeyUri]?.[0]?.newText).toBe(
      "file:///not-a-uri-field",
    );
  });
});

describe("lspUriRewrite — outbound host-to-client URI rewriting & zero path leak", () => {
  const root = "/home/azurice/Secret Vault";
  const rootUrl = pathToFileURL(root).href;

  test("normalizes host file:// URIs (encoded, unencoded, lowercase hex, localhost, trailing slash) to vault:///", () => {
    expect(tryHostFileUriToVaultUri(rootUrl, root)).toBe("vault:///");
    expect(tryHostFileUriToVaultUri(`${rootUrl}/`, root)).toBe("vault:///");
    expect(tryHostFileUriToVaultUri(`${rootUrl}/notes/a%20b.md`, root)).toBe(
      "vault:///notes/a%20b.md",
    );
    expect(
      tryHostFileUriToVaultUri(
        `file://localhost${encodeURI(root)}/notes/%e7%ac%94%e8%ae%b0.md`,
        root,
      ),
    ).toBe("vault:///notes/%E7%AC%94%E8%AE%B0.md");
    expect(
      tryHostFileUriToVaultUri(`file://${root}/中文/测试 1.md`, root),
    ).toBe(relPathToVaultUri("中文/测试 1.md"));
  });

  test("rewrites nested publishDiagnostics, Location, LocationLink, WorkspaceEdit, documentSymbol, workspace/symbol, notist/inspectDocument, notist/editorDecor", () => {
    const fileAUri = pathToFileURL(`${root}/笔记/测试 文档.md`).href;
    const fileBUri = pathToFileURL(`${root}/docs/target.not`).href;
    const unencodedAUri = `file://${root}/笔记/测试 文档.md`;

    const hostPayload = {
      publishDiagnostics: {
        uri: fileAUri,
        diagnostics: [
          {
            range: {
              start: { line: 1, character: 0 },
              end: { line: 1, character: 5 },
            },
            message: `Broken link to ${fileBUri} (source ${root}/docs/target.not)`,
            relatedInformation: [
              {
                location: {
                  uri: fileBUri,
                  range: {
                    start: { line: 0, character: 0 },
                    end: { line: 0, character: 1 },
                  },
                },
                message: "Defined here",
              },
            ],
          },
        ],
      },
      locationLink: {
        targetUri: unencodedAUri,
        targetRange: {
          start: { line: 0, character: 0 },
          end: { line: 0, character: 1 },
        },
        targetSelectionRange: {
          start: { line: 0, character: 0 },
          end: { line: 0, character: 1 },
        },
      },
      workspaceEdit: {
        changes: {
          [fileAUri]: [
            {
              range: {
                start: { line: 0, character: 0 },
                end: { line: 0, character: 2 },
              },
              newText: "updated",
            },
          ],
          [fileBUri]: [],
        },
        documentChanges: [
          {
            textDocument: { uri: fileAUri, version: 3 },
            edits: [],
          },
          {
            kind: "rename",
            oldUri: fileBUri,
            newUri: pathToFileURL(`${root}/docs/renamed.not`).href,
          },
        ],
      },
      workspaceSymbols: [
        {
          name: "Heading",
          kind: 15,
          location: {
            uri: fileAUri,
            range: {
              start: { line: 0, character: 0 },
              end: { line: 0, character: 7 },
            },
          },
        },
      ],
      inspectDocument: {
        uri: fileAUri,
        ast: { sourcePath: `${root}/笔记/测试 文档.md` },
      },
      editorDecor: {
        uri: fileAUri,
        decorations: [
          { target: "notist-builtin:///std/callout.not" },
          { target: "notist-git:///pkg/card.js" },
        ],
      },
    };

    const rewritten = rewriteHostToClientLspPayload(hostPayload, root);
    const serialized = JSON.stringify(rewritten);

    // Zero host path leakage anywhere in the entire serialized response!
    expect(serialized).not.toContain(root);
    expect(serialized).not.toContain(encodeURIComponent("Secret Vault"));
    expect(serialized).not.toContain("file://");

    const expectedVaultA = relPathToVaultUri("笔记/测试 文档.md");
    const expectedVaultB = "vault:///docs/target.not";

    expect(rewritten.publishDiagnostics.uri).toBe(expectedVaultA);
    expect(rewritten.publishDiagnostics.diagnostics[0]?.message).toContain(
      expectedVaultB,
    );
    expect(
      rewritten.publishDiagnostics.diagnostics[0]?.relatedInformation[0]
        ?.location.uri,
    ).toBe(expectedVaultB);
    expect(rewritten.locationLink.targetUri).toBe(expectedVaultA);
    expect(Object.keys(rewritten.workspaceEdit.changes).sort()).toEqual(
      [expectedVaultA, expectedVaultB].sort(),
    );
    expect(
      (
        rewritten.workspaceEdit.documentChanges[0] as {
          textDocument: { uri: string };
        }
      ).textDocument.uri,
    ).toBe(expectedVaultA);
    expect(
      (
        rewritten.workspaceEdit.documentChanges[1] as {
          oldUri: string;
          newUri: string;
        }
      ).newUri,
    ).toBe("vault:///docs/renamed.not");
    expect(rewritten.workspaceSymbols[0]?.location.uri).toBe(expectedVaultA);
    expect(rewritten.inspectDocument.uri).toBe(expectedVaultA);
    expect(rewritten.inspectDocument.ast.sourcePath).toBe(
      "/vault/笔记/测试 文档.md",
    );
    expect(rewritten.editorDecor.uri).toBe(expectedVaultA);
    expect(rewritten.editorDecor.decorations[0]?.target).toBe(
      "notist-builtin:///std/callout.not",
    );
    expect(rewritten.editorDecor.decorations[1]?.target).toBe(
      "notist-git:///pkg/card.js",
    );
  });
});
