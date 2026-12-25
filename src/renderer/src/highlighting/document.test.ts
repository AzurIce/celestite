import { ChangeSet, Text } from "@codemirror/state";
import { describe, expect, spyOn, test } from "bun:test";
import type { LanguageId } from "../../../shared/languages";
import { SyntaxDocument } from "./document";
import { loadGrammar } from "./grammars";
import type { Highlight } from "./tokens";

function asText(source: string) {
  return Text.of(source.split("\n"));
}

async function parse(
  language: LanguageId,
  source: string,
  viewport = { from: 0, to: source.length },
) {
  const document = new SyntaxDocument(language, asText(source));
  try {
    return await document.highlight([viewport]);
  } finally {
    document.dispose();
  }
}

function labels(source: string, tokens: Highlight[]) {
  return tokens.map(({ from, to, kind }) => [source.slice(from, to), kind]);
}

for (const language of ["notist_markdown", "markdown"] as const) {
  describe(language, () => {
    test("highlights Notist, Markdown, HTML and JS examples offline, including a final fence without a line break", async () => {
      const source = [
        "```not",
        "fn greet(name: String) -> Inline;",
        "```",
        "```md",
        '#import "./lib.not" as ui',
        "## Example",
        '#ui.greet("world")',
        "```",
        "```html",
        '<section id="test"><style>.foo { color: red }</style><script>let id = 43;</script></section>',
        "```",
        "```JS title=demo",
        "const n = 42;",
        "```",
      ].join("\n");
      const tokens = labels(source, await parse(language, source));
      for (const item of [
        ["fn", "keyword"],
        ["greet", "function"],
        ["name", "parameter"],
        ["String", "type"],
        ["#import", "keyword"],
        ["Example", "title"],
        ["ui.greet", "function"],
        ["section", "type"],
        ["id", "parameter"],
        ["color", "property"],
        ["let", "keyword"],
        ["43", "number"],
        ["const", "keyword"],
        ["42", "number"],
      ])
        expect(tokens).toContainEqual(item);
    });

    test("excludes quote prefixes from injections, including a nested section and a multibyte identifier", async () => {
      const source =
        "> ## 🪴\n> ```not\n> // 🍊\n> fn 你好() -> Inline;\n> ```";
      const tokens = await parse(language, source);
      expect(labels(source, tokens)).toContainEqual(["你好", "function"]);
      expect(labels(source, tokens)).toContainEqual(["// 🍊", "comment"]);
      expect(
        tokens.filter(
          (t) => t.kind === "marker" && source.slice(t.from, t.to) === "> ",
        ),
      ).toHaveLength(5);
    });

    test("highlights inline markup inside tables and leaves unknown fences alone", async () => {
      const source = [
        "| Name | Link |",
        "| --- | --- |",
        "| **Bold** | [x](./doc) |",
        "",
        "```unknown",
        "const n = 42;",
        "```",
        "",
        "```mermaid",
        "graph TD;",
        "```",
      ].join("\n");
      const tokens = labels(source, await parse(language, source));
      expect(tokens).toContainEqual(["**Bold**", "strong"]);
      expect(tokens).toContainEqual(["./doc", "url"]);
      expect(
        tokens.some(([s]) => s === "const" || s === "42" || s === "graph"),
      ).toBeFalse();
    });

    test("nested Notist markup blocks do not underline their contents as shortcut links", async () => {
      const source = [
        "@layout.Columns {}",
        "#[",
        "    @layout.Column {}",
        "    #[",
        "        2026.12.23",
        "    ]",
        "]",
        "",
        "[shortcut] and [link](https://example.org)",
        "",
        "#[shortcut] and #[linked](https://example.org)",
        "",
        "text # [",
        "separated",
        "]",
        "",
        "[",
        "ordinary",
        "]",
        "",
        "#[wrapped",
        "label]",
        "",
        "#[",
        "linked block",
        "](https://example.org)",
      ].join("\n");
      const tokens = await parse(language, source);
      expect(
        labels(
          source,
          tokens.filter((t) => t.kind === "reference"),
        ),
      ).toEqual([
        ["shortcut", "reference"],
        ["link", "reference"],
        ["shortcut", "reference"],
        ["linked", "reference"],
        ["\nseparated\n", "reference"],
        ["\nordinary\n", "reference"],
        ["wrapped\nlabel", "reference"],
        ["\nlinked block\n", "reference"],
      ]);
    });

    test("uses UTF-16 viewport bounds and clips nested captures after resolving them", async () => {
      const source =
        "🍊\n\n" + "中文\n\n".repeat(130) + "```js\nconst n = 42;\n```";
      const from = source.indexOf("const"),
        to = from + 5;
      const tokens = await parse(language, source, { from, to });
      expect(tokens.at(-1)).toEqual({ from, to, kind: "keyword" });
      expect(tokens.every((t) => t.from >= from && t.to <= to)).toBeTrue();
    });
  });
}

