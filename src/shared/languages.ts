// This catalog is shared by Electron, the renderer and the grammar packager.
// Each id names a grammar unless it explicitly reuses another parser (JSX).
interface LanguageSpec {
  extensions: readonly string[];
  filenames?: readonly string[];
  aliases?: readonly string[];
}

export const languages = {
  notist: { extensions: ["not"] },
  notist_markdown: {
    extensions: ["nmd", "notmd"],
    aliases: ["notist-markdown"],
  },
  notist_markdown_inline: { extensions: [] },
  markdown: { extensions: ["md", "markdown"] },
  markdown_inline: { extensions: [] },
  ada: { extensions: ["ada", "adb", "ads"] },
  angular: { extensions: [] },
  arduino: { extensions: ["ino"] },
  asm: { extensions: ["asm", "s"], aliases: ["assembly"] },
  astro: { extensions: ["astro"] },
  bash: {
    extensions: ["sh", "bash", "zsh", "ksh"],
    filenames: [
      ".profile",
      ".bashrc",
      ".bash_profile",
      ".bash_logout",
      ".zshrc",
      ".zprofile",
      ".zshenv",
      ".envrc",
      ".env",
    ],
    aliases: ["shell", "shellscript", "env", "dotenv"],
  },
  bibtex: { extensions: ["bib"] },
  c: { extensions: ["c", "h"] },
  c_sharp: { extensions: ["cs", "csx"], aliases: ["c#", "csharp", "c-sharp"] },
  clojure: { extensions: ["clj", "cljc", "cljs", "edn"] },
  cmake: { extensions: ["cmake"], filenames: ["CMakeLists.txt"] },
  commonlisp: { extensions: ["lisp", "lsp", "asd"], aliases: ["common-lisp"] },
  cpp: {
    extensions: ["cc", "cpp", "cxx", "hpp", "hxx", "hh", "ipp", "ixx"],
    aliases: ["c++"],
  },
  css: { extensions: ["css"], aliases: ["text/css"] },
  csv: { extensions: ["csv"] },
  cuda: { extensions: ["cu", "cuh"] },
  d: { extensions: ["d", "di"] },
  dart: { extensions: ["dart"] },
  desktop: { extensions: ["desktop"] },
  diff: { extensions: ["diff", "patch"] },
  dockerfile: {
    extensions: ["dockerfile", "containerfile"],
    filenames: ["Dockerfile", "Containerfile"],
    aliases: ["docker"],
  },
  dtd: { extensions: ["dtd"] },
  editorconfig: { extensions: [], filenames: [".editorconfig"] },
  elisp: { extensions: ["el"], filenames: [".emacs"], aliases: ["emacs-lisp"] },
  elixir: { extensions: ["ex", "exs"] },
  elm: { extensions: ["elm"] },
  embedded_template: { extensions: ["erb"] },
  erlang: {
    extensions: ["erl", "hrl", "escript"],
    filenames: ["rebar.config"],
  },
  fortran: { extensions: ["f", "for", "f90", "f95", "f03", "f08"] },
  gdscript: { extensions: ["gd"] },
  gdshader: { extensions: ["gdshader", "gdshaderinc"] },
  git_config: {
    extensions: ["gitconfig"],
    filenames: [".gitconfig", ".gitconfig.local", ".gitmodules"],
    aliases: ["git-config"],
  },
  git_rebase: {
    extensions: [],
    filenames: ["git-rebase-todo"],
    aliases: ["git-rebase"],
  },
  gitcommit: {
    extensions: ["gitcommit"],
    filenames: [
      "COMMIT_EDITMSG",
      "MERGE_MSG",
      "SQUASH_MSG",
      "TAG_EDITMSG",
      "NOTES_EDITMSG",
    ],
    aliases: ["git-commit"],
  },
  gitattributes: { extensions: [], filenames: [".gitattributes"] },
  gitignore: {
    extensions: [],
    filenames: [
      ".gitignore",
      ".ignore",
      ".dockerignore",
      ".npmignore",
      ".prettierignore",
      ".eslintignore",
    ],
  },
  gleam: { extensions: ["gleam"] },
  glsl: {
    extensions: ["glsl", "frag", "vert", "geom", "tesc", "tese", "comp"],
  },
  go: { extensions: ["go"] },
  gomod: {
    extensions: [],
    filenames: ["go.mod"],
    aliases: ["go.mod", "go-mod"],
  },
  gowork: {
    extensions: [],
    filenames: ["go.work"],
    aliases: ["go.work", "go-work"],
  },
  godot_resource: {
    extensions: ["tscn", "tres"],
    filenames: ["project.godot"],
  },
  graphql: { extensions: ["graphql", "gql", "graphqls"] },
  groovy: { extensions: ["groovy", "gradle"], filenames: ["Jenkinsfile"] },
  haskell: { extensions: ["hs"] },
  hcl: { extensions: ["hcl"] },
  html: { extensions: ["html", "htm"] },
  ini: {
    extensions: ["ini", "cfg", "properties"],
    filenames: [".npmrc", ".pypirc"],
  },
  java: { extensions: ["java"] },
  javascript: {
    extensions: ["js", "mjs", "cjs"],
    aliases: ["node", "nodejs", "text/javascript", "application/javascript"],
  },
  jsdoc: { extensions: ["jsdoc"] },
  jsx: { extensions: ["jsx"] },
  json: {
    extensions: ["json", "jsonc", "ipynb", "geojson", "webmanifest"],
    aliases: ["application/json", "application/ld+json"],
    filenames: [
      ".eslintrc",
      ".babelrc",
      ".prettierrc",
      "composer.lock",
      "bun.lock",
    ],
  },
  julia: { extensions: ["jl"] },
  just: {
    extensions: ["just"],
    filenames: ["justfile", ".justfile"],
    aliases: ["justfile"],
  },
  kdl: { extensions: ["kdl"] },
  kotlin: { extensions: ["kt", "kts"] },
  latex: { extensions: ["tex", "sty", "cls", "ltx"] },
  liquid: { extensions: ["liquid"] },
  lua: { extensions: ["lua"] },
  make: {
    extensions: ["mk", "mak"],
    filenames: ["Makefile", "GNUmakefile", "BSDmakefile"],
    aliases: ["makefile"],
  },
  matlab: { extensions: ["matlab"] },
  nginx: { extensions: ["nginx"], filenames: ["nginx.conf"] },
  nim: { extensions: ["nim", "nims", "nimble"] },
  nix: { extensions: ["nix"] },
  objc: {
    extensions: ["m", "mm"],
    aliases: ["objective-c", "objectivec", "obj-c"],
  },
  ocaml: { extensions: ["ml"] },
  ocaml_interface: { extensions: ["mli"] },
  ocaml_type: { extensions: [] },
  perl: { extensions: ["pl", "pm", "perl"] },
  php: { extensions: ["php", "phtml"] },
  powershell: { extensions: ["ps1", "psm1", "psd1"], aliases: ["pwsh"] },
  prisma: { extensions: ["prisma"] },
  proto: { extensions: ["proto"], aliases: ["protobuf"] },
  psv: { extensions: ["psv"] },
  python: { extensions: ["py", "pyi", "pyw"], aliases: ["py3", "python3"] },
  qmljs: { extensions: ["qml"] },
  query: { extensions: [], aliases: ["tsquery"] },
  r: { extensions: ["r"], filenames: [".Rprofile"] },
  racket: { extensions: ["rkt", "rktd"] },
  razor: { extensions: ["cshtml", "razor"] },
  regex: { extensions: [], aliases: ["regexp"] },
  requirements: { extensions: [], filenames: ["requirements.txt"] },
  rescript: { extensions: ["res", "resi"] },
  ruby: {
    extensions: ["rb", "rake", "gemspec", "ru"],
    filenames: [
      "Gemfile",
      "Rakefile",
      "Podfile",
      "Vagrantfile",
      "Brewfile",
      "Fastfile",
    ],
  },
  rust: { extensions: ["rs"] },
  scala: { extensions: ["scala", "sbt"] },
  scheme: { extensions: ["scm", "ss"] },
  scss: { extensions: ["scss"], aliases: ["text/scss", "text/x-scss"] },
  solidity: { extensions: ["sol"] },
  sql: {
    extensions: ["sql"],
    aliases: ["mysql", "pgsql", "postgresql", "sqlite"],
  },
  ssh_config: {
    extensions: [],
    filenames: ["ssh_config"],
    aliases: ["ssh-config"],
  },
  svelte: { extensions: ["svelte"] },
  swift: { extensions: ["swift"] },
  templ: { extensions: ["templ"] },
  terraform: { extensions: ["tf", "tfvars"] },
  toml: {
    extensions: ["toml"],
    filenames: ["Cargo.lock", "poetry.lock", "uv.lock", "Pipfile"],
  },
  tsv: { extensions: ["tsv"] },
  tsx: { extensions: ["tsx"] },
  typescript: {
    extensions: ["ts", "mts", "cts"],
    aliases: ["text/typescript", "application/typescript"],
  },
  typst: { extensions: ["typ"] },
  vim: {
    extensions: ["vim"],
    filenames: [".vimrc", ".gvimrc"],
    aliases: ["vimscript"],
  },
  vimdoc: { extensions: [] },
  vue: { extensions: ["vue"] },
  xml: {
    extensions: [
      "xml",
      "xsl",
      "xslt",
      "xsd",
      "svg",
      "plist",
      "xhtml",
      "rss",
      "atom",
      "csproj",
      "fsproj",
      "props",
      "targets",
    ],
  },
  yaml: {
    extensions: ["yaml", "yml"],
    filenames: [".clang-format", ".clang-tidy"],
  },
  zig: { extensions: ["zig", "zon"] },
} as const satisfies Record<string, LanguageSpec>;

