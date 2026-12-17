import { Text } from "@codemirror/state";
import { expect, test } from "bun:test";
import { languageIds, type LanguageId } from "../../../shared/languages";
import { SyntaxDocument } from "./document";
import { loadGrammar } from "./grammars";
import { tokenKind } from "./tokens";

// Compiling a query does not exercise the parser's external scanner. Keep
// one real example per language as a file and in both kinds of notes.
const samples = {
  ada: "procedure Hello is begin null; end Hello;",
  angular: "<div>{{ hello }}</div>",
  arduino: "void setup(){ pinMode(13, OUTPUT); }",
  asm: "mov eax, 42",
  astro:
    '---\nconst a: string = "hello";\n---\n<strong>{a}</strong><script>let a = 3;</script><style>.red {width:40px}</style>',
  bash: 'echo "hello" # comment',
  bibtex: '@book{example, title = "Test"}',
  c: "int x = 42;",
  c_sharp: "public class Foo { public int N = 42; }",
  clojure: "(defn greet [name] (println name))",
  cmake: "cmake_minimum_required(VERSION 3.14)",
  commonlisp: "(defun test (arg) (+ arg 42))",
  cpp: "int a = 1;",
  css: "body { width: 20px }",
  csv: "name,age\nsam,42",
  cuda: "__global__ void kernel() { int x = 1; }",
  d: "int sum(int x, int y) { return x+y; }",
  dart: 'void main() { print("hello"); }',
  desktop: "[Desktop Entry]\nName=Example\nType=Application",
  diff: "diff --git a/f b/f\n--- a/f\n+++ b/f\n@@ -1 +1 @@\n-old\n+new\n",
  dockerfile: 'FROM node:22\nRUN echo "word"\n',
  dtd: "<!ELEMENT note (body)>",
  editorconfig: "root = true\n[*]\nindent_size = 2",
  elisp: '(message "Hello")',
  elixir: "defmodule Hello do\n def foo(), do: :ok\nend",
  elm: "module Main exposing (..)\nx = 42",
  embedded_template: "<span><%= name %></span>",
  erlang: "-module(greet).\nhello() -> ok.",
  fortran: 'program hello\n print *, "hi"\nend program hello',
  gdscript:
    "extends Node\nclass Foo:\n    var n = 1\n    func greet(name):\n        return name",
  gdshader: "shader_type spatial;\nvoid fragment() { ALBEDO = vec3(1.0); }",
  git_config: "[core]\n  bare = false",
  git_rebase: "pick 5f1d68a hello",
  gitcommit:
    "feat: load languages offline\n\nThis works.\n\nSigned-off-by: Example <someone@example.org>\n\n# Changes to be committed:\n#\tmodified:   hello.txt\n",
  gitattributes: "*.psd filter=lfs\n",
  gitignore: "# build\n*.log\n",
  gleam: "pub fn main() { 42 }",
  glsl: "void main() { gl_Position = vec4(1.0); }",
  go: "package main\nfunc main() { println(42) }",
  gomod:
    "module example.com/editor\n\ngo 1.23.0\n\nrequire github.com/acme/lib v1.2.3 // indirect\nreplace github.com/acme/lib => ../lib\n",
  gowork: "go 1.24\nuse (\n ./app\n ./lib\n)\n",
  godot_resource: '[gd_scene format=3]\n[node name="Hello" type="Node"]\n',
  graphql: "query { user(id: 4) { name } }",
  groovy: "def x = 42;",
  haskell: 'foo :: Int -> Int\nfoo x = x + 1\nbar = "abc"',
  hcl: 'resource "test" "name" { id = 42 }',
  html: '<h1>Hello</h1><script type="application/json">{"n":1}</script>',
  ini: "[general]\nport = 42",
  java: "class Hello { int n=1; }",
  javascript: "let x=2;",
  jsdoc:
    "/** Calculates value.\n * @param {number} count - How much\n * @param {string[]} [names] - names\n * @returns {string} text\n */",
  jsx: "const el=<span>hi</span>",
  json: '{"a":1}',
  julia: "function sum(x)\n return x+1\nend",
  just: "test:\n  echo hi",
  kdl: 'name "hi" { child 1; }',
  kotlin: "fun greet(name: String): Int = 42",
  latex: "\\section{Example}\nHello $x=2$ % note",
  liquid: "{{ customer.name }}",
  lua: "local function foo(x) if x then return 1 end end",
  make: "all:\n\techo hello",
  markdown: "# Title\n",
  markdown_inline: "**bold**",
  matlab: "function y = f(x)\n y = x+1;\nend",
  nginx: "server { listen 80; }",
  nim: "proc foo(n:int):int = n+1",
  nix: "let x = 1; in x",
  notist: "fn foo() -> Inline;",
  notist_markdown: '#tag("hello")',
  notist_markdown_inline: '#tag("hello")',
  objc: "@interface Foo : NSObject\n@end",
  ocaml: "let f x = x+1",
  ocaml_interface: "val f : int -> int",
  ocaml_type: "int -> int",
  perl: "my $x = 42;",
  php: "<div>hello</div><?php echo 42; ?>",
  powershell: '$a = 42; Write-Host "Hello"',
  prisma: "model User {\n id Int @id\n}",
  proto: 'syntax = "proto3";\nmessage Hello { string name = 1; }',
  psv: "name|score\nBob|42",
  python: "print(42)",
  qmljs: "import QtQuick\nItem { width: 20 }",
  query: "(identifier) @variable",
  r: "f <- function(x) { return(x+2) }",
  racket: "#lang racket\n(define x 1)",
  razor: '@page "/test"\n<h1>@name</h1>\n@code { int n = 1; }',
  regex: "^a+b$",
  requirements: "requests==2.30.0\n",
  rescript: "let f = x => x + 1",
  ruby: "def greet(name)\n puts name\nend",
  rust: "fn main() { let x = 1; }",
  scala: "def foo(x: Int): Int = x+1",
  scheme: "(define x 42)",
  scss: "$brand: #333;\n@mixin card($size: 4px) { padding: $size; .note {color: $brand;} }\n.banner { @include card(10px); }",
  solidity: "contract Test { uint public x = 3; }",
  sql: "SELECT name FROM users WHERE active = 1;",
  ssh_config: "Host myserver\n  HostName localhost\n",
  svelte:
    '<script lang="ts">const n: number=42</script><style>.foo {width:2px}</style><p>{n}</p>',
  swift: "func hello() -> Int { return 42 }",
  templ: "package app\ntempl Hello() { <p>Hello</p> }",
  terraform: 'resource "test" "item" { name = "item" }',
  toml: 'name="foo"',
  tsv: "name\tn\nsam\t42",
  tsx: 'const a: string = "hello"',
  typescript: "type Result = number",
  typst: "= Heading\n#let x = 42\n#text(red)[Hello]",
  vim: "let x = 1",
  vimdoc: "Header *hello*\nTesting |tag|",
  vue: '<template><h1>{{a}}</h1></template><script lang="ts">const a: number=3</script><style>.red {width:20px}</style>',
  xml: '<item id="view">hi</item>',
  yaml: "enabled: true",
  zig: "const x: i32 = 42;",
} satisfies Record<LanguageId, string>;