test("Notist links keep URL highlighting inside the parentheses and preserve following prose", async () => {
  const url = "https://github.com/AzurIce/notist-components";
  const source = `- 参考官方组件库 [notist-components](${url})：KaTeX、Typst、Mermaid、语法铁路图）。 **后文** #badge(42)`;
  const tokens = await parse("notist_markdown", source);
  const start = source.indexOf(url);
  expect(tokens.filter((t) => t.kind === "url")).toEqual([
    { from: start, to: start + url.length, kind: "url" },
  ]);
  expect(tokens.some((t) => t.kind === "comment")).toBeFalse();
  expect(labels(source, tokens)).toContainEqual(["**后文**", "strong"]);
  expect(labels(source, tokens)).toContainEqual(["badge", "function"]);
});

test("slashes in Markdown content stay literal in images, code spans and nested Notist bodies", async () => {
  for (const [language, source, url] of [
    [
      "notist_markdown",
      '![图](//cdn.example.org/a.png "标题") 和 `https://example.org` // 正文 **结束**',
      "//cdn.example.org/a.png",
    ],
    [
      "notist_markdown",
      "#panel[链接 [文档](http://example.org/a_(b)) **结束**]",
      "http://example.org/a_(b)",
    ],
    [
      "notist_markdown",
      "https://example.org 和 <https://example.org> **结束**",
      "<https://example.org>",
    ],
    [
      "notist",
      "fn page() -> Inline { [链接 [文档](https://example.org) **结束**] }",
      "https://example.org",
    ],
  ] as const) {
    const tokens = labels(source, await parse(language, source));
    expect(tokens).toContainEqual([url, "url"]);
    expect(tokens.some(([, kind]) => kind === "comment")).toBeFalse();
    expect(tokens).toContainEqual(["**结束**", "strong"]);
  }
});

test("Notist expressions still distinguish comments and division in Markdown", async () => {
  const source = "#sum(12 /* 外 /* 内 */ 注释 */ / 2, // note\n  3)";
  const tokens = labels(source, await parse("notist_markdown", source));
  expect(tokens).toContainEqual(["/* 外 /* 内 */ 注释 */", "comment"]);
  expect(tokens).toContainEqual(["// note", "comment"]);
  expect(tokens).toContainEqual(["/", "operator"]);
  expect(tokens).toContainEqual(["3", "number"]);
});

test("comments are recognized inside Notist imports and let bindings but end with the code context", async () => {
  const source = [
    '#import "lib.not" as lib // 导入',
    "",
    "#show({let x /* 绑定 */ = 42; x}) // 正文 **后文**",
  ].join("\n");
  const tokens = labels(source, await parse("notist_markdown", source));
  expect(tokens.filter(([, kind]) => kind === "comment")).toEqual([
    ["// 导入", "comment"],
    ["/* 绑定 */", "comment"],
  ]);
  expect(tokens).toContainEqual(["show", "function"]);
  expect(tokens).toContainEqual(["**后文**", "strong"]);
});