export type LanguageId = keyof typeof languages;
export function grammarForLanguage(id: LanguageId) {
  return id === "jsx" ? "javascript" : id;
}
export type GrammarId = ReturnType<typeof grammarForLanguage>;
export const languageIds = Object.keys(languages) as LanguageId[];
export const noteExtensions = [
  ...languages.markdown.extensions,
  ...languages.notist_markdown.extensions,
];

const byExtension = new Map<string, LanguageId>();
const byName = new Map<string, LanguageId>();
const injections = new Map<string, LanguageId>();
for (const id of languageIds) {
  const { extensions, filenames, aliases }: LanguageSpec = languages[id];
  injections.set(id, id);
  for (const ext of extensions) {
    byExtension.set(ext, id);
    injections.set(ext, id);
  }
  for (const name of filenames ?? []) byName.set(name.toLowerCase(), id);
  for (const name of aliases ?? []) injections.set(name, id);
}
// Markdown examples in both note editors can themselves contain Notist.
for (const ext of languages.markdown.extensions)
  injections.set(ext, "notist_markdown");

export function getFileExtension(path: string): string {
  const start = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1;
  const dot = path.lastIndexOf(".");
  return dot > start ? path.slice(dot + 1).toLowerCase() : "";
}

function languageForShebang(source: string): LanguageId | undefined {
  if (!source.startsWith("#!")) return;
  const words = source
    .slice(2, 514)
    .split(/[\r\n]/, 1)[0]
    .trim()
    .split(/\s+/);
  const interpreter = words[0].split("/").pop();
  const name =
    interpreter === "env"
      ? words
          .slice(1)
          .find((word) => !word.startsWith("-") && !word.includes("="))
          ?.split("/")
          .pop()
      : interpreter;
  switch (name?.replace(/[\d.]+$/, "")) {
    case "sh":
    case "bash":
    case "zsh":
    case "ksh":
    case "dash":
      return "bash";
    case "node":
    case "nodejs":
    case "bun":
      return "javascript";
    case "deno":
    case "ts-node":
      return "typescript";
    case "python":
    case "pypy":
      return "python";
    case "ruby":
      return "ruby";
    case "lua":
    case "luajit":
      return "lua";
    case "perl":
      return "perl";
    case "php":
      return "php";
    case "pwsh":
      return "powershell";
    case "Rscript":
      return "r";
    case "julia":
      return "julia";
    case "elixir":
      return "elixir";
    case "swift":
      return "swift";
  }
}

