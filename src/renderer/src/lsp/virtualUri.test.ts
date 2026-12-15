import { describe, expect, test } from "bun:test";
import { isNotistVirtualUri, parseNotistVirtualUri } from "./virtualUri";

describe("Notist virtual URI helpers", () => {
  test("recognizes notist-builtin and notist-git schemes", () => {
    expect(isNotistVirtualUri("notist-builtin:///notist/exp/agents.not")).toBe(
      true,
    );
    expect(
      isNotistVirtualUri(
        "notist-git:///notist-components/040f346596d6/pele/lib.not",
      ),
    ).toBe(true);
    expect(isNotistVirtualUri("file:///tmp/demo.not")).toBe(false);
    expect(isNotistVirtualUri("https://example.com/a.not")).toBe(false);
  });

  test("parses builtin and git virtual URIs into display segments", () => {
    expect(
      parseNotistVirtualUri("notist-builtin:///notist/exp/agents.not"),
    ).toEqual({
      scheme: "notist-builtin",
      uri: "notist-builtin:///notist/exp/agents.not",
      name: "agents.not",
      folder: "notist-builtin/notist/exp",
      displayPath: "notist-builtin/notist/exp/agents.not",
    });

    expect(
      parseNotistVirtualUri(
        "notist-git:///notist-components/040f346596d6/pele/my%20mod.not",
      ),
    ).toEqual({
      scheme: "notist-git",
      uri: "notist-git:///notist-components/040f346596d6/pele/my%20mod.not",
      name: "my mod.not",
      folder: "notist-git/notist-components/040f346596d6/pele",
      displayPath: "notist-git/notist-components/040f346596d6/pele/my mod.not",
    });

    expect(parseNotistVirtualUri("file:///tmp/a.not")).toBeNull();
    expect(parseNotistVirtualUri("notist-builtin:///")).toBeNull();
  });
});