test("standalone .not handles nested comments, Unicode identifiers, paths and injected Markdown", async () => {
  const comment = "/* 🍊\n /* nested */ */";
  const source =
    comment +
    '\nfn 你好(name: String) -> Path { p"./图.png" }\nfn greet(name:String) -> Inline { [Hello **world** #text(name)!] }';
  const tokens = labels(source, await parse("notist", source));
  for (const item of [
    [comment, "comment"],
    ["你好", "function"],
    ["name", "parameter"],
    ['p"./图.png"', "path"],
    ["**world**", "strong"],
    ["text", "function"],
  ])
    expect(tokens).toContainEqual(item);
});

test("Notist Markdown reenters block and inline parsing from a multiline call", async () => {
  const source = '#ui.fold("hello", true)[\n## Example\n#text("ok")\n]';
  const tokens = labels(source, await parse("notist_markdown", source));
  expect(tokens).toContainEqual(["ui.fold", "function"]);
  expect(tokens).toContainEqual(["Example", "title"]);
  expect(tokens).toContainEqual(["text", "function"]);
});

test("dedents nested indented Notist content blocks without turning them into code blocks", async () => {
  const source = [
    '#import "components/video": storyboard, beat, scene, asset',
    "",
    '#storyboard("icexiv", "04:30", "16:9", draft: true)[',
    "",
    '  #beat("00:00–01:08", "Act 01")[',
    "",
    '    #scene("00:00–00:20", "空屏口播")[',
    "      正文 **重点** `code` [link](./a.md) $x^2$",
    "",
    '      #asset("video/src/opening.rs", "Ranim", "就绪")',
    "",
    "          indented_code()",
    "    ]",
    "",
    "  ]",
    "",
    "]",
  ].join("\n");
  const tokens = labels(source, await parse("notist_markdown", source));
  for (const item of [
    ["#import", "keyword"],
    ['"components/video"', "string"],
    ["storyboard", "function"],
    ['"icexiv"', "string"],
    ['"04:30"', "string"],
    ["draft", "parameter"],
    ["true", "number"],
    ["beat", "function"],
    ['"Act 01"', "string"],
    ["scene", "function"],
    ['"空屏口播"', "string"],
    ["**重点**", "strong"],
    ["`code`", "literal"],
    ["./a.md", "url"],
    ["$x^2$", "string"],
    ["asset", "function"],
    ['"video/src/opening.rs"', "string"],
    ['"Ranim"', "string"],
    ['"就绪"', "string"],
  ]) {
    expect(tokens).toContainEqual(item);
  }
  // Genuine +4 relative indentation inside `#scene` remains an indented code block,
  // while `#scene` and `#asset` themselves must never be swallowed as `literal`.
  expect(
    tokens.some(
      ([text, kind]) => kind === "literal" && text.includes("#scene"),
    ),
  ).toBeFalse();
  expect(
    tokens.some(
      ([text, kind]) => kind === "literal" && text.includes("indented_code()"),
    ),
  ).toBeTrue();
});

test("dedents indented block literals inside .not functions and tab/list-indented Notist blocks", async () => {
  const notSource = [
    "fn card(title: String) -> Block {",
    "    [",
    "        #heading(title)",
    "",
    '        Body **bold** #badge("ok")',
    "    ]",
    "}",
  ].join("\n");
  const notTokens = labels(notSource, await parse("notist", notSource));
  for (const item of [
    ["heading", "function"],
    ["**bold**", "strong"],
    ["badge", "function"],
    ['"ok"', "string"],
  ]) {
    expect(notTokens).toContainEqual(item);
  }
  expect(
    notTokens.some(
      ([text, kind]) => kind === "literal" && text.includes("#heading"),
    ),
  ).toBeFalse();

  const tabSource = [
    '#storyboard("a")[',
    '\t#beat("b")[',
    '\t\t#scene("c")[',
    '\t\t\t#asset("d")',
    "\t\t]",
    "\t]",
    "]",
  ].join("\r\n");
  const tabTokens = labels(
    tabSource,
    await parse("notist_markdown", tabSource),
  );
  for (const item of [
    ["storyboard", "function"],
    ["beat", "function"],
    ["scene", "function"],
    ["asset", "function"],
    ['"d"', "string"],
  ]) {
    expect(tabTokens).toContainEqual(item);
  }
});