export function languageForFile(
  path: string,
  source = "",
): LanguageId | undefined {
  const normalized = path.replaceAll("\\", "/").toLowerCase();
  const name = normalized.slice(normalized.lastIndexOf("/") + 1);
  const exact = byName.get(name);
  if (exact) return exact;
  if (/^(?:dockerfile|containerfile)\./.test(name)) return "dockerfile";
  if (/^makefile\./.test(name)) return "make";
  if (/^\.env\./.test(name)) return "bash";
  if (/(?:^|\/)\.ssh\/config$/.test(normalized)) return "ssh_config";
  if (/(?:^|\/)\.git\/config$/.test(normalized)) return "git_config";
  if (/(?:^|\/)queries\/.*\.scm$/.test(normalized)) return "query";
  if (name.endsWith(".component.html")) return "angular";
  if (
    name.endsWith(".m") &&
    /^\s*(?:%|function\b|classdef\b)/.test(source.slice(0, 512))
  )
    return "matlab";
  return byExtension.get(getFileExtension(name)) ?? languageForShebang(source);
}

export function languageForInjection(info: string): LanguageId | undefined {
  const name = info.trim().split(/[\s{]/, 1)[0].toLowerCase();
  return injections.get(name);
}

export function isSlideDocument(path: string) {
  return noteExtensions.some((ext) => path.toLowerCase().endsWith("." + ext));
}