for (const id of languageIds) {
  test(
    id + " has a working parser, styled captures and fenced code highlighting",
    async () => {
      const grammar = await loadGrammar(id);
      const unstyled = grammar.highlights.captureNames.filter(
        (name) => !name.startsWith("_") && !tokenKind(name),
      );
      expect(unstyled).toEqual([]);
      const code = samples[id];
      for (const host of [undefined, "notist_markdown", "markdown"] as const) {
        const prefix = host ? "```" + id + "\n" : "";
        const source = prefix + code + (host ? "\n```" : "");
        const document = new SyntaxDocument(
          host ?? id,
          Text.of(source.split("\n")),
        );
        try {
          const tokens = await document.highlight([
            { from: 0, to: source.length },
          ]);
          expect(
            tokens.some(
              (t) =>
                t.from >= prefix.length &&
                t.to <= prefix.length + code.length &&
                t.kind !== "plain" &&
                t.kind !== "punctuation",
            ),
          ).toBeTrue();
          expect(
            tokens.every(
              (t) => t.from >= 0 && t.from < t.to && t.to <= source.length,
            ),
          ).toBeTrue();
        } finally {
          document.dispose();
        }
      }
    },
  );
}

test("JSX reuses the JavaScript grammar", async () => {
  expect(await loadGrammar("jsx")).toBe(await loadGrammar("javascript"));
});