test("incremental edits changing indentation in nested Notist blocks match a fresh parse", async () => {
  let doc = asText(
    [
      '#storyboard("a")[',
      '  #beat("b")[',
      '    #scene("c")[',
      '      #asset("d")',
      "    ]",
      "  ]",
      "]",
    ].join("\n"),
  );
  const document = new SyntaxDocument("notist_markdown", doc);
  const check = async () => {
    const full = { from: 0, to: doc.length };
    expect(await document.highlight([full])).toEqual(
      await parse("notist_markdown", doc.toString(), full),
    );
  };
  const apply = (changes: ChangeSet) => {
    document.apply(ChangeSet.fromJSON(changes.toJSON()));
    doc = changes.apply(doc);
  };
  try {
    await check();
    // Increase indentation on #scene and #asset by 2 spaces, then insert another call
    const sceneIdx = doc.toString().indexOf("#scene");
    const assetIdx = doc.toString().indexOf("#asset");
    const c1 = ChangeSet.of(
      [
        { from: sceneIdx, insert: "  " },
        { from: assetIdx, insert: '  #asset("extra")\n        ' },
      ],
      doc.length,
    );
    const undo1 = c1.invert(doc);
    apply(c1);
    await check();
    expect(
      labels(
        doc.toString(),
        await document.highlight([{ from: 0, to: doc.length }]),
      ),
    ).toContainEqual(['"extra"', "string"]);
    apply(undo1);
    await check();
  } finally {
    document.dispose();
  }
});

test("tagged templates combine string fragments but keep substitutions in JavaScript", async () => {
  const source =
    'const view = html`<section id="${key}"><script>let x = 44</script></section>`;';
  const tokens = labels(source, await parse("javascript", source));
  expect(tokens).toContainEqual(["section", "type"]);
  expect(tokens).toContainEqual(["id", "parameter"]);
  expect(tokens).toContainEqual(["key", "variable"]);
  expect(tokens).toContainEqual(["44", "number"]);
});

test("TypeScript, TSX and C++ retain highlights inherited from their base query", async () => {
  for (const [id, source, items] of [
    [
      "typescript",
      "function f(n: number) { return 42; }",
      [
        ["function", "keyword"],
        ["n", "parameter"],
        ["number", "type"],
        ["42", "number"],
      ],
    ],
    [
      "tsx",
      "const f = (x: string) => <div>{x}</div>",
      [
        ["const", "keyword"],
        ["string", "type"],
        ["div", "type"],
      ],
    ],
    [
      "cpp",
      "int f() { return 42; }",
      [
        ["return", "keyword"],
        ["42", "number"],
      ],
    ],
  ] as const) {
    const tokens = labels(source, await parse(id, source));
    for (const item of items) expect(tokens).toContainEqual(item);
  }
});

describe("incremental syntax trees", () => {
  test("matches a fresh parse after composed multi-line changes, a fence language change, scroll and undo", async () => {
    const language = "notist_markdown";
    let doc = asText(
      "## 文档 🍊\n\n> ```not\n> fn 你好() -> Inline;\n> ```\n\nHi *?*``\n\n```html\n<script>let n = 42;</script>\n```",
    );
    const document = new SyntaxDocument(language, doc);
    const full = () => ({ from: 0, to: doc.length });
    const check = async (viewport = full()) => {
      expect(await document.highlight([viewport])).toEqual(
        await parse(language, doc.toString(), viewport),
      );
    };
    const apply = (changes: ChangeSet) => {
      document.apply(ChangeSet.fromJSON(changes.toJSON()));
      doc = changes.apply(doc);
    };
    try {
      await check();
      const first = ChangeSet.of(
        [
          { from: 0, insert: "🍉\n\n" },
          { from: doc.toString().indexOf("()") + 1, insert: "name: String" },
        ],
        doc.length,
      );
      const next = first.apply(doc);
      const p = next.toString().indexOf("42");
      const second = ChangeSet.of(
        { from: p, to: p + 2, insert: "1 + 2\n + 3" },
        next.length,
      );
      const changes = first.compose(second);
      const undo = changes.invert(doc);
      apply(changes);
      await check();
      await check({ from: 0, to: 12 });
      await check({ from: doc.length - 25, to: doc.length });
      await check();
      apply(undo);
      await check();
      const i = doc.toString().indexOf("not");
      const end = doc.toString().indexOf(";") + 1;
      apply(
        ChangeSet.of(
          { from: i, to: end, insert: "ts\n> const n: number = 45;" },
          doc.length,
        ),
      );
      await check();
      expect(
        labels(doc.toString(), await document.highlight([full()])),
      ).toContainEqual(["number", "type"]);
      const delimiter = doc.toString().indexOf("*?*") + 3;
      apply(
        ChangeSet.of(
          { from: delimiter, to: delimiter + 2, insert: "(" },
          doc.length,
        ),
      );
      await check();
      apply(ChangeSet.of({ from: 0, to: doc.length }, doc.length));
      await check();
      apply(ChangeSet.of({ from: 0, insert: "\n\n# Reopened" }, 0));
      await check();
    } finally {
      document.dispose();
    }
  });

  test("views sharing a parser have independent trees and can close while a query is pending", async () => {
    const source = "```js\nconst n = 1;\n```";
    const view = new SyntaxDocument("notist_markdown", asText(source));
    const first = view.highlight([{ from: 0, to: source.length }]);
    const second = parse("javascript", "function test() {}");
    view.dispose();
    expect(await first).toEqual([]);
    expect(labels("function test() {}", await second)).toContainEqual([
      "test",
      "function",
    ]);
  });
});

