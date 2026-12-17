# 编辑器高亮

Notist、Markdown 和纯文本编辑器共用一套 Tree-sitter 高亮。解析器和查询随应用分发，可离线使用。浏览器端通过 `web-tree-sitter` 在独立 Worker 中运行 WASM，按需加载语言，启动时无需下载文件或安装本地编译器。

## 使用方式

在 **Settings → Editor → Code highlighting** 选择当前知识库的模式。配置保存在 `.celestite/settings.json` 的 `semanticHighlighting` 字段中。

| 选项     | 设置值     | 行为                                                                               |
| -------- | ---------- | ---------------------------------------------------------------------------------- |
| Syntax   | `off`      | 只用本地语法颜色，停止请求语义 token。补全、诊断和实时预览仍可使用。               |
| Combined | `combined` | 默认使用本地语法，语言服务器返回的语义颜色覆盖对应范围。                           |
| Semantic | `full`     | 有可用语义结果时只显示语义颜色。启动中、服务器不可用、没有有效结果时显示本地语法。 |

例如，下面的文档会依次使用 Notist Markdown、HTML、CSS 和 JavaScript 解析。示例中的标签保留源码。

````md
#import "./ui.not" as ui

```html
<style>
  .note {
    color: blue;
  }
</style>
<section class="note">
  <script>
    const count = 42;
  </script>
</section>
```

```not
fn greet(name: String) -> Inline { [Hello **world** #text(name)!] }
```
````

- Notist 视图用 Notist Markdown 解析正文和行内标记。独立 `.not` 文件与 `not` 和 `notist` 围栏共用根语法，内容字面量会继续解析其中的 Markdown。
- Markdown 视图的正文使用标准 Markdown。两个视图中的 `md`、`markdown`、`nmd`、`notmd` 示例都按 Notist Markdown 解析，支持演示 `#import` 和函数调用。代码块内的标题和图片不会触发笔记预览。
- 纯文本视图优先检查完整文件名和特殊路径，再检查扩展名。例如 `Dockerfile`、`Makefile`、`.env.local`、`Cargo.lock`、`go.mod`、`go.work`、`COMMIT_EDITMSG`、`queries/highlights.scm` 和 `*.component.html` 都有专门的匹配规则。`.md`、`.markdown` 使用标准 Markdown，`.nmd`、`.notmd` 使用 Notist Markdown。没有已知后缀的脚本可以通过首行识别，例如 `#!/usr/bin/env python3`。
- 支持的文件和代码块名称见[语言表](../src/shared/languages.ts)。语言名忽略大小写，围栏可附带参数，如 `JS title=demo`。`go.mod` 和 `go.work` 可以直接用作围栏标记，也可简写为 `gomod` 和 `gowork`。Git 提交消息使用 `gitcommit`。未知标记保留源码，Mermaid 预览独立处理。
- 在 JavaScript、JSX、TypeScript 和 TSX 中，只有以 `/**` 开头的文档注释会加载 JSDoc 语法。它会标出 `@param`、参数名、类型和 `@returns`。

| 场景       | 语言标记示例                                             | 嵌套高亮示例                                                                              |
| ---------- | -------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| Web        | `html`、`vue`、`astro`、`svelte`、`tsx`                  | `<script lang="ts">` 使用 TypeScript，`<style>` 使用 CSS，`<style lang="scss">` 使用 SCSS |
| 脚本和工具 | `sh`、`python`、`ruby`、`lua`、`makefile`、`dockerfile`  | Dockerfile 的 `RUN` 和 Makefile 的命令使用 Bash                                           |
| 代码和配置 | `rust`、`go`、`java`、`c++`、`c#`、`json`、`yaml`、`nix` | YAML 的 `run` 脚本和 Nix 的构建脚本使用 Bash                                              |
| 文档和数据 | `md`、`not`、`typst`、`tex`、`sql`、`csv`、`xml`         | XML 中的样式和脚本、LaTeX 的 minted 代码块可单独着色                                      |

### Notist 注解与注释

