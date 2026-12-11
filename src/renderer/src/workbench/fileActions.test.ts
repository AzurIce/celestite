import { describe, expect, test } from "bun:test";
import { joinAbsolutePath } from "./fileActions";

describe("joinAbsolutePath", () => {
  test("joins POSIX workspace paths cleanly", () => {
    expect(
      joinAbsolutePath(
        "/home/azurice/Files/celestite",
        "docs/notist-editor.md",
      ),
    ).toBe("/home/azurice/Files/celestite/docs/notist-editor.md");
    expect(joinAbsolutePath("/home/azurice/vault/", "/notes/a.md")).toBe(
      "/home/azurice/vault/notes/a.md",
    );
    expect(joinAbsolutePath("/home/azurice/vault", "")).toBe(
      "/home/azurice/vault",
    );
    expect(joinAbsolutePath("/", "etc/hosts")).toBe("/etc/hosts");
  });

  test("joins Windows workspace paths with backslashes", () => {
    expect(joinAbsolutePath("C:\\Users\\demo\\vault", "docs/readme.md")).toBe(
      "C:\\Users\\demo\\vault\\docs\\readme.md",
    );
    expect(joinAbsolutePath("C:\\Users\\demo\\vault\\", "")).toBe(
      "C:\\Users\\demo\\vault\\",
    );
  });
});