test("local queries exclude shadowed builtins even if the declaration is above the visible area", async () => {
  for (const language of ["javascript", "typescript", "tsx"] as const) {
    const source =
      "function f(window) {\n  window.close();\n}\nwindow.close();";
    const from = source.indexOf("window.close");
    const tokens = labels(
      source,
      await parse(language, source, { from, to: source.length }),
    );
    expect(tokens.filter(([s]) => s === "window")).toEqual([
      ["window", "variable"],
      ["window", "keyword"],
    ]);
  }
});

test("folded content between two visible parts of one injection produces no marks", async () => {
  const source =
    "```js\nconst a = 13;\n" +
    "let hidden = 99;\n".repeat(300) +
    "const b = 42;\n```";
  const viewports = [
    { from: 0, to: source.indexOf("let") },
    { from: source.indexOf("const b"), to: source.length },
  ];
  const document = new SyntaxDocument("notist_markdown", asText(source));
  try {
    const tokens = await document.highlight(viewports);
    expect(
      tokens.every(
        (t) => t.to <= viewports[0].to || t.from >= viewports[1].from,
      ),
    ).toBeTrue();
    expect(
      labels(source, tokens).filter(([, kind]) => kind === "number"),
    ).toEqual([
      ["13", "number"],
      ["42", "number"],
    ]);
  } finally {
    document.dispose();
  }
});

test("generic .not identifiers don't mask the color of qualified calls or types", async () => {
  const source = 'fn run() -> ui.Label { ui.greet(name: "word") }';
  const tokens = labels(source, await parse("notist", source));
  expect(tokens).toContainEqual(["ui.greet", "function"]);
  expect(tokens).toContainEqual(["ui.Label", "type"]);
  expect(tokens.filter(([, kind]) => kind === "variable")).toHaveLength(0);
});

test("Notist document and element annotations use inline syntax without a server", async () => {
  const source = [
    "@!meta.Page {",
    '  title: "Test",',
    '  cover: p"./cover.png",',
    "}",
    '@Data { id: "intro" }',
    "# Heading",
    "",
    "@{ width: 320 } ![alt](img.png)",
    "",
    "中文@Bob(lead) foo@bar.com @Alice and @!Nope(1)",
    "",
    '正文，@Wide@Tag("a")@{ class: "hi" }**重点**',
  ].join("\n");
  const tokens = labels(source, await parse("notist_markdown", source));
  expect(
    tokens.filter(([, kind]) => kind === "type").map(([name]) => name),
  ).toEqual(["meta.Page", "Data", "Wide", "Tag"]);
  for (const item of [
    ["@!", "parameter"],
    ["@", "parameter"],
    ["title", "property"],
    ['p"./cover.png"', "path"],
    ["id", "property"],
    ["Heading", "title"],
    ["width", "property"],
    ["320", "number"],
    ["img.png", "url"],
    ["class", "property"],
    ["**重点**", "strong"],
  ])
    expect(tokens).toContainEqual(item);
});