`@!` 在行首标记文档注解，`@` 标记元素注解。支持 `@Wide`、`@meta.Tag("rust")`、`@Agent { human: true }`、`@Data { id: "intro" }` 和 `@{ id: "intro" }`，也可以写成 `@Wide@Tag("a")**正文**`。标记符、类型路径和字段名分别使用 `attribute`、`type` 和 `property` 捕获。邮箱、`中文@Tag(1)` 和普通的 `联系 @Alice` 保留正文样式。

Markdown 正文、链接和行内代码中的 `//`、`/*` 保留字面含义。Notist 代码中的行注释、嵌套块注释和除法由语法扫描器识别。这些规则同样适用于 `.not` 中的 Markdown 内容字面量。

跳转到 `#片段` 时优先使用语言服务器。离线时，`client.ts` 复用语法 Worker，由 `notistAnchors.ts` 查找块级 `@{ id: "片段" }` 或 `@Data { id: "片段" }`，跳到注解指向的内容。文档元数据、具名结构体、嵌套字段和代码示例里的 `id` 都不会占用锚点。没有显式 ID 时继续查找 Markdown 标题。

## 语言资源

[Zed 的内置语言](https://github.com/zed-industries/zed/blob/main/crates/languages/src/lib.rs)和[语言扩展](https://zed.dev/docs/extensions/languages)都通过[语言注册表](https://github.com/zed-industries/zed/blob/main/crates/language/src/language_registry.rs)按需加载。Celestite 把已注册的语法随应用发布，打开文件和代码块时只读取用到的本地资源。语法高亮不会联网安装扩展或语言服务器。

- `src/shared/languages.ts` 定义语言 ID、文件名、扩展名、首行规则和代码块别名。文件图标、视图选择、链接补全和 LSP 匹配复用其中的扩展名。LSP 的协议 ID 由 `src/shared/lsp.ts` 和服务器配置决定。
- `scripts/grammarFiles.ts` 读取语法文件，`scripts/highlightQueries.ts` 组合基础查询并处理上游语法版本和查询方言的差异。Bun 测试走同一条读取路径。
- `scripts/grammarPlugin.ts` 将每个解析器和查询分别写到 `out/renderer/grammars/<id>.wasm.gz` 和 `<id>.json`。开发服务器按需提供同样的文件。JSX 复用 JavaScript 解析器。
- Worker 中的 `grammarFiles.ts` 从本地并行读取这两个文件，在 Worker 内解压。主进程和界面线程都不需要编译语法。

## 职责和数据流

设计参考了 [Zed 的语言查询与嵌套语言](https://zed.dev/docs/extensions/languages#code-injections) 和[语义高亮模式](https://zed.dev/docs/semantic-tokens)。解析与界面之间传递文本变更和带类型的范围，CodeMirror 负责呈现。Lezer 继续支持 Markdown 实时预览、链接定位、折叠和缩进。编辑器不再安装 Lezer 的高亮样式。

`src/renderer/src/highlighting/` 内各模块按以下方式协作。

1. `syntax.ts` 将每个挂载中的 CodeMirror 视图绑定到一个会话。打开时发送文档行，随后只发送变更和视口。每个会话最多有一个请求在途，期间的输入合并为一个 `ChangeSet`。已有颜色随文本移动，过期回复被丢弃。关闭视图会释放相应语法树。
2. `protocol.ts` 定义消息，`client.ts` 管理 Worker 的启动和空闲回收，分发高亮会话与锚点查找的响应。`worker.ts` 维护会话对应的文档。`grammars.ts` 首次用到语言时初始化解析器，编译并缓存查询。解析器和编译后的查询可跨文档共享，各视图的树相互独立。
3. `document.ts` 按从右到左的顺序应用编辑，复用旧树执行[增量解析](https://tree-sitter.github.io/tree-sitter/using-parsers/3-advanced-parsing.html)。根树保留全文上下文，`ranges.ts` 合并相近的可见区域，跳过折叠区间的大段隐藏文本，高亮查询只覆盖可见区域和少量预取范围。Markdown 行内扫描器需要查看分隔符前后的字符，修改过的段落或表格单元格会重新解析。移出视口的注入树会释放。
4. `injections.ts` 读取 `injections.scm` 的内容和语言捕获，使用原文的 `includedRanges` 递归解析。范围可以不连续，例如引用前缀和 JS 模板插值仍属于外层语言。遇到循环或嵌套超过 24 层时停止深入。内嵌语言加载或解析失败时保留其他语言的颜色。
5. `highlights.scm` 提供[语法捕获](https://tree-sitter.github.io/tree-sitter/3-syntax-highlighting.html)。JS 和 TS 家族还通过 `captures.ts` 读取 `locals.scm`，判断内置名称是否被局部声明遮蔽。`tokens.ts` 把捕获和 LSP 类型映射到同一组样式，按点号逐级回退，例如 `function.method` 使用 `function`。`theme.ts` 使用现有主题变量生成 CodeMirror 标记。
6. `semantic.ts` 等待文档同步，按需请求 `textDocument/semanticTokens/full`，处理服务器状态变化和 `workspace/semanticTokens/refresh`。仅接受与当前文档版本对应的结果。嵌套语言高亮不要求为代码块另启语言服务器。

CodeMirror 和 `web-tree-sitter` 的节点、编辑和范围使用 UTF-16 偏移。当前固定版本的查询游标直接接收字节边界，由 `queryBounds` 集中转换。升级运行时时须复查长文档后半段、中文与 emoji 的测试。

## 添加一种语言

1. 如果只需支持一个新后缀、文件名或代码块别名，在[语言表](../src/shared/languages.ts)中给已有条目增加 `extensions`、`filenames` 或 `aliases`，并在 `languages.test.ts` 中检查匹配结果。比如 `c_sharp` 同时接受 `cs` 和 `c#`。
2. 增加解析器时，先检查锁定版本的 [tree-sitter-wasm](https://www.npmjs.com/package/tree-sitter-wasm) 的 `manifest.json`。包内语法使用对应的 ID 注册，构建脚本会自动收集 WASM、`highlights.scm` 和可用的 `injections.scm`。若包里没有，在 `scripts/update-bundled-grammars.sh` 中登记固定版本的源码归档和 SHA-256，生成 `src/renderer/src/highlighting/vendor/<id>.wasm`，并提供 `src/renderer/src/highlighting/queries/<id>.scm`。构建脚本会按 ID 读取这些文件。
3. 需要继承查询、处理特有谓词或补充注入规则时，修改 `scripts/highlightQueries.ts`。例如 TypeScript 继承 JavaScript 的基础查询，SCSS 继承 CSS 的基础查询。新出现的捕获若无法通过已有映射着色，在 `tokens.ts` 补充映射。
4. 在 `src/renderer/src/highlighting/grammars.test.ts` 的 `samples` 里添加真实片段。测试会对每个标识分别解析独立源码、Notist 围栏和 Markdown 围栏，检查捕获、范围和颜色。特殊嵌套和增量编辑行为在 `document.test.ts` 中验证。最后更新 `src/renderer/public/third-party/tree-sitter.txt` 中的来源和许可。

## 更新语法

本项目直接使用 [tree-sitter-notist](https://github.com/AzurIce/tree-sitter-notist) 的三套语法和查询。对应的 WASM、`highlights.scm`、`injections.scm`、许可证及上游版本 `REVISION` 保存在 `src/renderer/src/highlighting/notist/`。更新前确保三个语法目录中的 `src/parser.c` 都与源语法一致。使用支持 WASM 构建的 Tree-sitter CLI（已验证 0.26.11）及 WASI SDK 运行以下命令。

```sh
scripts/update-notist-grammar.sh ../tree-sitter-notist
bun test src/renderer/src/highlighting src/shared/languages.test.ts
bun run build
```

Git 提交消息、Go 模块和工作区、JSDoc、SCSS 和 XML 的解析器由 `scripts/update-bundled-grammars.sh` 从固定源码构建。脚本会下载、校验并编译源码归档。XML 继续使用 `tree-sitter-wasm` 中的查询。当前版本 2.0.5 的预编译 XML 扫描器解析 `<a/>` 会发生越界错误，所以从 `@tree-sitter-grammars/tree-sitter-xml` 0.7.0 重新编译。常规开发、测试和应用构建直接使用仓库内的生成文件，无需运行更新脚本。