test("annotations and links in .not content literals use the Markdown grammar", async () => {
  const source =
    'fn demo() -> Inline { [@Wide@Tag("x")**note** [docs](https://example.org) 结束] }';
  const tokens = labels(source, await parse("notist", source));
  expect(tokens).toContainEqual(["Wide", "type"]);
  expect(tokens).toContainEqual(["Tag", "type"]);
  expect(tokens).toContainEqual(["https://example.org", "url"]);
  expect(tokens.some(([, kind]) => kind === "comment")).toBeFalse();
});

test("non-Markdown injections include regex quantifiers and shell snippets", async () => {
  for (const [language, source] of [
    ["javascript", "const pattern = /^(ok|test){1,3}$/;"],
    ["python", 're.compile("^(ok|test){1,3}$")'],
  ] as const) {
    const tokens = labels(source, await parse(language, source));
    expect(tokens).toContainEqual(["|", "operator"]);
    expect(tokens).toContainEqual(["3", "number"]);
  }
  const nix = "let pkg = { installPhase = ''echo 42; export A=3''; }; in pkg";
  expect(labels(nix, await parse("nix", nix))).toContainEqual([
    "echo",
    "function",
  ]);
});

test("HTML hosts honor the script language while CSS keeps its own grammar", async () => {
  for (const id of ["vue", "svelte", "astro", "angular", "html"] as const) {
    const source =
      '<script lang="ts">const n: number = 42</script><style>.card { width: 4px }</style>';
    const tokens = labels(source, await parse(id, source));
    expect(tokens).toContainEqual(["number", "type"]);
    expect(tokens).toContainEqual(["width", "property"]);
  }
  const source = '<script type="application/json">{"n":1}</script>';
  expect(labels(source, await parse("html", source))).toContainEqual([
    '"n"',
    "string",
  ]);
});

test("nested queries work for scripts, templates and recipes", async () => {
  for (const [id, source, expected] of [
    ["yaml", "run: |\n  echo hello\n", ["echo", "function"]],
    [
      "bash",
      "cat <<SQL\nSELECT user FROM users;\nSQL\n",
      ["SELECT", "keyword"],
    ],
    ["dockerfile", "FROM alpine\nRUN echo hi\n", ["echo", "function"]],
    ["make", "all:\n\techo Hello\n", ["echo", "function"]],
    [
      "xml",
      '<root><script>const n = 42;</script><item id="你好"/></root>',
      ["const", "keyword"],
    ],
    ["php", "<section><?php echo 1; ?></section>", ["section", "type"]],
  ] as const)
    expect(labels(source, await parse(id, source))).toContainEqual(expected);
});

test("language-specific queries retain meaningful names and diff colors", async () => {
  for (const [id, source, expected] of [
    [
      "clojure",
      "(defn greet [name] (println name))",
      [
        ["defn", "keyword"],
        ["greet", "function"],
        ["println", "function"],
      ],
    ],
    [
      "haskell",
      "foo :: Int -> Int\nfoo x = x + 1",
      [
        ["foo", "function"],
        ["x", "parameter"],
        ["Int", "type"],
      ],
    ],
    [
      "diff",
      "--- a/f\n+++ b/f\n@@ -1 +1 @@\n-old\n+new\n",
      [
        ["-old", "removed"],
        ["+new", "added"],
      ],
    ],
    [
      "c_sharp",
      "public class Foo {}",
      [
        ["public", "keyword"],
        ["Foo", "type"],
      ],
    ],
    [
      "sql",
      "SELECT name FROM users;",
      [
        ["SELECT", "keyword"],
        ["users", "type"],
      ],
    ],
  ] as const) {
    const tokens = labels(source, await parse(id, source));
    for (const pair of expected) expect(tokens).toContainEqual(pair);
  }
});

test("a broken injected parser leaves the rest of the note colored and can recover", async () => {
  const source = [
    "# Heading",
    "",
    "```xml",
    "<book/>",
    "```",
    "```js",
    "const n = 42",
    "```",
  ].join("\n");
  const document = new SyntaxDocument("notist_markdown", asText(source));
  const viewport = [{ from: 0, to: source.length }];
  const grammar = await loadGrammar("xml");
  const failure = spyOn(grammar.parser, "parse").mockImplementationOnce(() => {
    throw new Error("Parser failed");
  });
  const warning = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const tokens = labels(source, await document.highlight(viewport));
    expect(warning).toHaveBeenCalledTimes(1);
    expect(tokens).toContainEqual(["Heading", "title"]);
    expect(tokens).toContainEqual(["const", "keyword"]);
    expect(tokens).not.toContainEqual(["book", "type"]);
    expect(labels(source, await document.highlight(viewport))).toContainEqual([
      "book",
      "type",
    ]);
  } finally {
    failure.mockRestore();
    warning.mockRestore();
    document.dispose();
  }
});

test("JSDoc tags, types and parameter names appear only inside documentation comments", async () => {
  const source = [
    "// @param {boolean} ignored",
    "/* @param {number} ordinary */",
    "/** A function.",
    " * @param {string[]} [names] - names",
    " * @returns {string} result",
    " */",
    "function run() {}",
  ].join("\n");
  for (const id of ["javascript", "typescript", "tsx", "jsx"] as const) {
    const tokens = labels(source, await parse(id, source));
    expect(tokens.filter(([text]) => text === "@param")).toEqual([
      ["@param", "keyword"],
    ]);
    expect(tokens).toContainEqual(["string[]", "type"]);
    expect(tokens).toContainEqual(["names", "parameter"]);
    expect(tokens).toContainEqual(["@returns", "keyword"]);
    expect(tokens).not.toContainEqual(["boolean", "type"]);
    expect(tokens).toContainEqual(["run", "function"]);
  }
});

test("SCSS in HTML components extends CSS and respects lang and type attributes", async () => {
  const style =
    "$accent: #fff; @mixin badge($space) { padding: $space; color: $accent; }";
  for (const id of ["vue", "svelte", "astro", "angular", "html"] as const) {
    const source =
      "<style " +
      (id === "html" ? 'type="text/scss"' : 'lang="scss"') +
      ">" +
      style +
      "</style>";
    const tokens = labels(source, await parse(id, source));
    expect(tokens).toContainEqual(["$accent", "parameter"]);
    expect(tokens).toContainEqual(["@mixin", "keyword"]);
    expect(tokens).toContainEqual(["badge", "function"]);
    expect(tokens).toContainEqual(["padding", "property"]);
  }
});

test("Git messages distinguish subjects, trailers and changes", async () => {
  const source = [
    "Add notes",
    "",
    "Signed-off-by: Author <a@example.org>",
    "",
    "# Changes to be committed:",
    "#\tmodified:   app.scss",
    "#\tnew file:   go.mod",
    "#\tdeleted:    old.txt",
    "",
  ].join("\n");
  const tokens = labels(source, await parse("gitcommit", source));
  for (const item of [
    ["Add notes", "title"],
    ["Signed-off-by", "keyword"],
    ["modified", "modified"],
    ["new file", "added"],
    ["deleted", "removed"],
    ["go.mod", "path"],
  ])
    expect(tokens).toContainEqual(item);
});

test("Go modules and workspaces highlight directives, versions and local replacements", async () => {
  const mod =
    "module example.com/app\nrequire example.com/lib v1.2.3\nreplace example.com/lib => ../lib\n";
  const tokens = labels(mod, await parse("gomod", mod));
  for (const item of [
    ["module", "keyword"],
    ["example.com/app", "namespace"],
    ["v1.2.3", "string"],
    ["=>", "operator"],
    ["../lib", "path"],
  ])
    expect(tokens).toContainEqual(item);
  const work = "go 1.23\nuse ./app\n";
  const workspace = labels(work, await parse("gowork", work));
  expect(workspace).toContainEqual(["use", "keyword"]);
  expect(workspace).toContainEqual(["./app", "path"]);
});
